// Reports each change of the clipboard on stdout until a parent process ends. Loaded by scripts\watch-clipboard.ps1 (Add-Type, with ClipboardText.cs and ClipboardEvents.cs). Event-driven (a clipboard listener window). Changes the clipboard bridge made (marker format) are not reported: they are not your copy. C# 5.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class SbxClipboardWatch
{
    private const uint Synchronize = 0x00100000;
    private const int ExitParentUnreadable = 2;
    private const int ExitNoListener = 3;

    private static class NativeMethods
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);
    }

    private static void Changed()
    {
        if (!SbxClipboardText.HasMarker())
        {
            Console.Out.WriteLine("changed");
            Console.Out.Flush();
        }
    }

    /// <summary>
    /// Writes the line "changed" for every clipboard change, until process parentPid ends. 0 = the parent ended,
    /// 2 = the parent could not be opened, 3 = the clipboard cannot be listened to.
    /// </summary>
    public static int Run(uint parentPid)
    {
        IntPtr parent = NativeMethods.OpenProcess(Synchronize, false, parentPid);
        if (parent == IntPtr.Zero)
        {
            return ExitParentUnreadable;
        }
        try
        {
            using (SbxMessageWindow window = new SbxMessageWindow())
            {
                window.ClipboardChanged = Changed;
                window.ListenToClipboard();
                window.Run(parent);
            }
            return 0;
        }
        catch (Win32Exception)
        {
            return ExitNoListener;
        }
        finally
        {
            NativeMethods.CloseHandle(parent);
        }
    }
}
