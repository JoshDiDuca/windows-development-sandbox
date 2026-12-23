// JobRun.exe: runs one command line inside the agents' job object (Local\AgentSandboxAgentsJob), so memgov's governor,
// gate and the job's memory limit cover it (the daemon's exec requests). Compiled in the sandbox with the .NET Framework
// csc.exe (C# 5) and run by path:
//   JobRun <command line>   runs it with this program's standard handles and returns its exit code
//   JobRun --utf8 <command line>
//                           the same with the console on code page 65001 first: what `chcp 65001` does for a line that
//                           is too long to go through cmd.exe
//   JobRun --in-job         prints "yes" or "no": is this process in the agents' job (the self-test asks)
//   JobRun --session <command line>
//                           the same, plus a job of its own for this one run (kill-on-close): when JobRun ends (the
//                           program exited, the terminal tab was closed, JobRun was killed) the kernel ends everything
//                           the program started, detached children included. Ctrl+C and Ctrl+Break only reach the
//                           program: JobRun ignores them itself. PTYHOST_END_PROCESSES=0 turns the job off.
//   JobRun --outside <log file> <command line>
//                           starts the command line outside every job (WMI), output appended to the log file, and
//                           prints its process id: for servers every session shares (databases)
// The job of the agents is never given limits here: memgov (and ptyhost, when it creates the job) set them.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Text;

static class JobRun
{
    private const string AgentJobName = "Local\\AgentSandboxAgentsJob";
    private const uint JobObjectAssignProcess = 0x1;
    private const uint JobObjectQuery = 0x4;
    private const uint CreateSuspended = 0x00000004;
    private const string SessionJobPrefix = "Local\\AgentSandboxSession-";
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JobObjectLimitKillOnJobClose = 0x00002000;
    private const int ErrorAlreadyExists = 183;
    private const int BasicProcessIdList = 3;
    private const int MaxJobProcesses = 4096;
    private const uint ProcessTerminate = 0x0001;
    private const uint GwOwner = 4;
    private const uint SnapProcess = 0x00000002;
    private const uint CtrlCEvent = 0;
    private const uint CtrlBreakEvent = 1;
    private const uint CtrlCloseEvent = 2;
    private const uint CtrlLogoffEvent = 5;
    private const uint CtrlShutdownEvent = 6;
    private const uint MoveReplaceExisting = 0x1;
    private const uint MoveWriteThrough = 0x8;
    private const uint ProcessQueryLimited = 0x1000;
    private const int StartfUseStdHandles = 0x00000100;
    private const int StdInputHandle = -10;
    private const int StdOutputHandle = -11;
    private const int StdErrorHandle = -12;
    private const uint Infinite = 0xFFFFFFFF;
    private const int ExitUsage = 127;
    private const int ExitFailed = 1;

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

