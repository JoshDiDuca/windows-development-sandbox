// Hygiene.exe, part 2: the Win32 calls (jobs, processes, sockets, windows, files). C# 5. Every failure is returned as
// "unknown" (false, null, -1): a process that cannot be read is never a candidate for anything.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

/// <summary>What one process looked like when it was read: when it started and what it has used since.</summary>
sealed class Usage
{
    public long Start;
    public long Cpu;
    public ulong Io;
}

/// <summary>A process in the snapshot of all processes.</summary>
sealed class Entry
{
    public int Pid;
    public int Parent;
    public string Name;
}

static class Os
{
    public const uint ProcessTerminate = 0x0001;
    public const uint ProcessQueryLimited = 0x1000;
    public const uint JobObjectQuery = 0x0004;
    public const uint MoveReplaceExisting = 0x1;
    public const uint MoveWriteThrough = 0x8;
    public const uint FileAttributeDirectory = 0x10;
    public const uint FileAttributeReparsePoint = 0x400;
    public const uint FileAttributeReadonly = 0x1;
    public const uint FileAttributeNormal = 0x80;
    public const int ErrorFileNotFound = 2;
    public const int ErrorPathNotFound = 3;

    private const int JobObjectBasicAccountingInformation = 1;
    private const int JobObjectBasicProcessIdList = 3;
    private const uint Th32csSnapProcess = 0x2;
    private const int ProcessCommandLineInformation = 60;
    private const int AfInet = 2;
    private const int AfInet6 = 23;
    private const int TcpTableOwnerPidListener = 3;
    private const int MaxListed = 8192;
    private const uint BelowNormalPriorityClass = 0x00004000;
    private const int ThreadModeBackgroundBegin = 0x00010000;
    private const int ThreadModeBackgroundEnd = 0x00020000;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry32
    {
        public int Size;
        public int Usage;
        public int ProcessId;
        public UIntPtr DefaultHeapId;
        public int ModuleId;
        public int Threads;
        public int ParentProcessId;
        public int PriClassBase;
        public int Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string ExeFile;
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

    private delegate bool EnumWindowsProc(IntPtr window, IntPtr parameter);

    private static class NativeMethods
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessIoCounters(IntPtr process, out IoCounters counters);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CheckRemoteDebuggerPresent(IntPtr process, out bool present);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr process, uint exitCode);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, out int returned);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr CreateToolhelp32Snapshot(uint flags, int pid);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry32 entry);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry32 entry);

        [DllImport("ntdll.dll")]
        public static extern int NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr info, int length, out int returned);

        [DllImport("iphlpapi.dll", SetLastError = true)]
        public static extern int GetExtendedTcpTable(IntPtr table, ref int size, bool order, int family, int tableClass, int reserved);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr parameter);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr window);

        [DllImport("user32.dll")]
        public static extern int GetWindowThreadProcessId(IntPtr window, out int pid);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool MoveFileExW(string existing, string replacement, uint flags);

        [DllImport("kernel32.dll")]
        public static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll")]
        public static extern IntPtr GetCurrentThread();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetPriorityClass(IntPtr process, uint priorityClass);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetThreadPriority(IntPtr thread, int priority);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool GetDiskFreeSpaceExW(string directory, out ulong available, out ulong total, out ulong free);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool DeleteFileW(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool RemoveDirectoryW(string path);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool SetFileAttributesW(string path, uint attributes);
    }

    /// <summary>The reaper must never compete with a build for the CPU.</summary>
    public static void BackgroundPriority()
    {
        NativeMethods.SetPriorityClass(NativeMethods.GetCurrentProcess(), BelowNormalPriorityClass);
    }

    /// <summary>Directory walks run in background mode (low I/O and memory priority); decisions never do.</summary>
    public static void ThreadBackground(bool on)
    {
        NativeMethods.SetThreadPriority(NativeMethods.GetCurrentThread(), on ? ThreadModeBackgroundBegin : ThreadModeBackgroundEnd);
    }

    /// <summary>Renames a folder in place; false when anything in it is open (or it cannot be renamed).</summary>
    public static bool Rename(string from, string to)
    {
        return NativeMethods.MoveFileExW(from, to, 0);
    }

    public static void Close(IntPtr handle)
    {
        if (handle != IntPtr.Zero && handle != (IntPtr)(-1))
        {
            NativeMethods.CloseHandle(handle);
        }
    }

    /// <summary>
    /// The process ids in the named job, or null when the job cannot be opened (error says why). The handle lives for
    /// this call only: a session's kill-on-close job must have its owner as the last handle.
    /// </summary>
    public static List<int> JobMembers(string name, out int error)
    {
        long total;
        return JobMembers(name, out error, out total);
    }

    /// <summary>The same, and how many processes the job has ever had (-1 when unknown): the difference between two scans is how many were started.</summary>
    public static List<int> JobMembers(string name, out int error, out long totalProcesses)
    {
        error = 0;
        totalProcesses = -1;
        IntPtr job = NativeMethods.OpenJobObjectW(JobObjectQuery, false, name);
        if (job == IntPtr.Zero)
        {
            error = Marshal.GetLastWin32Error();
            return null;
        }
        try
        {
            totalProcesses = TotalProcesses(job);
            int capacity = 256;
            while (capacity <= MaxListed)
            {
                int size = 8 + capacity * IntPtr.Size;
                IntPtr buffer = Marshal.AllocHGlobal(size);
                try
                {
                    int returned;
                    if (!NativeMethods.QueryInformationJobObject(job, JobObjectBasicProcessIdList, buffer, size, out returned))
                    {
                        int last = Marshal.GetLastWin32Error();
                        if (last == 234)
                        {
                            // ERROR_MORE_DATA: the list did not fit.
                            capacity *= 2;
                            continue;
                        }
                        error = last;
                        return null;
                    }
                    int assigned = Marshal.ReadInt32(buffer, 0);
                    int listed = Marshal.ReadInt32(buffer, 4);
                    if (assigned > listed)
                    {
                        capacity = Math.Max(capacity * 2, assigned + 16);
                        continue;
                    }
                    List<int> ids = new List<int>(listed);
                    for (int i = 0; i < listed; i++)
                    {
                        ids.Add((int)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64());
                    }
                    return ids;
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
            }
            error = 234;
            return null;
        }
        finally
        {
            Close(job);
        }
    }

    private static long TotalProcesses(IntPtr job)
    {
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION: four 8-byte times, then page faults, TotalProcesses (offset 36), active, terminated.
        IntPtr buffer = Marshal.AllocHGlobal(48);
        try
        {
            int returned;
            if (!NativeMethods.QueryInformationJobObject(job, JobObjectBasicAccountingInformation, buffer, 48, out returned))
            {
                return -1;
            }
            return (uint)Marshal.ReadInt32(buffer, 36);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    /// <summary>When the process started and what it has used; null when it cannot be read (or is gone).</summary>
    public static Usage Read(int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
        if (process == IntPtr.Zero)
        {
            return null;
        }
        try
        {
            long creation;
            long exit;
            long kernel;
            long user;
            IoCounters io;
            if (!NativeMethods.GetProcessTimes(process, out creation, out exit, out kernel, out user) ||
                !NativeMethods.GetProcessIoCounters(process, out io))
            {
                return null;
            }
            Usage usage = new Usage();
            usage.Start = creation;
            usage.Cpu = kernel + user;
            usage.Io = io.ReadTransferCount + io.WriteTransferCount + io.OtherTransferCount;
            return usage;
        }
        finally
        {
            Close(process);
        }
    }

    /// <summary>True when a debugger is attached to the process; false when not or when it cannot be asked.</summary>
    public static bool IsDebugged(int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
        if (process == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            bool present;
            return NativeMethods.CheckRemoteDebuggerPresent(process, out present) && present;
        }
        finally
        {
            Close(process);
        }
    }

    /// <summary>Only when the process started: the start time (0 when unknown).</summary>
    public static long StartOf(int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
        if (process == IntPtr.Zero)
        {
            return 0;
        }
        try
        {
            long creation;
            long exit;
            long kernel;
            long user;
            return NativeMethods.GetProcessTimes(process, out creation, out exit, out kernel, out user) ? creation : 0;
        }
        finally
        {
            Close(process);
        }
    }

    /// <summary>Every process (one snapshot): id -> parent and image name. Null when the snapshot fails.</summary>
    public static Dictionary<int, Entry> Snapshot()
    {
        IntPtr snapshot = NativeMethods.CreateToolhelp32Snapshot(Th32csSnapProcess, 0);
        if (snapshot == (IntPtr)(-1) || snapshot == IntPtr.Zero)
        {
            return null;
        }
        try
        {
            Dictionary<int, Entry> all = new Dictionary<int, Entry>();
            ProcessEntry32 entry = new ProcessEntry32();
            entry.Size = Marshal.SizeOf(typeof(ProcessEntry32));
            bool more = NativeMethods.Process32FirstW(snapshot, ref entry);
            while (more)
            {
                Entry item = new Entry();
                item.Pid = entry.ProcessId;
                item.Parent = entry.ParentProcessId;
                item.Name = entry.ExeFile;
                all[item.Pid] = item;
                more = NativeMethods.Process32NextW(snapshot, ref entry);
            }
            return all;
        }
        finally
        {
            Close(snapshot);
        }
    }

    /// <summary>The command line (200 characters, control characters removed), or "" when it cannot be read.</summary>
    public static string CommandLine(int pid)
    {
        IntPtr process = NativeMethods.OpenProcess(ProcessQueryLimited, false, pid);
        if (process == IntPtr.Zero)
        {
            return "";
        }
        try
        {
            int size = 1024;
            for (int attempt = 0; attempt < 3; attempt++)
            {
                IntPtr buffer = Marshal.AllocHGlobal(size);
                try
                {
                    int needed;
                    int status = NativeMethods.NtQueryInformationProcess(process, ProcessCommandLineInformation, buffer, size, out needed);
                    if (status == 0)
                    {
                        int length = Marshal.ReadInt16(buffer, 0);
                        IntPtr text = Marshal.ReadIntPtr(buffer, IntPtr.Size);
                        if (length <= 0 || text == IntPtr.Zero)
                        {
                            return "";
                        }
                        return Clean(Marshal.PtrToStringUni(text, length / 2));
                    }
                    // STATUS_INFO_LENGTH_MISMATCH / STATUS_BUFFER_OVERFLOW / STATUS_BUFFER_TOO_SMALL: try the size it asked for.
                    if (status == unchecked((int)0xC0000004) || status == unchecked((int)0x80000005) || status == unchecked((int)0xC0000023))
                    {
                        size = Math.Min(Math.Max(needed, size * 2), 65536);
                        continue;
                    }
                    return "";
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
            }
            return "";
        }
        finally
        {
            Close(process);
        }
    }

    public static string Clean(string text)
    {
        StringBuilder result = new StringBuilder();
        foreach (char c in text)
        {
            result.Append(c < ' ' || c == 0x7f ? ' ' : c);
            if (result.Length >= 200)
            {
                break;
            }
        }
        return result.ToString().Trim();
    }

    /// <summary>The processes with a TCP socket in LISTEN (IPv4 and IPv6), or null when the table cannot be read.</summary>
    public static HashSet<int> Listeners()
    {
        HashSet<int> pids = new HashSet<int>();
        // IPv4 rows are 6 ints (the pid is the last); IPv6 rows are 56 bytes (the pid is at 52).
        if (!ReadTcpTable(AfInet, 24, 20, pids) || !ReadTcpTable(AfInet6, 56, 52, pids))
        {
            return null;
        }
        return pids;
    }

    private static bool ReadTcpTable(int family, int rowSize, int pidAt, HashSet<int> pids)
    {
        int size = 16384;
        for (int attempt = 0; attempt < 5; attempt++)
        {
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                int result = NativeMethods.GetExtendedTcpTable(buffer, ref size, false, family, TcpTableOwnerPidListener, 0);
                if (result == 0)
                {
                    int rows = Marshal.ReadInt32(buffer, 0);
                    for (int i = 0; i < rows; i++)
                    {
                        pids.Add(Marshal.ReadInt32(buffer, 4 + i * rowSize + pidAt));
                    }
                    return true;
                }
                if (result != 122)
                {
                    // Not ERROR_INSUFFICIENT_BUFFER: the table is unreadable.
                    return false;
                }
                size += 4096;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
        return false;
    }

    /// <summary>The processes that own a visible top-level window, or null when no window can be seen at all.</summary>
    public static HashSet<int> WindowOwners()
    {
        HashSet<int> pids = new HashSet<int>();
        EnumWindowsProc callback = delegate(IntPtr window, IntPtr parameter)
        {
            if (NativeMethods.IsWindowVisible(window))
            {
                int pid;
                NativeMethods.GetWindowThreadProcessId(window, out pid);
                pids.Add(pid);
            }
            return true;
        };
        if (!NativeMethods.EnumWindows(callback, IntPtr.Zero))
        {
            return null;
        }
        GC.KeepAlive(callback);
        // A desktop we cannot see (another window station) shows no windows: then "has no window" means nothing.
        return pids.Count == 0 ? null : pids;
    }

    /// <summary>
    /// Ends the process only when it is still the one that was judged (same start time) and is still in the named job.
    /// </summary>
    public static bool Terminate(int pid, long start, string jobName)
    {
        IntPtr job = NativeMethods.OpenJobObjectW(JobObjectQuery, false, jobName);
        if (job == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            IntPtr process = NativeMethods.OpenProcess(ProcessTerminate | ProcessQueryLimited, false, pid);
            if (process == IntPtr.Zero)
            {
                return false;
            }
            try
            {
                long creation;
                long exit;
                long kernel;
                long user;
                bool inJob;
                if (!NativeMethods.GetProcessTimes(process, out creation, out exit, out kernel, out user) || creation != start)
                {
                    return false;
                }
                if (!NativeMethods.IsProcessInJob(process, job, out inJob) || !inJob)
                {
                    return false;
                }
                return NativeMethods.TerminateProcess(process, 1);
            }
            finally
            {
                Close(process);
            }
        }
        finally
        {
            Close(job);
        }
    }

    /// <summary>Total bytes of the volume the path is on; 0 when unknown. A mapped folder reports the PC's disk.</summary>
    public static ulong VolumeTotal(string path)
    {
        ulong available;
        ulong total;
        ulong free;
        return NativeMethods.GetDiskFreeSpaceExW(path, out available, out total, out free) ? total : 0;
    }

    public static bool FreeSpace(string path, out ulong available, out ulong total)
    {
        ulong free;
        return NativeMethods.GetDiskFreeSpaceExW(path, out available, out total, out free);
    }

    /// <summary>Written aside and moved over: a reader never sees half a file.</summary>
    public static void WriteAtomic(string file, string text)
    {
        string dir = System.IO.Path.GetDirectoryName(file);
        System.IO.Directory.CreateDirectory(dir);
        string temp = file + ".tmp";
        System.IO.File.WriteAllText(temp, text, new UTF8Encoding(false));
        if (!NativeMethods.MoveFileExW(temp, file, MoveReplaceExisting | MoveWriteThrough))
        {
            int error = Marshal.GetLastWin32Error();
            System.IO.File.Delete(temp);
            throw new System.ComponentModel.Win32Exception(error);
        }
    }

    public static bool DeleteFile(string path)
    {
        NativeMethods.SetFileAttributesW(path, FileAttributeNormal);
        return NativeMethods.DeleteFileW(path);
    }

    /// <summary>Removes an empty directory, or a junction/symlink itself (never what it points at).</summary>
    public static bool RemoveDirectory(string path)
    {
        return NativeMethods.RemoveDirectoryW(path);
    }
}
