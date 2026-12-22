// A message-only window for the clipboard helpers: clipboard changes (AddClipboardFormatListener), a program that waits for a promised format (WM_RENDERFORMAT), a wake-up any thread can post, a timer, and a message loop that can also end when a process exits. Replaces 150 ms polling. user32/kernel32 only. C# 5.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public sealed class SbxMessageWindow : IDisposable
{
    public const int WakeMessage = 0x8001;
    public const int QuitMessage = 0x8002;
    private const uint WmClipboardUpdate = 0x031D;
    private const uint WmRenderFormat = 0x0305;
    private const uint WmTimer = 0x0113;
    private const uint WmQuit = 0x0012;
    private const uint TimerId = 1;
    private const uint QsAllInput = 0x04FF;
    private const uint MwmoInputAvailable = 0x0004;
    private const uint Infinite = 0xFFFFFFFF;
    private const uint WaitObject0 = 0;
    private const uint PmRemove = 1;
    private const int ErrorClassAlreadyExists = 1410;
    private const string ClassName = "SbxClipboardWindow";
    private static readonly IntPtr HwndMessage = new IntPtr(-3);

    private delegate IntPtr WindowProcedure(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

    /// <summary>The GC must not collect the delegate while the window class uses it.</summary>
    private static readonly WindowProcedure WindowProcedureInstance = new WindowProcedure(OnMessage);

    /// <summary>One window per process: the window procedure calls into it.</summary>
    private static SbxMessageWindow current;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WndClassEx
    {
        public uint Size;
        public uint Style;
        public WindowProcedure Procedure;
        public int ClassExtra;
        public int WindowExtra;
        public IntPtr Instance;
        public IntPtr Icon;
        public IntPtr Cursor;
        public IntPtr Background;
        public string MenuName;
        public string ClassNameText;
        public IntPtr SmallIcon;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Msg
    {
        public IntPtr Window;
        public uint Message;
        public IntPtr WParam;
        public IntPtr LParam;
        public uint Time;
        public Point Position;
    }

    private static class NativeMethods
    {
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern ushort RegisterClassExW(ref WndClassEx windowClass);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateWindowExW(uint exStyle, string className, string windowName, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool DestroyWindow(IntPtr window);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr DefWindowProcW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool AddClipboardFormatListener(IntPtr window);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool RemoveClipboardFormatListener(IntPtr window);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern UIntPtr SetTimer(IntPtr window, UIntPtr id, uint milliseconds, IntPtr callback);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool KillTimer(IntPtr window, UIntPtr id);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool PostMessageW(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern void PostQuitMessage(int exitCode);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint MsgWaitForMultipleObjectsEx(uint count, IntPtr[] handles, uint milliseconds, uint wakeMask, uint flags);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool PeekMessageW(out Msg message, IntPtr window, uint filterMin, uint filterMax, uint remove);

        [DllImport("user32.dll")]
        public static extern bool TranslateMessage(ref Msg message);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr DispatchMessageW(ref Msg message);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr GetModuleHandleW(string name);
    }

    /// <summary>Each action runs on the window's thread (the one that calls Run).</summary>
    public Action ClipboardChanged;
    /// <summary>A program pastes a format this window promised: put it on the clipboard before returning.</summary>
    public Action<uint> RenderFormat;
    public Action Woken;
    public Action Tick;

    private bool listening;
    private bool timing;

    public SbxMessageWindow()
    {
        IntPtr instance = NativeMethods.GetModuleHandleW(null);
        WndClassEx windowClass = new WndClassEx();
        windowClass.Size = (uint)Marshal.SizeOf(typeof(WndClassEx));
        windowClass.Procedure = WindowProcedureInstance;
        windowClass.Instance = instance;
        windowClass.ClassNameText = ClassName;
        if (NativeMethods.RegisterClassExW(ref windowClass) == 0)
        {
            int error = Marshal.GetLastWin32Error();
            if (error != ErrorClassAlreadyExists)
            {
                throw new Win32Exception(error);
            }
        }
        Handle = NativeMethods.CreateWindowExW(0, ClassName, "", 0, 0, 0, 0, 0, HwndMessage, IntPtr.Zero, instance, IntPtr.Zero);
        if (Handle == IntPtr.Zero)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        current = this;
    }

    public IntPtr Handle { get; private set; }

    public void ListenToClipboard()
    {
        if (!NativeMethods.AddClipboardFormatListener(Handle))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        listening = true;
    }

    public void StartTimer(int milliseconds)
    {
        if (NativeMethods.SetTimer(Handle, new UIntPtr(TimerId), (uint)milliseconds, IntPtr.Zero) == UIntPtr.Zero)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        timing = true;
    }

    public void StopTimer()
    {
        if (timing)
        {
            NativeMethods.KillTimer(Handle, new UIntPtr(TimerId));
            timing = false;
        }
    }

    /// <summary>Safe from any thread: the window's thread runs Woken.</summary>
    public void Wake()
    {
        NativeMethods.PostMessageW(Handle, WakeMessage, IntPtr.Zero, IntPtr.Zero);
    }

    /// <summary>Ends Run (safe from any thread).</summary>
    public void Stop()
    {
        NativeMethods.PostMessageW(Handle, QuitMessage, IntPtr.Zero, IntPtr.Zero);
    }

    /// <summary>Pumps messages until Stop() or until waitHandle (a process handle; IntPtr.Zero = none) is signalled.</summary>
    public void Run(IntPtr waitHandle)
    {
        bool hasHandle = waitHandle != IntPtr.Zero;
        IntPtr[] handles = hasHandle ? new IntPtr[] { waitHandle } : null;
        uint count = hasHandle ? 1u : 0u;
        for (;;)
        {
            uint result = NativeMethods.MsgWaitForMultipleObjectsEx(count, handles, Infinite, QsAllInput, MwmoInputAvailable);
            if (hasHandle && result == WaitObject0)
            {
                return;
            }
            Msg message;
            while (NativeMethods.PeekMessageW(out message, IntPtr.Zero, 0, 0, PmRemove))
            {
                if (message.Message == WmQuit)
                {
                    return;
                }
                NativeMethods.TranslateMessage(ref message);
                NativeMethods.DispatchMessageW(ref message);
            }
        }
    }

    public void Dispose()
    {
        if (Handle == IntPtr.Zero)
        {
            return;
        }
        if (listening)
        {
            NativeMethods.RemoveClipboardFormatListener(Handle);
            listening = false;
        }
        StopTimer();
        NativeMethods.DestroyWindow(Handle);
        Handle = IntPtr.Zero;
        if (current == this)
        {
            current = null;
        }
    }

    private static IntPtr OnMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam)
    {
        SbxMessageWindow self = current;
        if (self != null)
        {
            try
            {
                if (message == WmClipboardUpdate)
                {
                    Action action = self.ClipboardChanged;
                    if (action != null)
                    {
                        action();
                    }
                    return IntPtr.Zero;
                }
                if (message == WmRenderFormat)
                {
                    Action<uint> render = self.RenderFormat;
                    if (render != null)
                    {
                        render((uint)wParam.ToInt64());
                    }
                    return IntPtr.Zero;
                }
                if (message == (uint)WakeMessage)
                {
                    Action action = self.Woken;
                    if (action != null)
                    {
                        action();
                    }
                    return IntPtr.Zero;
                }
                if (message == WmTimer && (uint)wParam.ToInt64() == TimerId)
                {
                    Action action = self.Tick;
                    if (action != null)
                    {
                        action();
                    }
                    return IntPtr.Zero;
                }
                if (message == (uint)QuitMessage)
                {
                    NativeMethods.PostQuitMessage(0);
                    return IntPtr.Zero;
                }
            }
            catch (Exception)
            {
                // An exception must not unwind through the native message loop (it would end the process): the event is dropped.
                return IntPtr.Zero;
            }
        }
        return NativeMethods.DefWindowProcW(window, message, wParam, lParam);
    }
}
