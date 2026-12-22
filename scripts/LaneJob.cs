// LaneJob.exe: runs one test lane in a job object of its own (test-only, never copied into a sandbox). C# 5, compiled
// with the .NET Framework csc.exe and run by path:
//   LaneJob --parent <pid> -- <program> <args...>
// The job is unnamed and kill-on-close, its handle held only here: when this program ends in any way (the lane exited,
// the parent went away, it was killed) the kernel ends what the lane started, and nothing else. Nothing is scanned for.
//   stderr `@@lane-job left <pid> <image>`   a process still running 2 s after the program exited (then ended)
//   stderr `@@lane-job failed <reason>`      the program never ran; exit code 125
// Otherwise the exit code is the program's; 1 when the parent went away.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class LaneJob
{
    private const int ExitFailed = 125;
    private const int ExitParentGone = 1;
    private const int DrainMs = 2000;
    private const uint DrainPollMs = 50;
    private const int MaxJobProcesses = 4096;
    private const uint CreateSuspended = 0x00000004;
    private const int StartfUseStdHandles = 0x00000100;
    private const int StdInputHandle = -10;
    private const int StdOutputHandle = -11;
    private const int StdErrorHandle = -12;
    private const int JobObjectBasicProcessIdList = 3;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JobObjectLimitKillOnJobClose = 0x00002000;
    private const int ErrorMoreData = 234;
    private const uint Synchronize = 0x00100000;
    private const uint ProcessQueryLimited = 0x1000;
    private const uint CtrlCEvent = 0;
    private const uint CtrlBreakEvent = 1;
    private const uint WaitObject0 = 0;
    private const uint WaitTimeout = 0x102;
    private const uint Infinite = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Cb;
        public IntPtr Reserved;
        public IntPtr Desktop;
        public IntPtr Title;
        public int X;
        public int Y;
        public int XSize;
        public int YSize;
        public int XCountChars;
        public int YCountChars;
        public int FillAttribute;
        public int Flags;
        public short ShowWindow;
        public short Reserved2;
        public IntPtr Reserved2Pointer;
        public IntPtr StdInput;
        public IntPtr StdOutput;
        public IntPtr StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr Process;
        public IntPtr Thread;
        public int ProcessId;
        public int ThreadId;
    }

    // JOBOBJECT_BASIC_LIMIT_INFORMATION, IO_COUNTERS and JOBOBJECT_EXTENDED_LIMIT_INFORMATION.
    [StructLayout(LayoutKind.Sequential)]
    private struct JobBasicLimit
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JobExtendedLimit
    {
        public JobBasicLimit BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    private delegate bool ConsoleHandler(uint ctrlType);

    /// <summary>Kept in a field: the console calls it for as long as the process runs.</summary>
    private static ConsoleHandler ctrlHandler;

    private static class NativeMethods
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetConsoleCtrlHandler(ConsoleHandler handler, bool add);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobExtendedLimit info, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, out int returned);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, string currentDirectory, ref StartupInfo startupInfo, out ProcessInformation processInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr thread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr process, uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref int size);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GetStdHandle(int which);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll")]
        public static extern IntPtr GetCurrentProcess();
    }

    static int Main()
    {
        int parentId;
        string commandLine;
        if (!ParseCommandLine(Environment.CommandLine, out parentId, out commandLine))
        {
            return Failed("usage: LaneJob --parent <pid> -- <program> <args...>");
        }
        // Ctrl+C and Ctrl+Break reach the program (it shares the console) and are its to handle. Handlers are not
        // inherited.
        ctrlHandler = OnConsoleEvent;
        NativeMethods.SetConsoleCtrlHandler(ctrlHandler, true);
        try
        {
            return Run(parentId, commandLine);
        }
        catch (Win32Exception e)
        {
            return Failed(e.Message);
        }
    }

    private static bool OnConsoleEvent(uint ctrlType)
    {
        return ctrlType == CtrlCEvent || ctrlType == CtrlBreakEvent;
    }

    private static int Failed(string reason)
    {
        Console.Error.WriteLine("@@lane-job failed " + reason.Replace('\r', ' ').Replace('\n', ' '));
        return ExitFailed;
    }

    private static Win32Exception LastError(string step)
    {
        int error = Marshal.GetLastWin32Error();
        return new Win32Exception(error, step + ": " + new Win32Exception(error).Message + " (" + error + ")");
    }

    /// <summary>
    /// Takes this program's own tokens off the raw command line; what follows `--` is the program's command line, with
    /// the caller's quoting untouched.
    /// </summary>
    private static bool ParseCommandLine(string line, out int parentId, out string commandLine)
    {
        parentId = 0;
        commandLine = "";
        int at = 0;
        if (line.Length > 0 && line[0] == '"')
        {
            int close = line.IndexOf('"', 1);
            at = close < 0 ? line.Length : close + 1;
        }
        else
        {
            while (at < line.Length && !IsSpace(line[at]))
            {
                at++;
            }
        }
        if (NextToken(line, ref at) != "--parent" || !int.TryParse(NextToken(line, ref at), out parentId) || parentId <= 0 ||
            NextToken(line, ref at) != "--")
        {
            return false;
        }
        commandLine = line.Substring(at).TrimStart(' ', '\t');
        return commandLine.Length > 0;
    }

    private static bool IsSpace(char c)
    {
        return c == ' ' || c == '\t';
    }

    private static string NextToken(string line, ref int at)
    {
        while (at < line.Length && IsSpace(line[at]))
        {
            at++;
        }
        int start = at;
        while (at < line.Length && !IsSpace(line[at]))
        {
            at++;
        }
        return line.Substring(start, at - start);
    }

    /// <summary>When the process started (FILETIME).</summary>
    private static long StartTime(IntPtr process)
    {
        long creation;
        long exit;
        long kernel;
        long user;
        if (!NativeMethods.GetProcessTimes(process, out creation, out exit, out kernel, out user))
        {
            throw LastError("GetProcessTimes");
        }
        return creation;
    }

    /// <summary>The parent, to wait on. A process that started after this one only reuses the parent's id.</summary>
    private static IntPtr OpenParent(int pid)
    {
        IntPtr parent = NativeMethods.OpenProcess(Synchronize | ProcessQueryLimited, false, pid);
        if (parent == IntPtr.Zero)
        {
            throw LastError("parent " + pid + " cannot be opened");
        }
        if (StartTime(parent) >= StartTime(NativeMethods.GetCurrentProcess()) ||
            NativeMethods.WaitForSingleObject(parent, 0) != WaitTimeout)
        {
            NativeMethods.CloseHandle(parent);
            throw new Win32Exception(0, "parent " + pid + " is not running");
        }
        return parent;
    }

    /// <summary>Unnamed, not inheritable (no security attributes), and kill-on-close is its only limit.</summary>
    private static IntPtr CreateJob()
    {
        IntPtr job = NativeMethods.CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero)
        {
            throw LastError("CreateJobObject");
        }
        JobExtendedLimit info = new JobExtendedLimit();
        info.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnJobClose;
        if (!NativeMethods.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(JobExtendedLimit))))
        {
            throw LastError("SetInformationJobObject");
        }
        return job;
    }

    /// <summary>Starts the program inside the job: suspended, assigned, and only then resumed.</summary>
    private static IntPtr StartInJob(IntPtr job, string commandLine)
    {
        StartupInfo startup = new StartupInfo();
        startup.Cb = Marshal.SizeOf(typeof(StartupInfo));
        startup.Flags = StartfUseStdHandles;
        startup.StdInput = NativeMethods.GetStdHandle(StdInputHandle);
        startup.StdOutput = NativeMethods.GetStdHandle(StdOutputHandle);
        startup.StdError = NativeMethods.GetStdHandle(StdErrorHandle);
        ProcessInformation info;
        if (!NativeMethods.CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, CreateSuspended, IntPtr.Zero, null, ref startup, out info))
        {
            throw LastError("CreateProcess");
        }
        bool running = false;
        try
        {
            if (!NativeMethods.AssignProcessToJobObject(job, info.Process))
            {
                throw LastError("AssignProcessToJobObject");
            }
            if (NativeMethods.ResumeThread(info.Thread) == 0xFFFFFFFF)
            {
                throw LastError("ResumeThread");
            }
            running = true;
            return info.Process;
        }
        finally
        {
            NativeMethods.CloseHandle(info.Thread);
            if (!running)
            {
                NativeMethods.TerminateProcess(info.Process, ExitFailed);
                NativeMethods.CloseHandle(info.Process);
            }
        }
    }

    private static int Run(int parentId, string commandLine)
    {
        IntPtr parent = OpenParent(parentId);
        IntPtr job = IntPtr.Zero;
        IntPtr child = IntPtr.Zero;
        try
        {
            job = CreateJob();
            child = StartInJob(job, commandLine);
            uint ended = NativeMethods.WaitForMultipleObjects(2, new IntPtr[] { child, parent }, false, Infinite);
            if (ended == WaitObject0 + 1)
            {
                return ExitParentGone;
            }
            if (ended != WaitObject0)
            {
                throw LastError("WaitForMultipleObjects");
            }
            uint code;
            if (!NativeMethods.GetExitCodeProcess(child, out code))
            {
                throw LastError("GetExitCodeProcess");
            }
            return Drain(job, parent) ? unchecked((int)code) : ExitParentGone;
        }
        finally
        {
            if (child != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(child);
            }
            // The last handle: the kernel ends whatever is still in the job.
            if (job != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(job);
            }
            NativeMethods.CloseHandle(parent);
        }
    }

    /// <summary>
    /// Gives what the program started a moment to end by itself (a console closes after its program), then reports what
    /// is left. False when the parent went away meanwhile.
    /// </summary>
    private static bool Drain(IntPtr job, IntPtr parent)
    {
        Stopwatch waited = Stopwatch.StartNew();
        List<int> left = Members(job);
        while (left.Count > 0 && waited.ElapsedMilliseconds < DrainMs)
        {
            if (NativeMethods.WaitForSingleObject(parent, DrainPollMs) == WaitObject0)
            {
                return false;
            }
            left = Members(job);
        }
        foreach (int pid in left)
        {
            Report(job, pid);
        }
        return true;
    }

    private static List<int> Members(IntPtr job)
    {
        List<int> ids = new List<int>();
        int size = 8 + IntPtr.Size * MaxJobProcesses;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            int returned;
            // More processes than fit still fills the buffer.
            if (NativeMethods.QueryInformationJobObject(job, JobObjectBasicProcessIdList, buffer, size, out returned) ||
                Marshal.GetLastWin32Error() == ErrorMoreData)
            {
                int count = Marshal.ReadInt32(buffer, 4);
                for (int i = 0; i < count && i < MaxJobProcesses; i++)
                {
                    ids.Add((int)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64());
                }
            }
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
        return ids;
    }

    /// <summary>One `left` line, unless the process ended meanwhile (its id may already be another's).</summary>
    private static void Report(IntPtr job, int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
        if (process == IntPtr.Zero)
        {
            return;
        }
        try
        {
            bool member;
            if (!NativeMethods.IsProcessInJob(process, job, out member) || !member)
            {
                return;
            }
            StringBuilder name = new StringBuilder(1024);
            int size = name.Capacity;
            string image = NativeMethods.QueryFullProcessImageNameW(process, 0, name, ref size) ? Path.GetFileName(name.ToString()) : "unknown";
            Console.Error.WriteLine("@@lane-job left " + pid + " " + image);
        }
        finally
        {
            NativeMethods.CloseHandle(process);
        }
    }
}
