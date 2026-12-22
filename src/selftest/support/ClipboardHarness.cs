// Test harness for the live clipboard suite: runs a clipboard helper in a PRIVATE window station and desktop, so the real clipboard (the owner's, or another agent's) is never touched. ClipboardHarness <helper.exe> [helper arguments...]: "{self}" in an argument is replaced by this process's id. stdin lines go to the helper, except "harness-copy <base64 UTF-8>" (this process puts that text on the isolated clipboard, WITHOUT the bridge's marker, like a user's copy; answer "harness-ok" or "harness-fail") "harness-other" (the same with something that is not text), "harness-names" (answer "harness-names <station> <desktop>") and "harness-paste" (this process pastes text like a program would; answer "harness-pasted <milliseconds> <base64, or - for nothing>"). The helper's stdout lines come back unchanged. Exit code: the helper's; 3 (after "harness-unavailable <win32 error>") when the station or desktop cannot be made. C# 5.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class ClipboardHarness
{
    private const uint WinstaAllAccess = 0x37F;
    private const uint GenericAll = 0x10000000;
    private const int UoiName = 2;
    private const uint CfUnicodeText = 13;
    private const uint GmemMoveable = 0x0002;
    private const uint StartfUseStdHandles = 0x100;
    private const uint CreateNoWindow = 0x08000000;
    private const uint HandleFlagInherit = 1;
    private const uint GenericWrite = 0x40000000;
    private const uint FileShareWrite = 2;
    private const uint OpenExisting = 3;
    private const int ExitUnavailable = 3;
    private const int ExitTimeout = 124;
    private const int HelperExitWaitMs = 15000;
    private const string DesktopName = "sbxtest";
    private static readonly IntPtr HwndMessage = new IntPtr(-3);

    private static readonly object OutLock = new object();
    private static string stationName;

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int Length;
        public IntPtr Descriptor;
        public bool InheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int Size;
        public string Reserved;
        public string Desktop;
        public string Title;
        public int X;
        public int Y;
        public int XSize;
        public int YSize;
        public int XCountChars;
        public int YCountChars;
        public int FillAttribute;
        public uint Flags;
        public short ShowWindow;
        public short Reserved2;
        public IntPtr Reserved3;
        public IntPtr StdInput;
        public IntPtr StdOutput;
        public IntPtr StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr Process;
        public IntPtr Thread;
        public uint ProcessId;
        public uint ThreadId;
    }

    private static class NativeMethods
    {
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateWindowStationW(string name, uint flags, uint access, IntPtr security);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetProcessWindowStation(IntPtr station);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr GetProcessWindowStation();

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateDesktopW(string name, string device, IntPtr devMode, uint flags, uint access, IntPtr security);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetThreadDesktop(IntPtr desktop);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder buffer, int length, out int needed);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool OpenClipboard(IntPtr owner);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool CloseClipboard();

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool EmptyClipboard();

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern uint RegisterClipboardFormatW(string name);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr GetClipboardData(uint format);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetClipboardData(uint format, IntPtr memory);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateWindowExW(uint exStyle, string className, string windowName, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyWindow(IntPtr window);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GlobalLock(IntPtr memory);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GlobalUnlock(IntPtr memory);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GlobalFree(IntPtr memory);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SecurityAttributes attributes, uint size);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateFileW(string name, uint access, uint share, ref SecurityAttributes attributes, uint disposition, uint flags, IntPtr template);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInformation information);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetExitCodeProcess(IntPtr process, out uint code);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool TerminateProcess(IntPtr process, uint code);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);
    }

    private static void Say(string line)
    {
        lock (OutLock)
        {
            Console.Out.WriteLine(line);
            Console.Out.Flush();
        }
    }

    private static string NameOf(IntPtr handle)
    {
        StringBuilder name = new StringBuilder(256);
        int needed;
        if (!NativeMethods.GetUserObjectInformationW(handle, UoiName, name, name.Capacity * 2, out needed))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        return name.ToString();
    }

    /// <summary>Puts the text (null: something that is not text) on the clipboard of this (private) window station, without the bridge's marker.</summary>
    private static bool Copy(string text)
    {
        uint format = text == null ? NativeMethods.RegisterClipboardFormatW("SbxTestOther") : CfUnicodeText;
        text = text ?? "";
        IntPtr owner = NativeMethods.CreateWindowExW(0, "STATIC", "", 0, 0, 0, 0, 0, HwndMessage, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        if (owner == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            bool opened = false;
            for (int attempt = 0; attempt < 20 && !opened; attempt++)
            {
                opened = NativeMethods.OpenClipboard(owner);
                if (!opened)
                {
                    Thread.Sleep(10);
                }
            }
            if (!opened)
            {
                return false;
            }
            try
            {
                byte[] bytes = new byte[(text.Length + 1) * 2];
                Encoding.Unicode.GetBytes(text, 0, text.Length, bytes, 0);
                if (!NativeMethods.EmptyClipboard())
                {
                    return false;
                }
                IntPtr memory = NativeMethods.GlobalAlloc(GmemMoveable, new UIntPtr((uint)bytes.Length));
                if (memory == IntPtr.Zero)
                {
                    return false;
                }
                IntPtr pointer = NativeMethods.GlobalLock(memory);
                if (pointer == IntPtr.Zero)
                {
                    NativeMethods.GlobalFree(memory);
                    return false;
                }
                Marshal.Copy(bytes, 0, pointer, bytes.Length);
                NativeMethods.GlobalUnlock(memory);
                if (NativeMethods.SetClipboardData(format, memory) == IntPtr.Zero)
                {
                    NativeMethods.GlobalFree(memory);
                    return false;
                }
                return true;
            }
            finally
            {
                NativeMethods.CloseClipboard();
            }
        }
        finally
        {
            NativeMethods.DestroyWindow(owner);
        }
    }

    /// <summary>Pastes from the clipboard of this window station; null when it gets no text.</summary>
    private static string Paste()
    {
        bool opened = false;
        for (int attempt = 0; attempt < 20 && !opened; attempt++)
        {
            opened = NativeMethods.OpenClipboard(IntPtr.Zero);
            if (!opened)
            {
                Thread.Sleep(5);
            }
        }
        if (!opened)
        {
            return null;
        }
        try
        {
            IntPtr handle = NativeMethods.GetClipboardData(CfUnicodeText);
            if (handle == IntPtr.Zero)
            {
                return null;
            }
            IntPtr pointer = NativeMethods.GlobalLock(handle);
            string text = Marshal.PtrToStringUni(pointer);
            NativeMethods.GlobalUnlock(handle);
            return text;
        }
        finally
        {
            NativeMethods.CloseClipboard();
        }
    }

    private static int Unavailable(int error)
    {
        Say("harness-unavailable " + error);
        return ExitUnavailable;
    }

    private static string Quote(string argument)
    {
        return "\"" + argument.Replace("\"", "\\\"") + "\"";
    }

    private static void Relay(object state)
    {
        StreamReader reader = (StreamReader)state;
        string line;
        while ((line = reader.ReadLine()) != null)
        {
            Say(line);
        }
    }

    public static int Main(string[] args)
    {
        if (args.Length < 1)
        {
            Console.Error.WriteLine("Usage: ClipboardHarness <helper.exe> [helper arguments...]");
            return 2;
        }
        // Everything that touches a clipboard comes after this block: the station and desktop are private first.
        IntPtr station = NativeMethods.CreateWindowStationW("sbxclip" + Process.GetCurrentProcess().Id, 0, WinstaAllAccess, IntPtr.Zero);
        if (station == IntPtr.Zero)
        {
            return Unavailable(Marshal.GetLastWin32Error());
        }
        if (!NativeMethods.SetProcessWindowStation(station))
        {
            return Unavailable(Marshal.GetLastWin32Error());
        }
        IntPtr desktop = NativeMethods.CreateDesktopW(DesktopName, null, IntPtr.Zero, 0, GenericAll, IntPtr.Zero);
        if (desktop == IntPtr.Zero)
        {
            return Unavailable(Marshal.GetLastWin32Error());
        }
        if (!NativeMethods.SetThreadDesktop(desktop))
        {
            return Unavailable(Marshal.GetLastWin32Error());
        }
        stationName = NameOf(station);
        if (NameOf(NativeMethods.GetProcessWindowStation()) != stationName || stationName == "WinSta0")
        {
            return Unavailable(0);
        }

        SecurityAttributes inheritable = new SecurityAttributes();
        inheritable.Length = Marshal.SizeOf(typeof(SecurityAttributes));
        inheritable.InheritHandle = true;
        IntPtr inRead;
        IntPtr inWrite;
        IntPtr outRead;
        IntPtr outWrite;
        if (!NativeMethods.CreatePipe(out inRead, out inWrite, ref inheritable, 0) || !NativeMethods.CreatePipe(out outRead, out outWrite, ref inheritable, 0))
        {
            return Unavailable(Marshal.GetLastWin32Error());
        }
        NativeMethods.SetHandleInformation(inWrite, HandleFlagInherit, 0);
        NativeMethods.SetHandleInformation(outRead, HandleFlagInherit, 0);
        IntPtr nul = NativeMethods.CreateFileW("NUL", GenericWrite, FileShareWrite, ref inheritable, OpenExisting, 0, IntPtr.Zero);

        StringBuilder commandLine = new StringBuilder(Quote(args[0]));
        string self = Process.GetCurrentProcess().Id.ToString();
        for (int i = 1; i < args.Length; i++)
        {
            commandLine.Append(' ').Append(Quote(args[i].Replace("{self}", self)));
        }
        StartupInfo startup = new StartupInfo();
        startup.Size = Marshal.SizeOf(typeof(StartupInfo));
        startup.Desktop = stationName + "\\" + DesktopName;
        startup.Flags = StartfUseStdHandles;
        startup.StdInput = inRead;
        startup.StdOutput = outWrite;
        startup.StdError = nul;
        ProcessInformation information;
        if (!NativeMethods.CreateProcessW(null, commandLine, IntPtr.Zero, IntPtr.Zero, true, CreateNoWindow, IntPtr.Zero, null, ref startup, out information))
        {
            return Unavailable(Marshal.GetLastWin32Error());
        }
        NativeMethods.CloseHandle(inRead);
        NativeMethods.CloseHandle(outWrite);
        NativeMethods.CloseHandle(nul);
        NativeMethods.CloseHandle(information.Thread);

        StreamReader helperOut = new StreamReader(new FileStream(new SafeFileHandle(outRead, true), FileAccess.Read, 4096, false), new UTF8Encoding(false));
        Thread relay = new Thread(Relay);
        relay.IsBackground = true;
        relay.Start(helperOut);
        StreamWriter helperIn = new StreamWriter(new FileStream(new SafeFileHandle(inWrite, true), FileAccess.Write, 4096, false), new UTF8Encoding(false));
        helperIn.NewLine = "\n";
        helperIn.AutoFlush = true;

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (line.StartsWith("harness-copy ", StringComparison.Ordinal))
            {
                bool done = false;
                try
                {
                    byte[] bytes = Convert.FromBase64String(line.Substring("harness-copy ".Length).Trim());
                    done = Copy(new UTF8Encoding(false, true).GetString(bytes));
                }
                catch (FormatException)
                {
                    done = false;
                }
                Say(done ? "harness-ok" : "harness-fail");
            }
            else if (line == "harness-other")
            {
                Say(Copy(null) ? "harness-ok" : "harness-fail");
            }
            else if (line == "harness-paste")
            {
                Stopwatch clock = Stopwatch.StartNew();
                string text = Paste();
                Say("harness-pasted " + clock.ElapsedMilliseconds + " " + (text == null ? "-" : Convert.ToBase64String(Encoding.UTF8.GetBytes(text))));
            }
            else if (line == "harness-names")
            {
                Say("harness-names " + stationName + " " + DesktopName);
            }
            else
            {
                try
                {
                    helperIn.WriteLine(line);
                }
                catch (IOException)
                {
                    // The helper ended: nothing to send to.
                }
            }
        }
        try
        {
            helperIn.Close();
        }
        catch (IOException)
        {
            // Already closed.
        }
        int exitCode;
        if (NativeMethods.WaitForSingleObject(information.Process, HelperExitWaitMs) != 0)
        {
            NativeMethods.TerminateProcess(information.Process, ExitTimeout);
            exitCode = ExitTimeout;
        }
        else
        {
            uint code;
            NativeMethods.GetExitCodeProcess(information.Process, out code);
            exitCode = (int)code;
        }
        relay.Join(2000);
        NativeMethods.CloseHandle(information.Process);
        return exitCode;
    }
}
