// HostTools clipboard-bridge: this PC's side of the clipboard bridge. Protocol v2, one line each way. stdout: "fg 1" / "fg 0" when the Windows Sandbox window comes to the front or leaves it (a foreground event plus a 1 s safety check), "pc-changed" when this PC's clipboard changed by someone's copy (never the text: it is read only on a get), and the answers "got ID BASE64", "none ID", "too-big ID", "ok ID", "fail ID". stdin: "get ID" and "set ID BASE64" (ID = 1-10 decimal digits; a bad line is ignored) until it closes. Event-driven, no polling. Shares ClipboardText.cs and ClipboardEvents.cs with the sandbox. C# 5.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;

namespace AgentSandbox
{
    public static class HostClipboard
    {
        private const uint EventSystemForeground = 0x0003;
        private const uint WineventOutOfContext = 0x0000;
        private const uint WineventSkipOwnProcess = 0x0002;
        private const int SafetyCheckMs = 1000;

        private delegate void WinEventProcedure(IntPtr hook, uint eventType, IntPtr window, int objectId, int childId, uint threadId, uint eventTime);

        /// <summary>The GC must not collect the callback while the hook uses it.</summary>
        private static readonly WinEventProcedure ForegroundCallback = new WinEventProcedure(OnForeground);

        private static class NativeMethods
        {
            [DllImport("user32.dll", SetLastError = true)]
            public static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr module, WinEventProcedure procedure, uint processId, uint threadId, uint flags);

            [DllImport("user32.dll", SetLastError = true)]
            public static extern bool UnhookWinEvent(IntPtr hook);
        }

        private static readonly object QueueLock = new object();
        private static readonly Queue<string> Commands = new Queue<string>();
        private static bool stdinClosed;
        private static SbxMessageWindow window;
        private static int maxBytes;
        private static int front = -1;

        /// <summary>Only the window's thread prints.</summary>
        private static void Say(string line)
        {
            Console.Out.WriteLine(line);
            Console.Out.Flush();
        }

        /// <summary>The stdin thread only queues lines and wakes the window.</summary>
        private static void ReadStdin()
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                lock (QueueLock)
                {
                    Commands.Enqueue(line);
                }
                window.Wake();
            }
            lock (QueueLock)
            {
                stdinClosed = true;
            }
            window.Wake();
        }

        private static void Drain()
        {
            for (;;)
            {
                string line = null;
                lock (QueueLock)
                {
                    if (Commands.Count > 0)
                    {
                        line = Commands.Dequeue();
                    }
                }
                if (line == null)
                {
                    break;
                }
                string answer = SbxClipboardText.Answer(line, maxBytes);
                if (answer != null)
                {
                    Say(answer);
                }
            }
            bool done;
            lock (QueueLock)
            {
                done = stdinClosed && Commands.Count == 0;
            }
            if (done)
            {
                window.Stop();
            }
        }

        /// <summary>Prints "fg 0" / "fg 1" when the answer changed (the first call always prints).</summary>
        private static void CheckFront()
        {
            int state = Win.SandboxInFront() ? 1 : 0;
            if (state != front)
            {
                front = state;
                Say("fg " + state);
            }
        }

        private static void OnForeground(IntPtr hook, uint eventType, IntPtr changed, int objectId, int childId, uint threadId, uint eventTime)
        {
            CheckFront();
        }

        private static void PcChanged()
        {
            if (!SbxClipboardText.HasMarker())
            {
                Say("pc-changed");
            }
        }

        /// <summary>Runs until stdin closes; returns 0 (3 when the clipboard cannot be listened to).</summary>
        public static int Serve(int maxBytesLimit)
        {
            maxBytes = maxBytesLimit;
            IntPtr hook = IntPtr.Zero;
            try
            {
                using (SbxMessageWindow made = new SbxMessageWindow())
                {
                    window = made;
                    made.ClipboardChanged = PcChanged;
                    made.Woken = Drain;
                    made.Tick = CheckFront;
                    made.ListenToClipboard();
                    made.StartTimer(SafetyCheckMs);
                    // An out-of-context hook is called on the thread that installed it, through its message loop (Run).
                    hook = NativeMethods.SetWinEventHook(EventSystemForeground, EventSystemForeground, IntPtr.Zero, ForegroundCallback, 0, 0, WineventOutOfContext | WineventSkipOwnProcess);
                    CheckFront();
                    Thread reader = new Thread(ReadStdin);
                    reader.IsBackground = true;
                    reader.Start();
                    made.Run(IntPtr.Zero);
                }
            }
            catch (Win32Exception)
            {
                return 3;
            }
            finally
            {
                if (hook != IntPtr.Zero)
                {
                    NativeMethods.UnhookWinEvent(hook);
                }
            }
            return 0;
        }
    }
}
