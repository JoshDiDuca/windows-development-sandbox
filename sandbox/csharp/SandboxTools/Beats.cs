// Heartbeats: one thing each (a file made, renamed and deleted in one folder; a process created), timed on a thread of
// its own, never more than one outstanding. A stuck one stays visibly pending and holds up nothing else. C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

sealed class BeatState
{
    public string Name;
    public string Step;
    public string Error;
    public long LastMs;
    public long PendingMs;
    public long Done;
}

sealed class Beat
{
    public const int SlowMs = 1000;

    private readonly string name;
    private readonly int everyMs;
    private readonly Action<Action<string>> work;
    private readonly object gate = new object();
    private readonly List<long> slow = new List<long>();
    private long began = -1;
    private long lastMs;
    private long done;
    private string step = "";
    private string error;

    public Beat(string name, int everyMs, Action<Action<string>> work)
    {
        this.name = name;
        this.everyMs = everyMs;
        this.work = work;
        Thread thread = new Thread(Run);
        thread.IsBackground = true;
        thread.Start();
    }

    public BeatState State()
    {
        lock (gate)
        {
            long pending = began < 0 ? 0 : Recorder.Clock.ElapsedMilliseconds - began;
            return new BeatState { Name = name, Step = step, Error = error, LastMs = lastMs, PendingMs = pending, Done = done };
        }
    }

    /// <summary>How long each slow beat took that has ended since the last call.</summary>
    public List<long> TakeSlow()
    {
        lock (gate)
        {
            List<long> taken = new List<long>(slow);
            slow.Clear();
            return taken;
        }
    }

    private void Run()
    {
        while (true)
        {
            lock (gate)
            {
                began = Recorder.Clock.ElapsedMilliseconds;
                // Not the last step of the round before: that one is over.
                step = "start";
            }
            string failed = null;
            try
            {
                work(Step);
            }
            catch (Exception e)
            {
                failed = e.Message.Replace('\r', ' ').Replace('\n', ' ');
            }
            lock (gate)
            {
                lastMs = Recorder.Clock.ElapsedMilliseconds - began;
                began = -1;
                done++;
                error = failed;
                if (lastMs > SlowMs && slow.Count < 16)
                {
                    slow.Add(lastMs);
                }
            }
            Thread.Sleep(everyMs);
        }
    }

    private void Step(string now)
    {
        lock (gate)
        {
            step = now;
        }
    }

    private const int ReplaceExisting = 1;
    private const uint Suspended = 0x4;
    private const uint NoWindow = 0x08000000;

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short ShowWindow, ReservedBytes;
        public IntPtr ReservedData, Input, Output, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr Process, Thread;
        public int ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool MoveFileEx(string from, string to, int flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcess(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation information);

    [DllImport("kernel32.dll")]
    private static extern bool TerminateProcess(IntPtr process, uint code);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private const uint ReadAccess = 0x80000000;
    private const uint OpenExisting = 3;
    private const uint NoBuffering = 0x20000000;
    private const int Block = 4096;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFile(string name, uint access, FileShare share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadFile(IntPtr file, IntPtr buffer, int bytes, out int read, IntPtr overlapped);

    [DllImport("kernel32.dll")]
    private static extern IntPtr VirtualAlloc(IntPtr address, IntPtr size, uint type, uint protect);

    /// <summary>Reads the first block of a Windows file past the cache: that goes to where C:\Windows really is (vSMB).</summary>
    public static Action<Action<string>> SystemFile()
    {
        string path = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        IntPtr buffer = VirtualAlloc(IntPtr.Zero, (IntPtr)Block, 0x3000, 0x04);
        return step =>
        {
            step("open");
            IntPtr file = CreateFile(path, ReadAccess, FileShare.Read | FileShare.Delete, IntPtr.Zero, OpenExisting, NoBuffering, IntPtr.Zero);
            if (file == (IntPtr)(-1))
            {
                throw new IOException("open failed (Windows error " + Marshal.GetLastWin32Error() + ")");
            }
            try
            {
                step("read");
                int read;
                if (!ReadFile(file, buffer, Block, out read, IntPtr.Zero))
                {
                    throw new IOException("read failed (Windows error " + Marshal.GetLastWin32Error() + ")");
                }
            }
            finally
            {
                CloseHandle(file);
            }
        };
    }

    /// <summary>Creates, writes, flushes, renames over and deletes one tiny file, as git does with its lock files.</summary>
    public static Action<Action<string>> File(string folder)
    {
        string temporary = Path.Combine(folder, ".sandbox-probe.tmp");
        string target = Path.Combine(folder, ".sandbox-probe");
        return step =>
        {
            step("look for the folder");
            if (!Directory.Exists(folder))
            {
                Directory.CreateDirectory(folder);
            }
            step("create");
            using (FileStream stream = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
            {
                step("write");
                stream.WriteByte(10);
                step("flush");
                stream.Flush(true);
                step("close");
            }
            step("rename");
            if (!MoveFileEx(temporary, target, ReplaceExisting))
            {
                int code = Marshal.GetLastWin32Error();
                System.IO.File.Delete(temporary);
                throw new IOException("rename failed (Windows error " + code + ")");
            }
            step("delete");
            System.IO.File.Delete(target);
        };
    }

    /// <summary>
    /// Creates a process and ends it before it runs a single instruction: what Windows and its filters do to start a
    /// program, for almost no CPU. The command line is what the process audit leaves out (audit/parse.ts).
    /// </summary>
    public static Action<Action<string>> NewProcess()
    {
        string cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        return step =>
        {
            step("create process");
            StartupInfo startup = new StartupInfo();
            startup.Size = Marshal.SizeOf(typeof(StartupInfo));
            ProcessInformation made;
            if (!CreateProcess(cmd, new StringBuilder("cmd.exe /d /c rem sandbox-heartbeat"), IntPtr.Zero, IntPtr.Zero, false, Suspended | NoWindow, IntPtr.Zero, null, ref startup, out made))
            {
                throw new IOException("CreateProcess failed (Windows error " + Marshal.GetLastWin32Error() + ")");
            }
            TerminateProcess(made.Process, 0);
            CloseHandle(made.Thread);
            CloseHandle(made.Process);
        };
    }
}
