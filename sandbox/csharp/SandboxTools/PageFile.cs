// Sets the size of the sandbox's paging file at once, with no restart (SandboxTools page-file), and grows it later
// (page-file-grow) when the governor sees free commit run low: like a system-managed paging file, but in steps the
// guest chooses, never below 10 GB free on C:. Windows Sandbox starts with about 1 GB. C# 5.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;

public static class SandboxPageFile
{
    private const int SeCreatePagefilePrivilege = 15;
    private const long BytesPerMb = 1048576L;
    // The same name Windows uses at startup; for the existing file the call changes the size in place.
    private const string PagingFile = @"\??\C:\pagefile.sys";
    // The first size ("auto"): up to 8 GB, and C: keeps 12 GB free for everything else (builds, temp copies, caches).
    private const long StartMaxMb = 8192;
    private const long StartKeepFreeMb = 12288;
    // Growing later keeps this much of C: free (EDGE.keepDiskFreeMb in src/shared/memory/policy.ts: keep equal).
    private const long GrowKeepFreeMb = 10240;
    private const int MinimumMb = 1024;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    private class MemoryStatus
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
        public MemoryStatus() { Length = (uint)Marshal.SizeOf(typeof(MemoryStatus)); }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GlobalMemoryStatusEx([In, Out] MemoryStatus buffer);

    /// <summary>Returns the guest's assigned physical RAM, not the host's RAM.</summary>
    public static long TotalMemoryMb()
    {
        MemoryStatus status = new MemoryStatus();
        if (!GlobalMemoryStatusEx(status)) throw new Win32Exception(Marshal.GetLastWin32Error());
        return (long)(status.TotalPhys / (ulong)BytesPerMb);
    }

    /// <summary>The size of the existing C:\pagefile.sys in bytes (0 when there is none): resized in place, so it counts as free.</summary>
    public static long ExistingBytes()
    {
        try
        {
            FileInfo file = new FileInfo(@"C:\pagefile.sys");
            return file.Exists ? file.Length : 0;
        }
        catch (Exception)
        {
            // Unreadable: count it as nothing, which only makes the paging file smaller.
            return 0;
        }
    }

    /// <summary>The first paging file size: min(8 GB, assigned RAM, C: space (free plus the current paging file) minus 12 GB); 0 when under 1 GB.</summary>
    public static int AutoSizeMb(long guestRamMb, long availableFreeBytes, long existingPageFileBytes)
    {
        long diskMb = (availableFreeBytes + existingPageFileBytes) / BytesPerMb - StartKeepFreeMb;
        long sizeMb = Math.Min(StartMaxMb, Math.Min(guestRamMb, diskMb));
        return sizeMb < MinimumMb ? 0 : (int)(sizeMb / 1024 * 1024);
    }

    /// <summary>The size a growth to wantedMb may reach: capped at assigned RAM, and C: keeps 10 GB free afterwards. 0 when it would not be larger than the current file.</summary>
    public static int GrowSizeMb(long wantedMb, long guestRamMb, long availableFreeBytes, long existingPageFileBytes)
    {
        long currentMb = existingPageFileBytes / BytesPerMb;
        long diskMb = (availableFreeBytes + existingPageFileBytes) / BytesPerMb - GrowKeepFreeMb;
        long sizeMb = Math.Min(wantedMb, Math.Min(guestRamMb, diskMb));
        sizeMb = sizeMb / 1024 * 1024;
        return sizeMb > currentMb ? (int)sizeMb : 0;
    }

    // UNICODE_STRING. The marshaller copies Buffer to native memory for the length of the call.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NtString
    {
        public ushort Length;
        public ushort MaximumLength;
        public string Buffer;
    }

    private static class NativeMethods
    {
        [DllImport("ntdll.dll")]
        public static extern int RtlAdjustPrivilege(int privilege, bool enable, bool currentThread, out bool wasEnabled);

        [DllImport("ntdll.dll")]
        public static extern int NtCreatePagingFile(ref NtString path, ref long minimumBytes, ref long maximumBytes, uint priority);

        [DllImport("ntdll.dll")]
        public static extern int RtlNtStatusToDosError(int status);
    }

    /// <summary>sizeMb, or less so 12 GB of C: stays free (the current paging file counts as free). Throws when that leaves less than 1 GB.</summary>
    public static int FitToDisk(int sizeMb)
    {
        DriveInfo drive = new DriveInfo("C");
        long freeMb = (drive.AvailableFreeSpace + ExistingBytes()) / BytesPerMb;
        int size = (int)Math.Min(sizeMb, freeMb - StartKeepFreeMb);
        if (size < MinimumMb)
        {
            throw new InvalidOperationException("too little free disk.");
        }
        return size;
    }

    /// <summary>Makes C:\pagefile.sys sizeMb (minimum and maximum; the governor grows it later). Throws with Windows' reason on failure.</summary>
    public static void Set(int sizeMb)
    {
        bool wasEnabled;
        Check(NativeMethods.RtlAdjustPrivilege(SeCreatePagefilePrivilege, true, false, out wasEnabled));
        NtString name = new NtString();
        name.Length = (ushort)(PagingFile.Length * 2);
        name.MaximumLength = (ushort)(PagingFile.Length * 2 + 2);
        name.Buffer = PagingFile;
        long minimum = sizeMb * BytesPerMb;
        long maximum = minimum;
        Check(NativeMethods.NtCreatePagingFile(ref name, ref minimum, ref maximum, 0));
    }

    private static void Check(int status)
    {
        if (status != 0)
        {
            throw new Win32Exception(NativeMethods.RtlNtStatusToDosError(status));
        }
    }
}
