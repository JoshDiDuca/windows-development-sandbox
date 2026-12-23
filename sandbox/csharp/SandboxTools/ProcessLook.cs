// What the recorder asks Windows about one program. Everything but CommandLine answers from what the kernel keeps about
// the process and never touches the program itself. CommandLine copies text out of the program's memory, which can wait
// for a stuck program: only ProgramTable's reader thread calls it. C# 5.
using System;
using System.Runtime.InteropServices;
using System.Text;

static class ProcessLook
{
    // PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE.
    private const uint Access = 0x1000 | 0x100000;
    private const int BasicClass = 0;
    private const int CommandLineClass = 60;
    private const int NativeName = 1;
    // The longest command line (32,767 characters) and the structure in front of it.
    private const int CommandLineBytes = 65536 + 64;

    [DllImport("kernel32.dll")]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int id);

    [DllImport("kernel32.dll")]
    public static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(IntPtr handle, uint ms);

    [DllImport("kernel32.dll")]
    private static extern bool GetExitCodeProcess(IntPtr process, out int code);

    [DllImport("kernel32.dll")]
    private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr buffer, int length, out int returned);

    /// <summary>A handle, or zero when Windows does not give one (a protected program, or it is gone).</summary>
    public static IntPtr Open(int id)
    {
        return OpenProcess(Access, false, id);
    }

    /// <summary>Whether it ended; a timeout of 0 never waits.</summary>
    public static bool Ended(IntPtr process)
    {
        return WaitForSingleObject(process, 0) == 0;
    }

    public static int ExitCode(IntPtr process)
    {
        int code;
        return GetExitCodeProcess(process, out code) ? code : 0;
    }

    /// <summary>When it started and ended (UTC); false when Windows does not say.</summary>
    public static bool Times(IntPtr process, out DateTime started, out DateTime ended)
    {
        long created, exited, kernel, user;
        bool known = GetProcessTimes(process, out created, out exited, out kernel, out user);
        started = DateTime.FromFileTimeUtc(known ? created : 0);
        ended = DateTime.FromFileTimeUtc(known ? exited : 0);
        return known;
    }

    /// <summary>The file name from the native path, which the kernel keeps: the drive letter form asks the volume.</summary>
    public static string Name(IntPtr process)
    {
        string full = ImagePath(process);
        return full == null ? "?" : full.Substring(full.LastIndexOf('\\') + 1);
    }

    /// <summary>The whole native path (\Device\...), or null when Windows does not say.</summary>
    public static string ImagePath(IntPtr process)
    {
        StringBuilder path = new StringBuilder(1024);
        int size = path.Capacity;
        return QueryFullProcessImageName(process, NativeName, path, ref size) ? path.ToString() : null;
    }

    /// <summary>The id of the program that started it, or 0.</summary>
    public static int Parent(IntPtr process)
    {
        int size = 6 * IntPtr.Size;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            int returned;
            // PROCESS_BASIC_INFORMATION: the parent's id is its last field.
            return NtQueryInformationProcess(process, BasicClass, buffer, size, out returned) == 0
                ? (int)Marshal.ReadIntPtr(buffer, 5 * IntPtr.Size).ToInt64()
                : 0;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    /// <summary>The whole command line, or null when it cannot be read. Can wait: see the top of this file.</summary>
    public static string CommandLine(IntPtr process)
    {
        IntPtr buffer = Marshal.AllocHGlobal(CommandLineBytes);
        try
        {
            int returned;
            if (NtQueryInformationProcess(process, CommandLineClass, buffer, CommandLineBytes, out returned) != 0)
            {
                return null;
            }
            // A UNICODE_STRING: length in bytes, then (pointer-aligned) the address of the text.
            int length = (ushort)Marshal.ReadInt16(buffer);
            return length == 0 ? "" : Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, IntPtr.Size), length / 2);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }
}
