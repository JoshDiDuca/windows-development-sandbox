// The memory numbers the recorder samples (Recorder.cs): RAM, commit, free space on C: and the biggest programs, with
// the pressure level agents check in memory-pressure.txt before big builds. C# 5.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;

sealed class MemoryNumbers
{
    private const double HighShare = 0.6;
    private const double CriticalShare = 0.85;
    private const double BytesPerMb = 1024.0 * 1024.0;
    // Below this much free space on C: the log gets a WARNING line (builds and temp copies fill the sandbox's disk).
    private const long LowDiskMb = 3072;
    private const int BiggestCount = 5;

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

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

    public double RamUsed;
    public double RamTotal;
    public double CommitUsed;
    public double CommitLimit;
    public long DiskFree = -1;
    public long DiskTotal = -1;

    public static MemoryNumbers Read()
    {
        MemoryStatus status = new MemoryStatus();
        status.Length = (uint)Marshal.SizeOf(typeof(MemoryStatus));
        if (!GlobalMemoryStatusEx(ref status))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        MemoryNumbers numbers = new MemoryNumbers();
        numbers.RamTotal = Math.Round(status.TotalPhys / BytesPerMb);
        numbers.RamUsed = numbers.RamTotal - Math.Round(status.AvailPhys / BytesPerMb);
        numbers.CommitLimit = Math.Round(status.TotalPageFile / BytesPerMb);
        numbers.CommitUsed = numbers.CommitLimit - Math.Round(status.AvailPageFile / BytesPerMb);
        try
        {
            DriveInfo drive = new DriveInfo("C");
            numbers.DiskFree = (long)(drive.AvailableFreeSpace / BytesPerMb);
            numbers.DiskTotal = (long)(drive.TotalSize / BytesPerMb);
        }
        catch (IOException)
        {
            // C: unreadable for a moment: the line shows -1.
        }
        return numbers;
    }

    /// <summary>ok, high or critical: the larger of the RAM and commit shares in use.</summary>
    public string Level()
    {
        double share = Math.Max(RamUsed / Math.Max(RamTotal, 1), CommitUsed / Math.Max(CommitLimit, 1));
        return share >= CriticalShare ? "critical" : share >= HighShare ? "high" : "ok";
    }

    /// <summary>True when C: has a known amount of free space under the warning limit (-1 means unknown).</summary>
    public static bool IsLowDisk(long freeMb)
    {
        return freeMb >= 0 && freeMb < LowDiskMb;
    }

    /// <summary>"node 812, rustc 640, ...": the five processes with the most private memory, in MB.</summary>
    public static string Biggest(IEnumerable<Process> processes)
    {
        List<KeyValuePair<string, long>> sizes = new List<KeyValuePair<string, long>>();
        foreach (Process p in processes)
        {
            try
            {
                sizes.Add(new KeyValuePair<string, long>(p.ProcessName, p.PrivateMemorySize64));
            }
            catch (InvalidOperationException)
            {
                // The process ended while it was being read.
            }
        }
        return string.Join(
            ", ",
            sizes.OrderByDescending(s => s.Value)
                .Take(BiggestCount)
                .Select(s => s.Key + " " + Math.Round(s.Value / BytesPerMb).ToString(CultureInfo.InvariantCulture)));
    }
}
