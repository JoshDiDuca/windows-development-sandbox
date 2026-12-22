// Holds the recorder's program files in memory. In Windows Sandbox most of C:\Windows is read through vSMB, the same
// transport as the mapped folders: a page of a DLL that had to be read again after it stopped would hang the thread
// that needs it. So the pages of every such file this process maps are locked once the answering path has run. Files
// on the sandbox's own disk (this exe among them) do not depend on that transport. C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

static class Resident
{
    private const uint Committed = 0x1000;
    private const uint Image = 0x1000000;
    private const uint Mapped = 0x40000;
    private const uint NoAccess = 0x01;
    private const uint Guard = 0x100;
    private const long SpareBytes = 32L << 20;

    [StructLayout(LayoutKind.Sequential)]
    private struct Region
    {
        public IntPtr Base, AllocationBase;
        public uint AllocationProtect;
        public IntPtr Size;
        public uint State, Protect, Type;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr VirtualQuery(IntPtr address, out Region region, IntPtr length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool VirtualLock(IntPtr address, IntPtr size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetProcessWorkingSetSize(IntPtr process, IntPtr minimum, IntPtr maximum);

    [DllImport("psapi.dll", CharSet = CharSet.Unicode)]
    private static extern int GetMappedFileName(IntPtr process, IntPtr address, StringBuilder name, int size);

    /// <summary>Locks them and says how it went, for the record.</summary>
    public static string Hold()
    {
        IntPtr self = Process.GetCurrentProcess().Handle;
        List<Region> regions = new List<Region>();
        // Per mapped file (its allocation base): whether it is read through vSMB.
        Dictionary<IntPtr, bool> files = new Dictionary<IntPtr, bool>();
        int shared = 0;
        long total = 0;
        long address = 0;
        Region region;
        IntPtr length = (IntPtr)Marshal.SizeOf(typeof(Region));
        while (VirtualQuery((IntPtr)address, out region, length) != IntPtr.Zero)
        {
            address = region.Base.ToInt64() + region.Size.ToInt64();
            bool file = region.Type == Image || region.Type == Mapped;
            if (region.State != Committed || !file || (region.Protect & (NoAccess | Guard)) != 0)
            {
                continue;
            }
            bool throughVsmb;
            if (!files.TryGetValue(region.AllocationBase, out throughVsmb))
            {
                StringBuilder name = new StringBuilder(1024);
                throughVsmb = GetMappedFileName(self, region.Base, name, name.Capacity) > 0 && name.ToString().StartsWith(@"\Device\vmsmb", StringComparison.OrdinalIgnoreCase);
                files[region.AllocationBase] = throughVsmb;
                shared += throughVsmb ? 1 : 0;
            }
            if (throughVsmb)
            {
                regions.Add(region);
                total += region.Size.ToInt64();
            }
        }
        // VirtualLock only takes what the minimum working set allows.
        if (!SetProcessWorkingSetSize(self, (IntPtr)(total + SpareBytes), (IntPtr)(total + 8 * SpareBytes)))
        {
            return "the answering path is NOT held in memory (Windows error " + Marshal.GetLastWin32Error() + "): it may stop with vSMB";
        }
        long held = 0;
        foreach (Region r in regions)
        {
            if (VirtualLock(r.Base, r.Size))
            {
                held += r.Size.ToInt64();
            }
        }
        string what = shared + " of " + files.Count + " mapped files are read through vSMB, " + (held >> 20) + " of their " + (total >> 20) + " MB locked";
        return held == total ? "the answering path is held in memory: " + what : "the answering path is only partly held in memory: " + what;
    }
}
