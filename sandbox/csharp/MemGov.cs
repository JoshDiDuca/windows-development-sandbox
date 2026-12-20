// memgov.exe: the Windows side of the sandbox's memory governor (src/guest/governor). One long-running process the
// daemon talks to over stdin/stdout, so the decisions stay in TypeScript and only the Win32 calls live here. C# 5.
//
//   stdout, a JSON line every --interval seconds (default 2):
//     {"ramTotalMb":..,"ramAvailMb":..,"commitLimitMb":..,"commitAvailMb":..,"procs":[{"pid":..,"name":"rustc","mb":..,"prio":"normal"}]}
//     procs = the processes in the agents' job (the job ptyhost makes for everything the agents start), nothing else.
//     gateHeld = the build programs the edge rule holds right now (0 when none).
//   serve [--interval s] [--gate-names a,b,c] [--observe]
//     With --gate-names, the edge rule (see EdgeLoop) also writes event lines on stdout:
//     {"event":"gate","kind":"ready|off|level|limit|release","at":<ms since 1970 UTC>, ...}
//     With --observe (or without --gate-names) it only samples: it holds nothing and changes no limit.
//   stdin, one command per line:
//     priority <pid> <idle|below|normal>   lowers (or restores) the priority of a process in that job
//     iopriority <pid> <verylow|low|normal>  the disk queue priority of a process in that job
//     suspend <pid> <ms>                   pauses a process in that job, resumes it after ms (at most 30000)
//     exit
//
// It only ever touches processes that are in the agents' job, never itself, and resumes everything it paused when it
// ends or when the daemon goes away (stdin closes).
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class MemGov
{
    private const string AgentJobName = "Local\\AgentSandboxAgentsJob";
    private const double BytesPerMb = 1024.0 * 1024.0;
    private const int MaxProcesses = 1024;
    private const int MaxSuspendMs = 30000;
    private const uint JobObjectQuery = 0x0004;
    private const int JobObjectBasicProcessIdList = 3;
    private const uint ProcessQueryLimited = 0x1000;
    private const uint ProcessSetInformation = 0x0200;
    private const uint ProcessSuspendResume = 0x0800;
    private const uint IdleClass = 0x00000040;
    private const uint BelowNormalClass = 0x00004000;
    private const uint NormalClass = 0x00000020;
    // The throttle job: compilers join it from the governor's step 2; its CPU cap follows the dial.
    private const string ThrottleJobName = "Local\\AgentSandboxBuildThrottle";
    private const uint ProcessTerminate = 0x0001;
    private const uint ProcessSetQuota = 0x0100;
    private const int JobObjectCpuRateControlInformation = 15;
    private const uint CpuRateEnable = 0x1;
    private const uint CpuRateHardCap = 0x4;
    private const int ProcessMemoryPriorityClass = 0;
    private const uint MemoryPriorityLow = 2;
    private const uint MemoryPriorityNormal = 5;
    // NtSetInformationProcess(ProcessIoPriority): IO_PRIORITY_HINT VeryLow = 0, Low = 1, Normal = 2.
    private const int ProcessIoPriority = 33;
    private const int IoPriorityVeryLow = 0;
    private const int IoPriorityLow = 1;
    private const int IoPriorityNormal = 2;
    // The edge rule works on the agents' job: it needs the right to change its memory limit (the last-resort backstop).
    private const uint JobObjectSetAttributes = 0x0002;
    private const uint JobObjectLimitJobMemory = 0x00000200;
    private const uint ProcessSynchronize = 0x00100000;
    private const uint WaitObject0 = 0;
    private const uint EdgePollMs = 100;
    private const int EdgeTickMs = 500;
    // A watched program that was not held is forgotten after this long.
    private const int YoungMs = 5000;
    private const int ErrorAccessDenied = 5;
    private const int MaxGateNames = 64;
    private static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

    /// <summary>A process the edge rule watches (or holds); the handle stays open while it is in Young or GateHeld.</summary>
    private sealed class Tracked
    {
        public IntPtr Handle;
        public string Name;
        public DateTime Started;
        public DateTime HeldAt;
        /// <summary>Held by the edge rule (low free commit): stays held until free commit recovers.</summary>
        public bool Level;
    }

    private sealed class Released
    {
        public int Pid;
        public string Name;
        public long HeldMs;
    }

    // JOBOBJECT_CPU_RATE_CONTROL_INFORMATION (CpuRate in hundredths of a percent).
    [StructLayout(LayoutKind.Sequential)]
    private struct CpuRateControl
    {
        public uint ControlFlags;
        public uint CpuRate;
    }

    // MEMORYSTATUSEX.
    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryStatus
    {
        public uint Length;
        public uint MemoryLoad;
        public ulong TotalPhys;
        public ulong AvailPhys;
        public ulong TotalPageFile;
        public ulong AvailPageFile;
        public ulong TotalVirtual;
        public ulong AvailVirtual;
        public ulong AvailExtendedVirtual;
    }

    // PROCESS_MEMORY_COUNTERS_EX (PrivateUsage is the private memory Process.PrivateMemorySize64 reported).
    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryCounters
    {
        public uint Size;
        public uint PageFaultCount;
        public UIntPtr PeakWorkingSetSize;
        public UIntPtr WorkingSetSize;
        public UIntPtr QuotaPeakPagedPoolUsage;
        public UIntPtr QuotaPagedPoolUsage;
        public UIntPtr QuotaPeakNonPagedPoolUsage;
        public UIntPtr QuotaNonPagedPoolUsage;
        public UIntPtr PagefileUsage;
        public UIntPtr PeakPagefileUsage;
        public UIntPtr PrivateUsage;
    }

    private static class NativeMethods
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, IntPtr returnLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr handle, uint ms);

        [DllImport("kernel32.dll", EntryPoint = "SetInformationJobObject", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetPriorityClass(IntPtr process, uint priorityClass);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint GetPriorityClass(IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref CpuRateControl info, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetProcessInformation(IntPtr process, int infoClass, ref uint info, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetProcessWorkingSetSize(IntPtr process, IntPtr minimum, IntPtr maximum);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref uint size);

        [DllImport("kernel32.dll", EntryPoint = "K32GetProcessMemoryInfo", SetLastError = true)]
        public static extern bool GetProcessMemoryInfo(IntPtr process, ref MemoryCounters counters, uint size);

        // NTSTATUS, not Win32: SetLastError does not apply, the status is the result (0 = success).
        [DllImport("ntdll.dll")]
        public static extern int NtSetInformationProcess(IntPtr process, int infoClass, ref int info, int length);

        [DllImport("ntdll.dll")]
        public static extern uint RtlNtStatusToDosError(int status);

        [DllImport("ntdll.dll")]
        public static extern int NtSuspendProcess(IntPtr process);

        [DllImport("ntdll.dll")]
        public static extern int NtResumeProcess(IntPtr process);
    }

    private static readonly object Gate = new object();
    private static readonly Dictionary<int, DateTime> Paused = new Dictionary<int, DateTime>();

    /// <summary>The paused process ids on disk, so a memgov that is killed mid-pause is undone by the next one.</summary>
    private static readonly string HeldFile = Path.Combine(Path.GetTempPath(), "agent-sandbox-memgov-held.txt");
    private static IntPtr job = IntPtr.Zero;
    private static IntPtr throttleJob = IntPtr.Zero;
    private static volatile bool stop;

    // The edge rule (null freezable = off). Young, GateHeld and the ledger Paused are guarded by Gate; the rest belongs to EdgeLoop.
    // Output goes through a queue and its own thread, so a daemon that does not read the pipe never blocks the edge rule or the sampler.
    // A full outbox means the daemon is not reading: samples and events are dropped, the decisions are not.
    private const int OutboxLines = 256;
    private static readonly BlockingCollection<string> Outbox = new BlockingCollection<string>(OutboxLines);
    private static int droppedLines;
    private static HashSet<string> freezable = null;
    private static readonly Dictionary<int, Tracked> Young = new Dictionary<int, Tracked>();
    private static readonly Dictionary<int, Tracked> GateHeld = new Dictionary<int, Tracked>();
    private static DateTime lastRelease = DateTime.MinValue;

    // The edge rule and the live backstop (EDGE and backstopLimitMb in src/shared/memory/policy.ts: keep the numbers equal).
    private const double LevelHoldBelow = 3, LevelHoldUntil = 6;
    private const int ReleaseMs = 2000;
    private const int LevelGrowthLookMs = 4000;
    private const long LevelMinGrowMb = 16;
    private const int LevelHoldGapMs = 3000;
    private const int LevelMaxHeld = 8;
    private const int BackstopEveryMs = 5000;
    private const long BackstopMinHeadroomMb = 1024;
    private const long BackstopHeadroomPercent = 2;
    private const int ExtendedLimitInformation = 9;
    private const int ExtendedLimitSize = 144;
    private const int ExtendedFlagsOffset = 16;
    private const int ExtendedJobMemoryOffset = 120;
    private static volatile string level = "ok";
    private static DateTime lastLevelHold = DateTime.MinValue;
    private static DateTime lastBackstop = DateTime.MinValue;
    private static long lastBackstopMb = -1;
    private static long originalBackstopMb = -1;
    private static Dictionary<int, long> growthBase = new Dictionary<int, long>();
    private static Dictionary<int, long> grewMb = new Dictionary<int, long>();
    private static DateTime growthAt = DateTime.MinValue;

    static int Main(string[] args)
    {
        if (args.Length == 0 || args[0] != "serve")
        {
            Console.Error.WriteLine("usage: memgov serve [--interval seconds] [--gate-names a,b,c] [--observe]");
            return 2;
        }
        Thread writer = new Thread(WriteOutbox);
        writer.IsBackground = true;
        writer.Start();
        int interval = 2;
        string gateNames = null;
        bool observe = false;
        for (int i = 1; i < args.Length; i++)
        {
            if (args[i] == "--observe")
            {
                observe = true;
            }
            else if (i + 1 < args.Length && args[i] == "--interval")
            {
                int.TryParse(args[i + 1], NumberStyles.Integer, CultureInfo.InvariantCulture, out interval);
            }
            else if (i + 1 < args.Length && args[i] == "--gate-names")
            {
                gateNames = args[i + 1];
            }
        }
        if (interval < 1)
        {
            interval = 2;
        }
        // A memgov that ended without resuming (killed, crashed) left its pauses in the file: undo them first.
        RecoverHeld();
        Thread gateThread = null;
        if (!observe && gateNames != null)
        {
            freezable = ParseNames(gateNames);
            if (freezable == null)
            {
                EmitOff("bad --gate-names");
            }
            else
            {
                gateThread = new Thread(EdgeLoop);
                gateThread.IsBackground = true;
                gateThread.Start();
            }
        }
        // A memgov that ended while compilers were capped left the cap: lift it before anything else.
        SetCpuRate(100);
        Thread commands = new Thread(ReadCommands);
        commands.IsBackground = true;
        commands.Start();
        Thread resumer = new Thread(ResumeWhenDue);
        resumer.IsBackground = true;
        resumer.Start();
        while (!stop)
        {
            try
            {
                Emit(Sample());
            }
            catch (Exception)
            {
                // A sample that fails (a process ended while it was read) is skipped; the next one tries again.
            }
            for (int waited = 0; waited < interval * 10 && !stop; waited++)
            {
                Thread.Sleep(100);
            }
        }
        if (gateThread != null)
        {
            // The edge loop puts the job's own limit back when it sees stop; give it a moment.
            gateThread.Join(3000);
        }
        ResumeAll();
        SetCpuRate(100);
        Outbox.CompleteAdding();
        writer.Join(1000);
        return 0;
    }

    /// <summary>One line for stdout; never blocks (the sample loop and the gate both call it).</summary>
    private static void Emit(string json)
    {
        if (!Outbox.TryAdd(json))
        {
            Interlocked.Increment(ref droppedLines);
        }
    }

    /// <summary>The writer thread: the only one that touches stdout.</summary>
    private static void WriteOutbox()
    {
        try
        {
            foreach (string line in Outbox.GetConsumingEnumerable())
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        }
        catch (Exception)
        {
            // stdout closed: the daemon is gone; Main ends on stdin EOF.
        }
    }

    /// <summary>The self-test's own job (MEMGOV_JOB_NAME, a name in the agents' job family), or null.</summary>
    private static string TestJobName()
    {
        string name = Environment.GetEnvironmentVariable("MEMGOV_JOB_NAME");
        return !string.IsNullOrEmpty(name) && name.StartsWith(AgentJobName + "Test", StringComparison.Ordinal) ? name : null;
    }

    private static string JobName()
    {
        return TestJobName() ?? AgentJobName;
    }

    /// <summary>The job, opened once it exists (ptyhost makes it when the first agent starts).</summary>
    private static IntPtr Job()
    {
        if (job == IntPtr.Zero)
        {
            job = NativeMethods.OpenJobObjectW(JobObjectQuery, false, JobName());
        }
        return job;
    }

    private static string Sample()
    {
        MemoryStatus status = new MemoryStatus();
        status.Length = (uint)Marshal.SizeOf(typeof(MemoryStatus));
        if (!NativeMethods.GlobalMemoryStatusEx(ref status))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        StringBuilder sb = new StringBuilder();
        sb.Append("{\"ramTotalMb\":").Append(Mb(status.TotalPhys));
        sb.Append(",\"ramAvailMb\":").Append(Mb(status.AvailPhys));
        sb.Append(",\"commitLimitMb\":").Append(Mb(status.TotalPageFile));
        sb.Append(",\"commitAvailMb\":").Append(Mb(status.AvailPageFile));
        sb.Append(",\"procs\":[");
        bool first = true;
        int self = SelfId;
        foreach (int pid in JobProcessIds())
        {
            if (pid == self)
            {
                continue;
            }
            // Read everything first: a process that ends half way must not leave half an entry behind.
            string entry = Entry(pid);
            if (entry == null)
            {
                continue;
            }
            if (!first)
            {
                sb.Append(',');
            }
            first = false;
            sb.Append(entry);
        }
        int heldNow;
        lock (Gate)
        {
            heldNow = GateHeld.Count;
        }
        return sb.Append("],\"gateHeld\":").Append(heldNow.ToString(CultureInfo.InvariantCulture)).Append('}').ToString();
    }

    private static readonly int SelfId = Process.GetCurrentProcess().Id;

    /// <summary>
    /// One process's line, read through one handle: its name, private memory and priority (null when it ended). Not
    /// System.Diagnostics.Process, which reads the whole system's process list for every process it opens: with a
    /// build's dozens of processes every two seconds that alone kept a CPU busy.
    /// </summary>
    private static string Entry(int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
        if (process == IntPtr.Zero)
        {
            return null;
        }
        try
        {
            StringBuilder path = new StringBuilder(1024);
            uint size = (uint)path.Capacity;
            if (!NativeMethods.QueryFullProcessImageNameW(process, 0, path, ref size))
            {
                return null;
            }
            MemoryCounters counters = new MemoryCounters();
            counters.Size = (uint)Marshal.SizeOf(typeof(MemoryCounters));
            if (!NativeMethods.GetProcessMemoryInfo(process, ref counters, counters.Size))
            {
                return null;
            }
            uint c = NativeMethods.GetPriorityClass(process);
            string priority = c == IdleClass ? "idle" : c == BelowNormalClass ? "below" : "normal";
            return "{\"pid\":" + pid.ToString(CultureInfo.InvariantCulture)
                + ",\"name\":" + Json(Path.GetFileNameWithoutExtension(path.ToString(0, (int)size)))
                + ",\"mb\":" + Mb(counters.PrivateUsage.ToUInt64())
                + ",\"prio\":\"" + priority + "\"}";
        }
        finally
        {
            NativeMethods.CloseHandle(process);
        }
    }

    private static List<int> JobProcessIds()
    {
        List<int> ids = new List<int>();
        IntPtr handle = Job();
        if (handle == IntPtr.Zero)
        {
            return ids;
        }
        // JOBOBJECT_BASIC_PROCESS_ID_LIST: two counts, then the ids (pointer-sized).
        int length = 8 + IntPtr.Size * MaxProcesses;
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try
        {
            if (!NativeMethods.QueryInformationJobObject(handle, JobObjectBasicProcessIdList, buffer, length, IntPtr.Zero))
            {
                return ids;
            }
            int count = Marshal.ReadInt32(buffer, 4);
            for (int i = 0; i < count && i < MaxProcesses; i++)
            {
                ids.Add((int)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64());
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
        return ids;
    }

    /// <summary>Whether pid is a process of the agents' job and not this one: the only ones this program touches.</summary>
    private static bool Allowed(int pid)
    {
        return pid != SelfId && JobProcessIds().Contains(pid);
    }

    private static void ReadCommands()
    {
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            try
            {
                Run(line.Trim().Split(' '));
            }
            catch (Exception)
            {
                // A bad command is ignored.
            }
            if (stop)
            {
                return;
            }
        }
        // The daemon is gone: put everything back and end.
        stop = true;
    }

    private static void Run(string[] parts)
    {
        if (parts.Length == 1 && parts[0] == "exit")
        {
            stop = true;
            return;
        }
        if (parts.Length == 2 && parts[0] == "cpurate")
        {
            int percent;
            if (int.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out percent))
            {
                SetCpuRate(percent);
            }
            return;
        }
        int pid;
        if (parts.Length < 2 || !int.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out pid) || !Allowed(pid))
        {
            return;
        }
        if (parts[0] == "throttle")
        {
            Throttle(pid);
            return;
        }
        if (parts[0] == "trim")
        {
            Trim(pid);
            return;
        }
        if (parts.Length < 3)
        {
            return;
        }
        if (parts[0] == "memprio")
        {
            SetMemoryPriority(pid, parts[2] == "low" ? MemoryPriorityLow : MemoryPriorityNormal);
        }
        else if (parts[0] == "iopriority")
        {
            int level = ParseIoPriority(parts[2]);
            if (level >= 0)
            {
                SetIoPriority(pid, level);
            }
        }
        else if (parts[0] == "priority")
        {
            uint cls = parts[2] == "idle" ? IdleClass : parts[2] == "below" ? BelowNormalClass : NormalClass;
            IntPtr process = NativeMethods.OpenProcess(ProcessSetInformation, false, pid);
            if (process != IntPtr.Zero)
            {
                NativeMethods.SetPriorityClass(process, cls);
                NativeMethods.CloseHandle(process);
            }
        }
        else if (parts[0] == "suspend")
        {
            int ms;
            if (!int.TryParse(parts[2], NumberStyles.Integer, CultureInfo.InvariantCulture, out ms) || ms < 1)
            {
                return;
            }
            Suspend(pid, Math.Min(ms, MaxSuspendMs));
        }
    }

    /// <summary>The throttle job, made once. A process already in the agents' job is nested in it (Windows 8+).</summary>
    private static IntPtr ThrottleJob()
    {
        if (throttleJob == IntPtr.Zero)
        {
            string test = TestJobName();
            throttleJob = NativeMethods.CreateJobObjectW(IntPtr.Zero, test != null ? test + "Throttle" : ThrottleJobName);
        }
        return throttleJob;
    }

    /// <summary>The CPU cap of the compilers in the throttle job, percent of the sandbox; 100 or more lifts it.</summary>
    private static void SetCpuRate(int percent)
    {
        IntPtr throttle = ThrottleJob();
        if (throttle == IntPtr.Zero)
        {
            return;
        }
        CpuRateControl info = new CpuRateControl();
        if (percent < 100)
        {
            info.ControlFlags = CpuRateEnable | CpuRateHardCap;
            info.CpuRate = (uint)(Math.Max(1, percent) * 100);
        }
        NativeMethods.SetInformationJobObject(throttle, JobObjectCpuRateControlInformation, ref info, Marshal.SizeOf(typeof(CpuRateControl)));
    }

    private static void Throttle(int pid)
    {
        IntPtr throttle = ThrottleJob();
        if (throttle == IntPtr.Zero)
        {
            return;
        }
        IntPtr process = NativeMethods.OpenProcess(ProcessSetQuota | ProcessTerminate, false, pid);
        if (process == IntPtr.Zero)
        {
            return;
        }
        try
        {
            NativeMethods.AssignProcessToJobObject(throttle, process);
        }
        finally
        {
            NativeMethods.CloseHandle(process);
        }
    }

    /// <summary>Low memory priority: Windows trims this process's pages before others' (the agents keep theirs).</summary>
    private static void SetMemoryPriority(int pid, uint priority)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessSetInformation, false, pid);
        if (process == IntPtr.Zero)
        {
            return;
        }
        try
        {
            uint value = priority;
            NativeMethods.SetProcessInformation(process, ProcessMemoryPriorityClass, ref value, sizeof(uint));
        }
        finally
        {
            NativeMethods.CloseHandle(process);
        }
    }

    /// <summary>verylow, low or normal to the IO priority value; -1 when it is none of them.</summary>
    private static int ParseIoPriority(string word)
    {
        if (word == "verylow")
        {
            return IoPriorityVeryLow;
        }
        if (word == "low")
        {
            return IoPriorityLow;
        }
        return word == "normal" ? IoPriorityNormal : -1;
    }

    /// <summary>The process's disk requests queue behind the others' (needs no privilege for very low and low).</summary>
    private static void SetIoPriority(int pid, int level)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessSetInformation, false, pid);
        if (process == IntPtr.Zero)
        {
            return;
        }
        try
        {
            int value = level;
            int status = NativeMethods.NtSetInformationProcess(process, ProcessIoPriority, ref value, sizeof(int));
            if (status != 0)
            {
                throw new Win32Exception((int)NativeMethods.RtlNtStatusToDosError(status));
            }
        }
        finally
        {
            NativeMethods.CloseHandle(process);
        }
    }

    /// <summary>A waiting compiler's pages go to the paging file now, so the ones that run have the RAM.</summary>
    private static void Trim(int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessSetQuota, false, pid);
        if (process == IntPtr.Zero)
        {
            return;
        }
        try
        {
            NativeMethods.SetProcessWorkingSetSize(process, new IntPtr(-1), new IntPtr(-1));
        }
        finally
        {
            NativeMethods.CloseHandle(process);
        }
    }

    private static void Suspend(int pid, int ms)
    {
        lock (Gate)
        {
            if (Paused.ContainsKey(pid) || GateHeld.ContainsKey(pid))
            {
                return;
            }
            IntPtr process = NativeMethods.OpenProcess(ProcessSuspendResume, false, pid);
            if (process == IntPtr.Zero)
            {
                return;
            }
            try
            {
                // Recorded before the pause, so a memgov that dies right after still lets the next one resume it.
                Paused[pid] = DateTime.UtcNow.AddMilliseconds(ms);
                SaveHeld();
                NativeMethods.NtSuspendProcess(process);
            }
            finally
            {
                NativeMethods.CloseHandle(process);
            }
        }
    }

    private static void Resume(int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessSuspendResume, false, pid);
        if (process != IntPtr.Zero)
        {
            NativeMethods.NtResumeProcess(process);
            NativeMethods.CloseHandle(process);
        }
    }

    /// <summary>A paused process always comes back: when its time is up (checked every 100 ms).</summary>
    private static void ResumeWhenDue()
    {
        while (true)
        {
            Thread.Sleep(100);
            lock (Gate)
            {
                List<int> due = new List<int>();
                foreach (KeyValuePair<int, DateTime> p in Paused)
                {
                    if (p.Value <= DateTime.UtcNow)
                    {
                        due.Add(p.Key);
                    }
                }
                foreach (int pid in due)
                {
                    Resume(pid);
                    Paused.Remove(pid);
                }
                if (due.Count > 0)
                {
                    SaveHeld();
                }
            }
        }
    }

    private static void ResumeAll()
    {
        lock (Gate)
        {
            foreach (int pid in new List<int>(Paused.Keys))
            {
                Resume(pid);
            }
            Paused.Clear();
            foreach (Tracked t in GateHeld.Values)
            {
                NativeMethods.NtResumeProcess(t.Handle);
                NativeMethods.CloseHandle(t.Handle);
            }
            GateHeld.Clear();
            foreach (Tracked t in Young.Values)
            {
                NativeMethods.CloseHandle(t.Handle);
            }
            Young.Clear();
            SaveHeld();
        }
    }

    /// <summary>The processes paused or held by the gate right now, one id per line (empty: the file goes). Called with Gate held.</summary>
    private static void SaveHeld()
    {
        try
        {
            if (Paused.Count == 0 && GateHeld.Count == 0)
            {
                File.Delete(HeldFile);
                return;
            }
            List<string> lines = new List<string>();
            foreach (int pid in Paused.Keys)
            {
                lines.Add(pid.ToString(CultureInfo.InvariantCulture));
            }
            foreach (int pid in GateHeld.Keys)
            {
                if (!Paused.ContainsKey(pid))
                {
                    lines.Add(pid.ToString(CultureInfo.InvariantCulture));
                }
            }
            File.WriteAllLines(HeldFile, lines.ToArray());
        }
        catch (IOException)
        {
            // Best effort: the in-memory list still resumes every pause while this memgov runs.
        }
        catch (UnauthorizedAccessException)
        {
            // Same as above.
        }
    }

    /// <summary>Resumes what an earlier memgov paused and never resumed. Resuming a running process changes nothing.</summary>
    private static void RecoverHeld()
    {
        try
        {
            if (!File.Exists(HeldFile))
            {
                return;
            }
            foreach (string line in File.ReadAllLines(HeldFile))
            {
                int pid;
                if (int.TryParse(line.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out pid) && pid > 0)
                {
                    Resume(pid);
                }
            }
            File.Delete(HeldFile);
        }
        catch (IOException)
        {
            // Nothing more to do: the file stays and the next start tries again.
        }
        catch (UnauthorizedAccessException)
        {
            // Same as above.
        }
    }

    // ---- The edge rule ---------------------------------------------------------------------------------------------
    // Builds run at full speed. Only at the very edge of memory (free commit under EdgeHoldBelow percent) the biggest
    // growing build program of the agents' job is frozen, and let go one at a time once memory is back (LevelTick,
    // ReleaseDue). The last-resort limit on the job stays (LevelTick). Nothing is ever killed. With --observe none of
    // this runs: memgov only samples.

    /// <summary>The program names the edge rule may freeze (lower case); null when the list is missing or too long.</summary>
    private static HashSet<string> ParseNames(string names)
    {
        if (names == null)
        {
            return null;
        }
        HashSet<string> set = new HashSet<string>();
        foreach (string raw in names.Split(','))
        {
            string name = raw.Trim().ToLowerInvariant();
            if (name.Length > 0)
            {
                set.Add(name);
            }
        }
        return set.Count == 0 || set.Count > MaxGateNames ? null : set;
    }

    private static string EventStart(string kind)
    {
        long at = (long)(DateTime.UtcNow - Epoch).TotalMilliseconds;
        return "{\"event\":\"gate\",\"kind\":\"" + kind + "\",\"at\":" + Num(at);
    }

    private static string Num(long value)
    {
        return value.ToString(CultureInfo.InvariantCulture);
    }

    private static void EmitOff(string reason)
    {
        if (reason.Length > 150)
        {
            reason = reason.Substring(0, 150);
        }
        Emit(EventStart("off") + ",\"reason\":" + Json(reason) + "}");
    }

    /// <summary>Opens the job, then every tick checks the edge rule and the last-resort limit until stop.</summary>
    private static void EdgeLoop()
    {
        IntPtr h = IntPtr.Zero;
        try
        {
            // The job does not exist until the first ptyhost makes it.
            while (!stop)
            {
                h = NativeMethods.OpenJobObjectW(JobObjectQuery | JobObjectSetAttributes, false, JobName());
                if (h != IntPtr.Zero)
                {
                    break;
                }
                if (Marshal.GetLastWin32Error() == ErrorAccessDenied)
                {
                    EmitOff("cannot open the agents' job (access denied)");
                    return;
                }
                Thread.Sleep(500);
            }
            if (h == IntPtr.Zero)
            {
                return;
            }
            Emit(EventStart("ready") + ",\"mode\":\"edge\"}");
            DateTime lastTick = DateTime.UtcNow;
            while (!stop)
            {
                Thread.Sleep((int)EdgePollMs);
                if ((DateTime.UtcNow - lastTick).TotalMilliseconds >= EdgeTickMs)
                {
                    lastTick = DateTime.UtcNow;
                    Tick(h);
                }
                ReleaseDue();
            }
        }
        catch (Exception e)
        {
            EmitOff(e.Message);
        }
        finally
        {
            if (h != IntPtr.Zero)
            {
                if (originalBackstopMb > 0)
                {
                    SetBackstop(h, originalBackstopMb);
                }
                NativeMethods.CloseHandle(h);
            }
        }
    }

    /// <summary>The lower-case program name (no folder, no .exe) of an open process, or null.</summary>
    private static string ImageName(IntPtr process)
    {
        StringBuilder path = new StringBuilder(1024);
        uint size = (uint)path.Capacity;
        if (!NativeMethods.QueryFullProcessImageNameW(process, 0, path, ref size))
        {
            return null;
        }
        return Path.GetFileNameWithoutExtension(path.ToString(0, (int)size)).ToLowerInvariant();
    }

    /// <summary>
    /// Starts watching a process if the edge rule may freeze it by name; returns its name, or null when it is not one of
    /// those (or is already watched or held).
    /// </summary>
    private static string Track(int pid)
    {
        if (pid <= 0 || pid == SelfId)
        {
            return null;
        }
        IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited | ProcessSuspendResume | ProcessSynchronize, false, pid);
        if (process == IntPtr.Zero)
        {
            return null;
        }
        bool kept = false;
        try
        {
            string name = ImageName(process);
            if (name == null || !freezable.Contains(name))
            {
                return null;
            }
            lock (Gate)
            {
                if (Young.ContainsKey(pid) || GateHeld.ContainsKey(pid))
                {
                    return null;
                }
                Tracked t = new Tracked();
                t.Handle = process;
                t.Name = name;
                t.Started = DateTime.UtcNow;
                Young[pid] = t;
            }
            kept = true;
            return name;
        }
        finally
        {
            if (!kept)
            {
                NativeMethods.CloseHandle(process);
            }
        }
    }

    /// <summary>Whether the process behind an open handle has ended.</summary>
    private static bool Exited(IntPtr handle)
    {
        return NativeMethods.WaitForSingleObject(handle, 0) == WaitObject0;
    }

    /// <summary>Every EdgeTickMs: the edge rule and the backstop, then the watched handles of programs that ended or were not held.</summary>
    private static void Tick(IntPtr h)
    {
        try
        {
            LevelTick(h);
        }
        catch (Exception)
        {
            // The edge rule failing once (a process ended while it was read) is skipped; the next tick tries again.
        }
        DateTime now = DateTime.UtcNow;
        lock (Gate)
        {
            List<int> old = new List<int>();
            foreach (KeyValuePair<int, Tracked> p in Young)
            {
                if ((now - p.Value.Started).TotalMilliseconds > YoungMs || Exited(p.Value.Handle))
                {
                    old.Add(p.Key);
                }
            }
            foreach (int pid in old)
            {
                NativeMethods.CloseHandle(Young[pid].Handle);
                Young.Remove(pid);
            }
            List<int> gone = new List<int>();
            foreach (KeyValuePair<int, Tracked> p in GateHeld)
            {
                if (Exited(p.Value.Handle))
                {
                    gone.Add(p.Key);
                }
            }
            foreach (int pid in gone)
            {
                NativeMethods.CloseHandle(GateHeld[pid].Handle);
                GateHeld.Remove(pid);
            }
            if (gone.Count > 0)
            {
                SaveHeld();
            }
        }
    }

    /// <summary>Free commit in percent and the numbers behind it (MB); false when Windows will not say.</summary>
    private static bool ReadCommit(out double freePercent, out long limitMb, out long usedMb)
    {
        freePercent = 100;
        limitMb = 0;
        usedMb = 0;
        MemoryStatus status = new MemoryStatus();
        status.Length = (uint)Marshal.SizeOf(typeof(MemoryStatus));
        if (!NativeMethods.GlobalMemoryStatusEx(ref status) || status.TotalPageFile == 0)
        {
            return false;
        }
        limitMb = (long)(status.TotalPageFile / (ulong)BytesPerMb);
        long availMb = (long)(status.AvailPageFile / (ulong)BytesPerMb);
        usedMb = Math.Max(0, limitMb - availMb);
        freePercent = availMb * 100.0 / limitMb;
        return true;
    }

    private static string NextLevel(double freePercent, string previous)
    {
        if (freePercent < LevelHoldBelow || (previous != "ok" && freePercent < LevelHoldUntil))
        {
            return "hold";
        }
        return "ok";
    }

    /// <summary>The job's current limit in MB when it has a memory limit at all (the last-resort backstop), else -1.</summary>
    private static long ReadBackstop(IntPtr h)
    {
        IntPtr buffer = Marshal.AllocHGlobal(ExtendedLimitSize);
        try
        {
            if (!NativeMethods.QueryInformationJobObject(h, ExtendedLimitInformation, buffer, ExtendedLimitSize, IntPtr.Zero))
            {
                return -1;
            }
            if ((Marshal.ReadInt32(buffer, ExtendedFlagsOffset) & (int)JobObjectLimitJobMemory) == 0)
            {
                return -1;
            }
            return (long)((ulong)Marshal.ReadInt64(buffer, ExtendedJobMemoryOffset) / (ulong)BytesPerMb);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    /// <summary>Changes only the memory limit of the job (every other limit stays as ptyhost set it).</summary>
    private static bool SetBackstop(IntPtr h, long mb)
    {
        IntPtr buffer = Marshal.AllocHGlobal(ExtendedLimitSize);
        try
        {
            if (!NativeMethods.QueryInformationJobObject(h, ExtendedLimitInformation, buffer, ExtendedLimitSize, IntPtr.Zero))
            {
                return false;
            }
            Marshal.WriteInt32(buffer, ExtendedFlagsOffset, Marshal.ReadInt32(buffer, ExtendedFlagsOffset) | (int)JobObjectLimitJobMemory);
            Marshal.WriteInt64(buffer, ExtendedJobMemoryOffset, (long)((ulong)mb * (ulong)BytesPerMb));
            return NativeMethods.SetInformationJobObject(h, ExtendedLimitInformation, buffer, ExtendedLimitSize);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    /// <summary>The processes of the job (not this one) with their private memory in bytes.</summary>
    private static Dictionary<int, long> JobPrivate()
    {
        Dictionary<int, long> result = new Dictionary<int, long>();
        int self = SelfId;
        foreach (int pid in JobProcessIds())
        {
            if (pid == self)
            {
                continue;
            }
            IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
            if (process == IntPtr.Zero)
            {
                continue;
            }
            try
            {
                MemoryCounters counters = new MemoryCounters();
                counters.Size = (uint)Marshal.SizeOf(typeof(MemoryCounters));
                if (NativeMethods.GetProcessMemoryInfo(process, ref counters, counters.Size))
                {
                    result[pid] = (long)counters.PrivateUsage.ToUInt64();
                }
            }
            finally
            {
                NativeMethods.CloseHandle(process);
            }
        }
        return result;
    }

    /// <summary>
    /// Every tick: the last-resort limit follows what the rest of the sandbox uses (commit limit minus commit used
    /// outside the job minus headroom, at least the job's own size), and the level rule holds the biggest growing
    /// build program while free commit is low. Only runs while the gate runs, that is, while the governor is on.
    /// </summary>
    private static void LevelTick(IntPtr h)
    {
        double freePercent;
        long limitMb;
        long usedMb;
        if (!ReadCommit(out freePercent, out limitMb, out usedMb))
        {
            return;
        }
        DateTime now = DateTime.UtcNow;
        Dictionary<int, long> procs = JobPrivate();
        long jobMb = 0;
        foreach (KeyValuePair<int, long> p in procs)
        {
            jobMb += p.Value / 1048576L;
        }
        if ((now - growthAt).TotalMilliseconds >= LevelGrowthLookMs)
        {
            Dictionary<int, long> grew = new Dictionary<int, long>();
            foreach (KeyValuePair<int, long> p in procs)
            {
                long before;
                grew[p.Key] = growthBase.TryGetValue(p.Key, out before) ? (p.Value - before) / 1048576L : 0;
            }
            grewMb = grew;
            growthBase = procs;
            growthAt = now;
        }
        string next = NextLevel(freePercent, level);
        bool changed = next != level;
        level = next;
        string heldName = null;
        if (level != "ok" && (now - lastLevelHold).TotalMilliseconds >= LevelHoldGapMs)
        {
            heldName = HoldBiggestGrowing(procs, now);
        }
        if (changed || heldName != null)
        {
            Emit(EventStart("level") + ",\"level\":\"" + level + "\",\"freePercent\":" + Num((long)Math.Round(freePercent))
                + ",\"jobMb\":" + Num(jobMb) + (heldName != null ? ",\"held\":" + Json(heldName) : "") + "}");
        }
        if (originalBackstopMb < 0)
        {
            originalBackstopMb = ReadBackstop(h);
        }
        if (originalBackstopMb > 0 && (changed || (now - lastBackstop).TotalMilliseconds >= BackstopEveryMs))
        {
            lastBackstop = now;
            long headroom = Math.Max(BackstopMinHeadroomMb, limitMb * BackstopHeadroomPercent / 100);
            long room = limitMb - Math.Max(0, usedMb - jobMb) - headroom;
            long want = Math.Max(jobMb, room);
            if (Math.Abs(want - lastBackstopMb) >= 128 || changed)
            {
                if (SetBackstop(h, want))
                {
                    lastBackstopMb = want;
                    Emit(EventStart("limit") + ",\"limitMb\":" + Num(want) + ",\"jobMb\":" + Num(jobMb) + "}");
                }
            }
        }
    }

    /// <summary>Holds the biggest build program of the job that is still growing, whatever its age; its name, or null.</summary>
    private static string HoldBiggestGrowing(Dictionary<int, long> procs, DateTime now)
    {
        lock (Gate)
        {
            int levelHeld = 0;
            foreach (KeyValuePair<int, Tracked> p in GateHeld)
            {
                if (p.Value.Level)
                {
                    levelHeld++;
                }
            }
            if (levelHeld >= LevelMaxHeld)
            {
                return null;
            }
        }
        List<KeyValuePair<int, long>> candidates = new List<KeyValuePair<int, long>>();
        foreach (KeyValuePair<int, long> p in procs)
        {
            long grew;
            if (!grewMb.TryGetValue(p.Key, out grew) || grew < LevelMinGrowMb)
            {
                continue;
            }
            lock (Gate)
            {
                if (GateHeld.ContainsKey(p.Key) || Paused.ContainsKey(p.Key))
                {
                    continue;
                }
            }
            candidates.Add(p);
        }
        candidates.Sort(delegate(KeyValuePair<int, long> x, KeyValuePair<int, long> y)
        {
            int bySize = y.Value.CompareTo(x.Value);
            return bySize != 0 ? bySize : x.Key.CompareTo(y.Key);
        });
        // The biggest one the gate may freeze by name (an agent's own program is never held).
        for (int i = 0; i < candidates.Count && i < 8; i++)
        {
            int pid = candidates[i].Key;
            Track(pid);
            string name = null;
            lock (Gate)
            {
                Tracked t;
                if (Young.TryGetValue(pid, out t))
                {
                    name = t.Name;
                }
            }
            if (name != null && Hold(pid, true))
            {
                lastLevelHold = now;
                return name;
            }
        }
        return null;
    }

    /// <summary>Freezes a watched process (unless the governor's timed pause has it); false when it was not frozen.</summary>
    private static bool Hold(int pid, bool byLevel)
    {
        lock (Gate)
        {
            Tracked t;
            if (Paused.ContainsKey(pid) || GateHeld.ContainsKey(pid) || !Young.TryGetValue(pid, out t))
            {
                return false;
            }
            Young.Remove(pid);
            t.HeldAt = DateTime.UtcNow;
            t.Level = byLevel;
            GateHeld[pid] = t;
            // Recorded before the freeze, like the governor's pauses: a memgov that dies right after is undone by the next.
            SaveHeld();
            int status = NativeMethods.NtSuspendProcess(t.Handle);
            if (status != 0)
            {
                GateHeld.Remove(pid);
                NativeMethods.CloseHandle(t.Handle);
                SaveHeld();
                return false;
            }
            return true;
        }
    }

    /// <summary>Once free commit is back (level ok): lets go one process (the oldest) every ReleaseMs. No time limit while it is low.</summary>
    private static void ReleaseDue()
    {
        List<Released> done = new List<Released>();
        lock (Gate)
        {
            if (GateHeld.Count == 0)
            {
                return;
            }
            DateTime now = DateTime.UtcNow;
            if (GateHeld.Count > 0 && level == "ok" && (now - lastRelease).TotalMilliseconds >= ReleaseMs)
            {
                int oldest = 0;
                DateTime oldestAt = DateTime.MaxValue;
                foreach (KeyValuePair<int, Tracked> p in GateHeld)
                {
                    if (p.Value.HeldAt < oldestAt || (p.Value.HeldAt == oldestAt && p.Key < oldest))
                    {
                        oldest = p.Key;
                        oldestAt = p.Value.HeldAt;
                    }
                }
                done.Add(ReleaseOne(oldest, now));
                lastRelease = now;
            }
            if (done.Count > 0)
            {
                SaveHeld();
            }
        }
        foreach (Released r in done)
        {
            Emit(EventStart("release") + ",\"pid\":" + Num(r.Pid) + ",\"name\":" + Json(r.Name) + ",\"heldMs\":" + Num(r.HeldMs) + "}");
        }
    }

    /// <summary>Resumes and forgets one held process. Called with Gate held.</summary>
    private static Released ReleaseOne(int pid, DateTime now)
    {
        Tracked t = GateHeld[pid];
        NativeMethods.NtResumeProcess(t.Handle);
        NativeMethods.CloseHandle(t.Handle);
        GateHeld.Remove(pid);
        Released r = new Released();
        r.Pid = pid;
        r.Name = t.Name;
        r.HeldMs = (long)(now - t.HeldAt).TotalMilliseconds;
        return r;
    }

    private static string Mb(ulong bytes)
    {
        return Math.Floor(bytes / BytesPerMb).ToString("0", CultureInfo.InvariantCulture);
    }

    private static string Json(string value)
    {
        StringBuilder sb = new StringBuilder("\"");
        foreach (char c in value)
        {
            if (c == '"' || c == '\\')
            {
                sb.Append('\\').Append(c);
            }
            else if (c < 0x20)
            {
                sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
            }
            else
            {
                sb.Append(c);
            }
        }
        return sb.Append('"').ToString();
    }
}