    // PROCESSENTRY32W.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        public uint Size;
        public uint Usage;
        public uint ProcessId;
        public IntPtr DefaultHeapId;
        public uint ModuleId;
        public uint Threads;
        public uint ParentProcessId;
        public int PriorityBase;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string ExeFile;
    }

    private delegate bool ConsoleHandler(uint ctrlType);

    private delegate bool EnumWindowsProc(IntPtr window, IntPtr param);

    /// <summary>The run's job, for the console handler (closing the tab ends the process before any finally block).</summary>
    private static SessionJob currentJob;

    /// <summary>Kept in a field: the console calls it for as long as the process runs.</summary>
    private static ConsoleHandler ctrlHandler;

    /// <summary>Ctrl+C or Ctrl+Break came: an install or update it stopped is not followed by anything.</summary>
    private static volatile bool cancelled;

    /// <summary>STATUS_CONTROL_C_EXIT: what a cancelled run returns.</summary>
    private const int ExitCancelled = unchecked((int)0xC000013A);

    private static class NativeMethods
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetConsoleCtrlHandler(ConsoleHandler handler, bool add);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetConsoleCP(uint codePage);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetConsoleOutputCP(uint codePage);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JobExtendedLimit info, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, out int returned);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern uint GetShortPathNameW(string path, StringBuilder buffer, uint size);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr process, uint exitCode);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref int size);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr param);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr window);

        [DllImport("user32.dll")]
        public static extern IntPtr GetWindow(IntPtr window, uint command);

        [DllImport("user32.dll")]
        public static extern int GetWindowTextLengthW(IntPtr window);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool MoveFileExW(string existing, string replacement, uint flags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr OpenJobObjectW(uint desiredAccess, bool inheritHandle, string name);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, string currentDirectory, ref StartupInfo startupInfo, out ProcessInformation processInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr thread);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GetStdHandle(int which);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll")]
        public static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern int GetProcessId(IntPtr process);
    }

    /// <summary>The agents' job; the self-test uses a job of its own (a name in the same family), as ptyhost does.</summary>
    private static string JobName()
    {
        string name = Environment.GetEnvironmentVariable("PTYHOST_JOB_NAME");
        if (string.IsNullOrEmpty(name) || !name.StartsWith(AgentJobName + "Test", StringComparison.Ordinal))
        {
            name = AgentJobName;
        }
        return name;
    }

    /// <summary>The command line after this program's own token (quoted or not), without the space after it.</summary>
    private static string ChildCommandLine()
    {
        string line = Environment.CommandLine;
        int at = 0;
        if (line.Length > 0 && line[0] == '"')
        {
            int close = line.IndexOf('"', 1);
            at = close < 0 ? line.Length : close + 1;
        }
        else
        {
            // An unquoted path may hold spaces (the daemon passes it as it is): take it whole when it matches ours.
            string self = Process.GetCurrentProcess().MainModule.FileName;
            if (line.StartsWith(self, StringComparison.OrdinalIgnoreCase))
            {
                at = self.Length;
            }
            else
            {
                // cmd passes the first token as typed (`claude -p "x"`): take it when it names this program (its file
                // name with or without .exe, or its 8.3 path). Anything else is never guessed: no command, so the usage.
                int space = 0;
                while (space < line.Length && line[space] != ' ' && line[space] != '\t')
                {
                    space++;
                }
                at = IsOwnName(line.Substring(0, space), self) ? space : line.Length;
            }
        }
        while (at < line.Length && (line[at] == ' ' || line[at] == '\t'))
        {
            at++;
        }
        // cmd.exe leaves a space before a redirection (`jobrun --in-job >> log`).
        return line.Substring(at).TrimEnd();
    }

    private static bool IsOwnName(string token, string self)
    {
        token = token.Trim('"');
        if (token.Length == 0)
        {
            return false;
        }
        if (string.Equals(token, self, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        if (token.IndexOf('\\') >= 0 || token.IndexOf('/') >= 0)
        {
            // A relative path (`.\\claude`, `..\\bin\\claude`) is the program when it resolves, against the current folder, to us.
            try
            {
                token = Path.GetFullPath(token);
            }
            catch (ArgumentException)
            {
                // not a path: compared as typed
            }
            catch (NotSupportedException)
            {
                // not a path: compared as typed
            }
            catch (PathTooLongException)
            {
                // not a path: compared as typed
            }
        }
        string name = token;
        int slash = Math.Max(token.LastIndexOf('\\'), token.LastIndexOf('/'));
        if (slash >= 0)
        {
            name = token.Substring(slash + 1);
        }
        string own = Path.GetFileName(self);
        if (string.Equals(name, own, StringComparison.OrdinalIgnoreCase) ||
            string.Equals(name, Path.GetFileNameWithoutExtension(self), StringComparison.OrdinalIgnoreCase))
        {
            // A bare name, or a path whose folder is ours; a path into another folder is not this program.
            return slash < 0 || string.Equals(token, self, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(Path.GetDirectoryName(token), Path.GetDirectoryName(self), StringComparison.OrdinalIgnoreCase) ||
                IsShortPathOf(token, self);
        }
        return IsShortPathOf(token, self);
    }

    private static bool IsShortPathOf(string token, string self)
    {
        StringBuilder buffer = new StringBuilder(520);
        uint length = NativeMethods.GetShortPathNameW(self, buffer, (uint)buffer.Capacity);
        return length > 0 && length < buffer.Capacity &&
            string.Equals(token, buffer.ToString(), StringComparison.OrdinalIgnoreCase);
    }

    private static int InJob()
    {
        bool inJob = false;
        IntPtr job = NativeMethods.OpenJobObjectW(JobObjectQuery, false, JobName());
        if (job != IntPtr.Zero)
        {
            try
            {
                if (!NativeMethods.IsProcessInJob(NativeMethods.GetCurrentProcess(), job, out inJob))
                {
                    inJob = false;
                }
            }
            finally
            {
                NativeMethods.CloseHandle(job);
            }
        }
        Console.WriteLine(inJob ? "yes" : "no");
        return 0;
    }

    /// <summary>The agents' job, created when no agent has started yet; zero (and the error) when neither works.</summary>
    private static IntPtr OpenJob(out int error)
    {
        string name = JobName();
        IntPtr job = NativeMethods.OpenJobObjectW(JobObjectAssignProcess | JobObjectQuery, false, name);
        if (job == IntPtr.Zero)
        {
            // Nothing has made it yet. It gets no limits here: memgov re-applies the job's limit every 5 seconds.
            job = NativeMethods.CreateJobObjectW(IntPtr.Zero, name);
        }
        error = job == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
        return job;
    }

    /// <summary>The marker folder (PTYHOST_JOBS_DIR, or the daemon's jobs folder).</summary>
    private static string JobsDir()
    {
        string dir = Environment.GetEnvironmentVariable("PTYHOST_JOBS_DIR");
        if (string.IsNullOrEmpty(dir))
        {
            dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "AgentSandboxDaemon", "jobs");
        }
        return dir;
    }

    /// <summary>When the process started (FILETIME), 0 when it cannot be read.</summary>
    private static long StartTime(IntPtr process)
    {
        long creation;
        long exit;
        long kernel;
        long user;
        return NativeMethods.GetProcessTimes(process, out creation, out exit, out kernel, out user) ? creation : 0;
    }

    /// <summary>
    /// One run's job: the program is in it, and the kernel ends everything in it when the last handle closes (this
    /// program ending in any way). Null when it cannot be made: the program then runs as it would with plain JobRun.
    /// </summary>
    private sealed class SessionJob
    {
        private IntPtr handle;
        private readonly string markerFile;
        private readonly string name;

        private SessionJob(IntPtr handle, string name, string markerFile)
        {
            this.handle = handle;
            this.name = name;
            this.markerFile = markerFile;
        }

        public static SessionJob Create(string id)
        {
            string test = Environment.GetEnvironmentVariable("PTYHOST_JOB_NAME");
            string name = !string.IsNullOrEmpty(test) && test.StartsWith(AgentJobName + "Test", StringComparison.Ordinal)
                ? test + "-Session-" + id
                : SessionJobPrefix + id;
            IntPtr job = NativeMethods.CreateJobObjectW(IntPtr.Zero, name);
            int created = Marshal.GetLastWin32Error();
            if (job != IntPtr.Zero && created == ErrorAlreadyExists)
            {
                // The name is taken (a job of another run): never use that one; one retry with a random name.
                NativeMethods.CloseHandle(job);
                name = name + "-" + Guid.NewGuid().ToString("N").Substring(0, 8);
                job = NativeMethods.CreateJobObjectW(IntPtr.Zero, name);
                created = Marshal.GetLastWin32Error();
                if (job != IntPtr.Zero && created == ErrorAlreadyExists)
                {
                    NativeMethods.CloseHandle(job);
                    job = IntPtr.Zero;
                }
            }
            if (job == IntPtr.Zero)
            {
                Fail("CreateJobObject", created);
                return null;
            }
            JobExtendedLimit info = new JobExtendedLimit();
            info.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnJobClose;
            if (!NativeMethods.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(JobExtendedLimit))))
            {
                Fail("SetInformationJobObject", Marshal.GetLastWin32Error());
                NativeMethods.CloseHandle(job);
                return null;
            }
            return new SessionJob(job, name, Path.Combine(JobsDir(), id + ".json"));
        }

        private static void Fail(string step, int error)
        {
            Console.Error.WriteLine("jobrun: session job: " + step + " failed (" + error + "); what the program starts is not ended with it");
        }

        public bool Assign(IntPtr process)
        {
            if (NativeMethods.AssignProcessToJobObject(handle, process))
            {
                return true;
            }
            Fail("AssignProcessToJobObject", Marshal.GetLastWin32Error());
            return false;
        }

        /// <summary>Lists the job for whoever looks after the session's processes (written aside, then moved over).</summary>
        public void WriteMarker(string id, IntPtr child)
        {
            try
            {
                IntPtr self = NativeMethods.GetCurrentProcess();
                string json = "{\"job\":\"" + name.Replace("\\", "\\\\") + "\",\"kind\":\"agent\",\"session\":\"" + id + "\",\"owner\":{\"pid\":" +
                    Process.GetCurrentProcess().Id + ",\"start\":\"" + StartTime(self) + "\"},\"root\":{\"pid\":" +
                    NativeMethods.GetProcessId(child) + ",\"start\":\"" + StartTime(child) + "\"}}";
                Directory.CreateDirectory(Path.GetDirectoryName(markerFile));
                string temp = markerFile + ".tmp";
                File.WriteAllText(temp, json);
                NativeMethods.MoveFileExW(temp, markerFile, MoveReplaceExisting | MoveWriteThrough);
            }
            catch (IOException)
            {
                // A job nobody lists still ends its processes when it closes.
            }
            catch (UnauthorizedAccessException)
            {
                // Same.
            }
        }

        private void DeleteMarker()
        {
            try
            {
                File.Delete(markerFile);
            }
            catch (IOException)
            {
                // A stale marker is removed by whoever scans the folder (its job no longer exists).
            }
            catch (UnauthorizedAccessException)
            {
                // Same.
            }
        }

        private List<int> Members()
        {
            List<int> ids = new List<int>();
            int size = 8 + IntPtr.Size * MaxJobProcesses;
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                int returned;
                if (NativeMethods.QueryInformationJobObject(handle, BasicProcessIdList, buffer, size, out returned))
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

        /// <summary>The ones of `ids` that own a visible top-level window (an editor the owner uses).</summary>
        private static List<int> WindowOwners(List<int> ids)
        {
            List<int> owners = new List<int>();
            if (ids.Count == 0)
            {
                return owners;
            }
            NativeMethods.EnumWindows(delegate(IntPtr window, IntPtr param)
            {
                int pid;
                NativeMethods.GetWindowThreadProcessId(window, out pid);
                if (ids.Contains(pid) && !owners.Contains(pid) && NativeMethods.IsWindowVisible(window) &&
                    NativeMethods.GetWindow(window, GwOwner) == IntPtr.Zero && NativeMethods.GetWindowTextLengthW(window) > 0)
                {
                    owners.Add(pid);
                }
                return true;
            }, IntPtr.Zero);
            return owners;
        }

        private static string ImageName(int pid)
        {
            IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
            if (process == IntPtr.Zero)
            {
                return "process " + pid;
            }
            try
            {
                StringBuilder name = new StringBuilder(520);
                int size = name.Capacity;
                return NativeMethods.QueryFullProcessImageNameW(process, 0, name, ref size) ? Path.GetFileName(name.ToString()) : "process " + pid;
            }
            finally
            {
                NativeMethods.CloseHandle(process);
            }
        }

        /// <summary>
        /// The processes of `owners` and everything they started that still runs, however deep (one process snapshot). A
        /// child counts only when it started after its parent, so a reused process id is never taken for one.
        /// </summary>
        private static HashSet<int> WithDescendants(List<int> owners)
        {
            HashSet<int> all = new HashSet<int>(owners);
            Dictionary<int, long> started = new Dictionary<int, long>();
            Dictionary<int, int> parentOf = new Dictionary<int, int>();
            IntPtr snapshot = NativeMethods.CreateToolhelp32Snapshot(SnapProcess, 0);
            if (snapshot == new IntPtr(-1) || snapshot == IntPtr.Zero)
            {
                return all;
            }
            try
            {
                ProcessEntry entry = new ProcessEntry();
                entry.Size = (uint)Marshal.SizeOf(typeof(ProcessEntry));
                bool more = NativeMethods.Process32FirstW(snapshot, ref entry);
                while (more)
                {
                    parentOf[(int)entry.ProcessId] = (int)entry.ParentProcessId;
                    more = NativeMethods.Process32NextW(snapshot, ref entry);
                }
            }
            finally
            {
                NativeMethods.CloseHandle(snapshot);
            }
            bool grew = true;
            while (grew)
            {
                grew = false;
                foreach (KeyValuePair<int, int> p in parentOf)
                {
                    if (all.Contains(p.Key) || !all.Contains(p.Value))
                    {
                        continue;
                    }
                    long childStart = StartOf(started, p.Key);
                    if (childStart != 0 && childStart >= StartOf(started, p.Value))
                    {
                        all.Add(p.Key);
                        grew = true;
                    }
                }
            }
            return all;
        }

        private static long StartOf(Dictionary<int, long> cache, int pid)
        {
            long value;
            if (!cache.TryGetValue(pid, out value))
            {
                value = 0;
                IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
                if (process != IntPtr.Zero)
                {
                    value = JobRun.StartTime(process);
                    NativeMethods.CloseHandle(process);
                }
                cache[pid] = value;
            }
            return value;
        }

        /// <summary>
        /// A program with a visible window (an editor the agent opened for the owner) is spared with its whole process
        /// tree (VS Code's renderer, extension host and language servers hold the unsaved work): kill-on-close is
        /// removed and everything else in the job ends now. True when something was spared. Nothing ever waits.
        /// </summary>
        public bool SpareWindows()
        {
            lock (this)
            {
                if (handle == IntPtr.Zero)
                {
                    return false;
                }
                List<int> members = Members();
                List<int> windowed = WindowOwners(members);
                DeleteMarker();
                if (windowed.Count == 0)
                {
                    return false;
                }
                JobExtendedLimit info = new JobExtendedLimit();
                NativeMethods.SetInformationJobObject(handle, JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(JobExtendedLimit)));
                HashSet<int> spared = WithDescendants(windowed);
                foreach (int pid in members)
                {
                    if (!spared.Contains(pid))
                    {
                        IntPtr process = NativeMethods.OpenProcess(ProcessTerminate, false, pid);
                        if (process != IntPtr.Zero)
                        {
                            NativeMethods.TerminateProcess(process, 1);
                            NativeMethods.CloseHandle(process);
                        }
                    }
                }
                Console.Error.WriteLine("jobrun: " + ImageName(windowed[0]) + " (pid " + windowed[0] + ") has a window open; it and what it started keep running, the rest ended");
                return true;
            }
        }

        /// <summary>Ends the job at once: windows and their process trees are spared, everything else ends (see SpareWindows).</summary>
        public void Close()
        {
            if (handle == IntPtr.Zero)
            {
                return;
            }
            foreach (int pid in Members())
            {
                string image = ImageName(pid);
                if (SharedServers.Contains(image))
                {
                    Console.Error.WriteLine("jobrun: ended " + image + " (pid " + pid + ") with the session; shared servers are started outside it (sbx-db, or at boot)");
                }
            }
            SpareWindows();
            DeleteMarker();
            NativeMethods.CloseHandle(handle);
            handle = IntPtr.Zero;
        }
    }

    /// <summary>Servers meant to be shared by every session: one started inside a session ends with it, and jobrun says so.</summary>
    private static readonly System.Collections.Generic.HashSet<string> SharedServers = new System.Collections.Generic.HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "postgres.exe", "pg_ctl.exe", "mysqld.exe", "mariadbd.exe", "redis-server.exe", "mongod.exe", "sccache.exe",
        "sbx-netproxy.exe",
    };

    /// <summary>Ctrl+C and Ctrl+Break reach the program (it shares the console), never this wrapper; closing the tab does.</summary>
    private static bool OnConsoleEvent(uint ctrlType)
    {
        if (ctrlType == CtrlCloseEvent || ctrlType == CtrlLogoffEvent || ctrlType == CtrlShutdownEvent)
        {
            // The process ends right after this returns and no finally block runs: delete the marker now, and keep a
            // program with a visible window (unsaved editor) out of the kill.
            SessionJob job = currentJob;
            if (job != null)
            {
                job.SpareWindows();
            }
            return false;
        }
        if (ctrlType != CtrlCEvent && ctrlType != CtrlBreakEvent)
        {
            return false;
        }
        cancelled = true;
        return true;
    }

    private static int Run(string commandLine, bool session)
    {
        int jobError;
        IntPtr job = OpenJob(out jobError);
        IntPtr process = IntPtr.Zero;
        IntPtr thread = IntPtr.Zero;
        SessionJob own = null;
        string id = null;
        try
        {
            if (session)
            {
                // Handlers are not inherited: the program's own Ctrl+C handling stays as it was.
                ctrlHandler = OnConsoleEvent;
                NativeMethods.SetConsoleCtrlHandler(ctrlHandler, true);
                id = "t" + Process.GetCurrentProcess().Id + "-" + StartTime(NativeMethods.GetCurrentProcess());
                // Build servers are reused inside this run and never across runs (this run's job ends them): MSBuild
                // nodes get a handshake salt, Gradle a daemon registry folder of its own. The caches stay shared.
                Environment.SetEnvironmentVariable("MSBUILDNODEHANDSHAKESALT", id);
                string daemons = Environment.GetEnvironmentVariable("SBX_GRADLE_DAEMONS");
                if (!string.IsNullOrEmpty(daemons))
                {
                    string opts = Environment.GetEnvironmentVariable("GRADLE_OPTS");
                    Environment.SetEnvironmentVariable("GRADLE_OPTS", (string.IsNullOrEmpty(opts) ? "" : opts + " ") +
                        "-Dorg.gradle.daemon.registry.base=" + Path.Combine(daemons, id));
                }
            }
            StartupInfo startup = new StartupInfo();
            startup.Cb = Marshal.SizeOf(typeof(StartupInfo));
            startup.Flags = StartfUseStdHandles;
            startup.StdInput = NativeMethods.GetStdHandle(StdInputHandle);
            startup.StdOutput = NativeMethods.GetStdHandle(StdOutputHandle);
            startup.StdError = NativeMethods.GetStdHandle(StdErrorHandle);
            ProcessInformation info;
            if (!NativeMethods.CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, CreateSuspended, IntPtr.Zero, null, ref startup, out info))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            process = info.Process;
            thread = info.Thread;
            if (job == IntPtr.Zero)
            {
                Console.Error.WriteLine("jobrun: not in the agents' job (error " + jobError + ")");
            }
            else if (!NativeMethods.AssignProcessToJobObject(job, process))
            {
                Console.Error.WriteLine("jobrun: not in the agents' job (error " + Marshal.GetLastWin32Error() + ")");
            }
            if (session)
            {
                // After the agents' job: a process cannot join a parent job once it is in a child.
                own = SessionJob.Create(id);
                if (own != null && !own.Assign(process))
                {
                    own.Close();
                    own = null;
                }
                currentJob = own;
            }
            if (NativeMethods.ResumeThread(thread) == 0xFFFFFFFF)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            if (own != null)
            {
                own.WriteMarker(id, process);
            }
            NativeMethods.WaitForSingleObject(process, Infinite);
            uint code;
            if (!NativeMethods.GetExitCodeProcess(process, out code))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            return unchecked((int)code);
        }
        finally
        {
            if (own != null)
            {
                own.Close();
            }
            if (thread != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(thread);
            }
            if (process != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(process);
            }
            if (job != IntPtr.Zero)
            {
                NativeMethods.CloseHandle(job);
            }
        }
    }

    /// <summary>The first token of `text` (quoted or not) and the rest after it.</summary>
    private static string TakeToken(string text, out string rest)
    {
        text = text.TrimStart(' ', '\t');
        string token;
        if (text.Length > 0 && text[0] == '"')
        {
            int close = text.IndexOf('"', 1);
            token = close < 0 ? text.Substring(1) : text.Substring(1, close - 1);
            rest = close < 0 ? "" : text.Substring(close + 1);
        }
        else
        {
            int space = text.IndexOf(' ');
            token = space < 0 ? text : text.Substring(0, space);
            rest = space < 0 ? "" : text.Substring(space);
        }
        rest = rest.TrimStart(' ', '\t');
        return token;
    }

    /// <summary>Starts the command line through WMI, so it belongs to no job (not this one, not the agents').</summary>
    private static int RunOutside(string logFile, string commandLine)
    {
        try
        {
            string comspec = Environment.GetEnvironmentVariable("ComSpec");
            if (string.IsNullOrEmpty(comspec))
            {
                comspec = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            }
            // WMI gives the child the environment of its own service host: pass this program's.
            System.Collections.IDictionary vars = Environment.GetEnvironmentVariables();
            string[] pairs = new string[vars.Count];
            int n = 0;
            foreach (System.Collections.DictionaryEntry e in vars)
            {
                pairs[n++] = e.Key + "=" + e.Value;
            }
            using (ManagementClass startupClass = new ManagementClass("Win32_ProcessStartup"))
            using (ManagementBaseObject startup = startupClass.CreateInstance())
            using (ManagementClass processClass = new ManagementClass("Win32_Process"))
            using (ManagementBaseObject parameters = processClass.GetMethodParameters("Create"))
            {
                startup["ShowWindow"] = (ushort)0;
                startup["EnvironmentVariables"] = pairs;
                parameters["CommandLine"] = "\"" + comspec + "\" /d /s /c \"" + commandLine + " >> \"" + logFile + "\" 2>&1\"";
                parameters["CurrentDirectory"] = Environment.CurrentDirectory;
                parameters["ProcessStartupInformation"] = startup;
                using (ManagementBaseObject result = processClass.InvokeMethod("Create", parameters, null))
                {
                    uint status = Convert.ToUInt32(result["ReturnValue"]);
                    if (status != 0)
                    {
                        Console.Error.WriteLine("jobrun: could not start it outside the session (WMI returned " + status + ")");
                        return ExitFailed;
                    }
                    Console.WriteLine(Convert.ToUInt32(result["ProcessId"]));
                    return 0;
                }
            }
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("jobrun: could not start it outside the session (" + e.Message + ")");
            return ExitFailed;
        }
    }

    /// <summary>
    /// `claude.exe`, `codex.exe` ...: a copy of this program with a `.shim` file beside it, one line each: the target
    /// program, the word that updates the agent, flags, node, the installer script, the agent's name, "0" for no session
    /// job, and an optional NAME=value. A real program instead of a batch file: cmd turns Ctrl+C in a running batch file
    /// into "Terminate batch job (Y/N)?", and reads the arguments again (`a&b`, `^`, `%x%`). Nothing here goes through
    /// cmd: the install on first use and the update word start node, and an npm target (.cmd) starts what it names.
    /// A waiting update never delays a start: the installed program runs, the next session start swaps it.
    /// </summary>
    private static int RunShim(string sidecar)
    {
        string[] lines = File.ReadAllLines(sidecar);
        if (lines.Length < 6 || lines[0].Length == 0 || lines[3].Length == 0 || lines[4].Length == 0)
        {
            Console.Error.WriteLine("jobrun: unreadable shim file " + sidecar);
            return ExitUsage;
        }
        string target = lines[0];
        string updateWord = lines[1];
        string flags = lines[2];
        string installer = "\"" + lines[3] + "\" \"" + lines[4] + "\" ";
        string name = lines[5];
        bool session = !(lines.Length > 6 && lines[6] == "0") && Environment.GetEnvironmentVariable("PTYHOST_END_PROCESSES") != "0";
        string args = ChildCommandLine();
        string rest;
        string first = TakeToken(args, out rest);
        // Ctrl+C and Ctrl+Break reach the child (it shares the console), never this program: it waits for the child and
        // ends with it, so the shell's prompt never comes back while the agent still runs. Handlers are not inherited;
        // what the child does with the key is its own.
        ctrlHandler = OnConsoleEvent;
        NativeMethods.SetConsoleCtrlHandler(ctrlHandler, true);
        try
        {
            if (updateWord.Length > 0 && string.Equals(first, updateWord, StringComparison.OrdinalIgnoreCase))
            {
                int updated = Run(installer + "update " + name, false);
                return cancelled ? ExitCancelled : updated;
            }
            if (!File.Exists(target) && File.Exists(target + ".new"))
            {
                try
                {
                    File.Move(target + ".new", target);
                }
                catch (IOException)
                {
                    // another start moved it first, or it cannot move: the check below decides
                }
            }
            if (!File.Exists(target))
            {
                Console.WriteLine(name + " is not installed in this sandbox yet. Installing it now (one time)...");
                int code = Run(installer + "install " + name, false);
                if (cancelled || code == ExitCancelled)
                {
                    return ExitCancelled;
                }
                if (code != 0 || !File.Exists(target))
                {
                    return ExitFailed;
                }
            }
            if (lines.Length > 7 && lines[7].IndexOf('=') > 0)
            {
                int equals = lines[7].IndexOf('=');
                Environment.SetEnvironmentVariable(lines[7].Substring(0, equals), Environment.ExpandEnvironmentVariables(lines[7].Substring(equals + 1)));
            }
            string all = flags.Length == 0 ? args : args.Length == 0 ? flags : flags + " " + args;
            string command = AgentCommandLine(target, all);
            if (command == null)
            {
                Console.Error.WriteLine("jobrun: cannot find the script behind " + target + ", and cmd.exe would change these arguments, so it was not run.");
                return ExitFailed;
            }
            // The last look before the agent starts: a press that came during the steps above.
            return cancelled ? ExitCancelled : Run(command, session);
        }
        catch (Win32Exception e)
        {
            Console.Error.WriteLine("jobrun: could not run the command: " + e.Message);
            return ExitFailed;
        }
    }

    /// <summary>The command line that starts the agent with these arguments; null when only cmd could, and would change them.</summary>
    private static string AgentCommandLine(string target, string args)
    {
        string tail = args.Length > 0 ? " " + args : "";
        if (!target.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase) && !target.EndsWith(".bat", StringComparison.OrdinalIgnoreCase))
        {
            return "\"" + target + "\"" + tail;
        }
        NodeLauncher.Target launcher = NodeLauncher.Resolve(target);
        if (launcher != null)
        {
            string all = launcher.Arguments(args);
            return "\"" + launcher.Program + "\"" + (all.Length > 0 ? " " + all : "");
        }
        if (!NodeLauncher.SafeForCmd(args))
        {
            return null;
        }
        string comspec = Environment.GetEnvironmentVariable("ComSpec");
        if (string.IsNullOrEmpty(comspec))
        {
            comspec = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        }
        return "\"" + comspec + "\" /d /s /c \"\"" + target + "\"" + tail + "\"";
    }

    static int Main(string[] args)
    {
        string self = Process.GetCurrentProcess().MainModule.FileName;
        if (!string.Equals(Path.GetFileNameWithoutExtension(self), "jobrun", StringComparison.OrdinalIgnoreCase))
        {
            string sidecar = Path.ChangeExtension(self, ".shim");
            if (File.Exists(sidecar))
            {
                return RunShim(sidecar);
            }
        }
        string commandLine = ChildCommandLine();
        if (commandLine.Length == 0)
        {
            Console.Error.WriteLine("usage: jobrun [--session] <command line> | jobrun --outside <log file> <command line> | jobrun --in-job");
            return ExitUsage;
        }
        if (commandLine == "--in-job")
        {
            return InJob();
        }
        if (commandLine.StartsWith("--utf8 ", StringComparison.Ordinal))
        {
            commandLine = commandLine.Substring("--utf8 ".Length).TrimStart(' ', '\t');
            NativeMethods.SetConsoleCP(65001);
            NativeMethods.SetConsoleOutputCP(65001);
        }
        bool session = false;
        if (commandLine.StartsWith("--outside ", StringComparison.Ordinal))
        {
            string rest;
            string logFile = TakeToken(commandLine.Substring("--outside ".Length), out rest);
            if (logFile.Length == 0 || rest.Length == 0)
            {
                Console.Error.WriteLine("usage: jobrun --outside <log file> <command line>");
                return ExitUsage;
            }
            return RunOutside(logFile, rest);
        }
        if (commandLine.StartsWith("--session ", StringComparison.Ordinal))
        {
            commandLine = commandLine.Substring("--session ".Length).TrimStart(' ', '\t');
            session = Environment.GetEnvironmentVariable("PTYHOST_END_PROCESSES") != "0";
            if (commandLine.Length == 0)
            {
                Console.Error.WriteLine("usage: jobrun --session <command line>");
                return ExitUsage;
            }
        }
        try
        {
            return Run(commandLine, session);
        }
        catch (Win32Exception e)
        {
            Console.Error.WriteLine("jobrun: could not run the command: " + e.Message);
            return ExitFailed;
        }
    }
}
