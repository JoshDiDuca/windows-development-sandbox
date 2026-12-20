// JobRun.exe: runs one command line inside the agents' job object (Local\AgentSandboxAgentsJob), so memgov's governor,
// gate and the job's memory limit cover it (the daemon's exec requests). Compiled in the sandbox with the .NET Framework
// csc.exe (C# 5) and run by path:
//   JobRun <command line>   runs it with this program's standard handles and returns its exit code
//   JobRun --in-job         prints "yes" or "no": is this process in the agents' job (the self-test asks)
// The job is never given limits here: memgov (and ptyhost, when it creates the job) set them.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

static class JobRun
{
    private const string AgentJobName = "Local\\AgentSandboxAgentsJob";
    private const uint JobObjectAssignProcess = 0x1;
    private const uint JobObjectQuery = 0x4;
    private const uint CreateSuspended = 0x00000004;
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

    private static class NativeMethods
    {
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
                int space = line.IndexOf(' ');
                at = space < 0 ? line.Length : space;
            }
        }
        while (at < line.Length && (line[at] == ' ' || line[at] == '\t'))
        {
            at++;
        }
        return line.Substring(at);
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

    private static int Run(string commandLine)
    {
        int jobError;
        IntPtr job = OpenJob(out jobError);
        IntPtr process = IntPtr.Zero;
        IntPtr thread = IntPtr.Zero;
        try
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
            if (NativeMethods.ResumeThread(thread) == 0xFFFFFFFF)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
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

    static int Main(string[] args)
    {
        string commandLine = ChildCommandLine();
        if (commandLine.Length == 0)
        {
            Console.Error.WriteLine("usage: jobrun <command line> | jobrun --in-job");
            return ExitUsage;
        }
        if (commandLine == "--in-job")
        {
            return InJob();
        }
        try
        {
            return Run(commandLine);
        }
        catch (Win32Exception e)
        {
            Console.Error.WriteLine("jobrun: could not run the command: " + e.Message);
            return ExitFailed;
        }
    }
}
