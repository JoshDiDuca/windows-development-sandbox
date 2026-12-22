// Loads a UbaDetours.dll into the program before its Main, as Unreal Build Accelerator does: named as the program's
// app domain manager in its .config file. The DLL (any one, renamed) is beside the program.
using System;
using System.IO;
using System.Runtime.InteropServices;

public sealed class FakeUba : AppDomainManager
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr LoadLibraryW(string file);

    public override void InitializeNewDomain(AppDomainSetup setup)
    {
        if (LoadLibraryW(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "UbaDetours.dll")) == IntPtr.Zero)
        {
            Environment.Exit(99);
        }
    }
}
