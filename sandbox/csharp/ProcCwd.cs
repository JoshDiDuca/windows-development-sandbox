// Prints the working folder of every running process, one "<pid><TAB><folder>" per line, for the worktree tidy
// (guest/hygiene/worktree-tidy.ts: a dev server started from inside a worktree with a relative command line still
// has its folder in use). The folder is read from the process's PEB (NtQueryInformationProcess, then
// ReadProcessMemory of RTL_USER_PROCESS_PARAMETERS), for 64-bit processes and for 32-bit ones (WOW64). A process that
// cannot be opened or read is left out. Exit 0 when the scan ran, 1 when it could not run at all (the caller then
// treats every folder as in use). Compiled inside the sandbox with the .NET Framework csc.exe (C# 5).
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

static class ProcCwd
{
    private const uint ProcessQueryInformation = 0x0400;
    private const uint ProcessVmRead = 0x0010;
    private const int ProcessBasicInformation = 0;
    private const int ProcessWow64Information = 26;
    private const int MaxFolderBytes = 2 * 32767;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsWow64Process(IntPtr process, out bool wow64);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr info, int length, out int returned);

    static int Main()
    {
        if (!Environment.Is64BitProcess)
        {
            return 1;
        }
        StringBuilder output = new StringBuilder();
        try
        {
            foreach (Process process in Process.GetProcesses())
            {
                try
                {
                    int pid = process.Id;
                    if (pid > 4)
                    {
                        string folder = FolderOf(pid);
                        if (!string.IsNullOrEmpty(folder))
                        {
                            output.Append(pid).Append('\t').Append(folder.Replace('\n', ' ').Replace('\r', ' ')).Append('\n');
                        }
                    }
                }
                catch (Exception)
                {
                    // A process that ended or cannot be read is left out.
                }
                finally
                {
                    process.Dispose();
                }
            }
        }
        catch (Exception)
        {
            return 1;
        }
        Console.Out.Write(output.ToString());
        return 0;
    }

    private static string FolderOf(int pid)
    {
        IntPtr handle = OpenProcess(ProcessQueryInformation | ProcessVmRead, false, pid);
        if (handle == IntPtr.Zero)
        {
            return null;
        }
        try
        {
            bool wow64;
            if (!IsWow64Process(handle, out wow64))
            {
                return null;
            }
            return wow64 ? Folder32(handle) : Folder64(handle);
        }
        finally
        {
            CloseHandle(handle);
        }
    }

    // PEB at ProcessBasicInformation + 8; ProcessParameters at PEB + 0x20; CurrentDirectory.DosPath (a UNICODE_STRING:
    // length, maximum length, buffer pointer at +8) at RTL_USER_PROCESS_PARAMETERS + 0x38.
    private static string Folder64(IntPtr handle)
    {
        IntPtr info = Marshal.AllocHGlobal(48);
        try
        {
            int returned;
            if (NtQueryInformationProcess(handle, ProcessBasicInformation, info, 48, out returned) != 0)
            {
                return null;
            }
            long peb = Marshal.ReadInt64(info, 8);
            byte[] pointer = new byte[8];
            if (peb == 0 || !Read(handle, peb + 0x20, pointer))
            {
                return null;
            }
            long parameters = BitConverter.ToInt64(pointer, 0);
            byte[] unicode = new byte[16];
            if (parameters == 0 || !Read(handle, parameters + 0x38, unicode))
            {
                return null;
            }
            return Text(handle, BitConverter.ToUInt16(unicode, 0), BitConverter.ToInt64(unicode, 8));
        }
        finally
        {
            Marshal.FreeHGlobal(info);
        }
    }

    // A 32-bit process on 64-bit Windows: its 32-bit PEB (ProcessWow64Information) has ProcessParameters at +0x10, and
    // CurrentDirectory.DosPath sits at +0x24 (length at +0x24, buffer pointer at +0x28).
    private static string Folder32(IntPtr handle)
    {
        IntPtr info = Marshal.AllocHGlobal(8);
        try
        {
            int returned;
            if (NtQueryInformationProcess(handle, ProcessWow64Information, info, 8, out returned) != 0)
            {
                return null;
            }
            long peb = Marshal.ReadInt64(info, 0);
            byte[] pointer = new byte[4];
            if (peb == 0 || !Read(handle, peb + 0x10, pointer))
            {
                return null;
            }
            long parameters = BitConverter.ToUInt32(pointer, 0);
            byte[] unicode = new byte[8];
            if (parameters == 0 || !Read(handle, parameters + 0x24, unicode))
            {
                return null;
            }
            return Text(handle, BitConverter.ToUInt16(unicode, 0), BitConverter.ToUInt32(unicode, 4));
        }
        finally
        {
            Marshal.FreeHGlobal(info);
        }
    }

    private static string Text(IntPtr handle, int length, long address)
    {
        if (length <= 0 || length > MaxFolderBytes || address == 0)
        {
            return null;
        }
        byte[] text = new byte[length];
        return Read(handle, address, text) ? Encoding.Unicode.GetString(text) : null;
    }

    private static bool Read(IntPtr handle, long address, byte[] buffer)
    {
        IntPtr read;
        return ReadProcessMemory(handle, (IntPtr)address, buffer, (IntPtr)buffer.Length, out read)
            && read.ToInt64() == buffer.Length;
    }
}
