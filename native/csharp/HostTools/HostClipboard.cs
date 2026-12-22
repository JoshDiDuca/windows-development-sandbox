// HostTools clipboard-link --max-bytes N: this PC's side of the clipboard bridge, and the place its security rules live. It connects to the sandbox's helper (sandbox\csharp\ClipboardBridge.cs, where the lines are listed), so neither a shared folder nor the watcher is in the way of a paste.
// The rules: this PC's text leaves only as the answer to a paste, and only while the sandbox window is in front at that moment; before that the sandbox hears at most "changed" (no text, not how often). A copy from the sandbox lands here only while its window is in front or left it less than 2 s ago. The newest copy wins; when two cross on the way, this PC's does. The sandbox is hostile: only its four lines are known, every part is checked, and one that sends too many loses the connection.
// stdin: "sides TOPC TOSANDBOX" (0 or 1; nothing is copied before it) and "link IP PORT TOKEN" (connect once), until it closes. stdout: "ready", "fg 0|1" (the sandbox window in front), "linked", "unlinked" (the connection ended, or could not be made), "refused" (what answered there is not this version's helper with this token), and "stat NAME" for the counters (copied, sent, refused, older, failed, too-big). Never prints text. C# 5.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Net;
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
        private const int GraceMs = 2000;
        /// <summary>Lines the sandbox may send per second; you and your programs send a few.</summary>
        private const int MaxLinesPerSecond = 100;
        private const int FirstEpochLimit = 1000000000;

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

        private static readonly object OutLock = new object();
        private static readonly object FromStdin = new object();
        private static readonly Stopwatch Clock = Stopwatch.StartNew();
        private static SbxMessageWindow window;
        private static SbxLineQueue queue;
        private static int maxBytes;
        private static SbxLineLink link;

        // The window thread's state.
        private static bool toPc;
        private static bool toSandbox;
        private static int front = -1;
        private static long leftAt = -GraceMs - 1;
        /// <summary>The newest copy is this PC's (else the sandbox's).</summary>
        private static bool pcNewest = true;
        /// <summary>The newest change of this PC, as told to the sandbox. A copy from the sandbox that names an older one was made before it knew. Starts anywhere, so a new helper is never taken for the last one.</summary>
        private static uint epoch = (uint)new Random().Next(1, FirstEpochLimit);
        /// <summary>The sandbox has not been told of the present epoch (its window is not in front).</summary>
        private static bool untold;
        /// <summary>Something was copied on this PC since this helper started.</summary>
        private static bool witnessed;
        private static uint seen;
        private static uint countedFor;
        private static long secondStart;
        private static int linesThisSecond;
#if SBX_TEST
        private static bool testFront;
#endif

        private static void Say(string line)
        {
            lock (OutLock)
            {
                Console.Out.WriteLine(line);
                Console.Out.Flush();
            }
        }

        private static bool FrontNow()
        {
#if SBX_TEST
            return testFront;
#else
            return Win.SandboxInFront();
#endif
        }

        private static void ToPeer(string line)
        {
            SbxLineLink peer = Volatile.Read(ref link);
            if (peer != null)
            {
                peer.Send(line);
            }
        }

        private static void ReadStdin()
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                queue.Put(FromStdin, line.Trim());
            }
            window.Stop();
        }

        private static void Drain()
        {
            object source;
            string line;
            while (queue.TryTake(out source, out line))
            {
                string[] parts = line.Split(new char[] { ' ' }, 5);
                if (source == FromStdin)
                {
                    Command(parts);
                }
                else if (source == Volatile.Read(ref link))
                {
                    if (TooMany())
                    {
                        ((SbxLineLink)source).Close();
                        continue;
                    }
                    FromSandbox(parts);
                }
            }
        }

        private static bool TooMany()
        {
            long now = Clock.ElapsedMilliseconds;
            if (now - secondStart >= 1000)
            {
                secondStart = now;
                linesThisSecond = 0;
            }
            linesThisSecond++;
            return linesThisSecond > MaxLinesPerSecond;
        }

        private static void Command(string[] parts)
        {
            if (parts[0] == "sides" && parts.Length == 3)
            {
                toPc = parts[1] == "1";
                toSandbox = parts[2] == "1";
            }
            else if (parts[0] == "link" && parts.Length == 4)
            {
                IPAddress address;
                int port;
                if (!IPAddress.TryParse(parts[1], out address) || !int.TryParse(parts[2], NumberStyles.None, CultureInfo.InvariantCulture, out port) || port < 1 || port > 65535)
                {
                    Say("unlinked");
                    return;
                }
                string token = parts[3];
                Thread connecting = new Thread(delegate() { Connect(address, port, token); });
                connecting.IsBackground = true;
                connecting.Start();
            }
#if SBX_TEST
            else if (parts[0] == "test-front" && parts.Length == 2)
            {
                testFront = parts[1] == "1";
                CheckFront();
                Say("test-front-ok");
            }
#endif
        }

        private static void Connect(IPAddress address, int port, string token)
        {
            bool refused;
            SbxLineLink made = SbxLineLink.Connect(address, port, token, out refused);
            if (made == null)
            {
                Say(refused ? "refused" : "unlinked");
                return;
            }
            SbxLineLink old = Interlocked.Exchange(ref link, made);
            if (old != null)
            {
                old.Close();
            }
            made.Send("hello");
            Say("linked");
            made.Pump(delegate(string line) { queue.Put(made, line); });
            if (Interlocked.CompareExchange(ref link, null, made) == made)
            {
                Say("unlinked");
            }
        }

        private static void FromSandbox(string[] parts)
        {
            // A copy made here a moment ago counts, also when its event is still on its way.
            LookAtClipboard();
            if (parts[0] == "hello" && parts.Length == 3)
            {
                bool known = parts[1] == Epoch();
                // What was here before this helper started may be older than a copy it knows was made in there.
                if (!toSandbox || known || (parts[2] == "1" && !witnessed))
                {
                    pcNewest = pcNewest && known;
                    untold = false;
                    ToPeer("keep " + Epoch());
                }
                else
                {
                    pcNewest = true;
                    TellChanged();
                }
            }
            else if (parts[0] == "ask" && parts.Length == 2)
            {
                uint id;
                if (uint.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out id))
                {
                    ToPeer(AnswerPaste(id.ToString(CultureInfo.InvariantCulture)));
                }
            }
            else if (parts[0] == "copy" && parts.Length == 3)
            {
                Copied(parts[1], parts[2]);
            }
            else if (parts[0] == "other" && parts.Length == 2)
            {
                Copied(parts[1], null);
            }
        }

        private static string Epoch()
        {
            return epoch.ToString(CultureInfo.InvariantCulture);
        }

        private static string AnswerPaste(string id)
        {
            if (!toSandbox)
            {
                return "away " + id;
            }
            if (!pcNewest)
            {
                return "yours " + id;
            }
            if (!FrontNow())
            {
                return "away " + id;
            }
            try
            {
                bool tooBig;
                string text = SbxClipboardText.Read(maxBytes, out tooBig);
                if (text == null)
                {
                    if (tooBig)
                    {
                        Say("stat too-big");
                    }
                    return "none " + id;
                }
                if (countedFor != epoch)
                {
                    countedFor = epoch;
                    Say("stat sent");
                }
                return "text " + id + " " + SbxClipboardText.Encode(text);
            }
            catch (Win32Exception)
            {
                Say("stat failed");
                return "none " + id;
            }
        }

        /// <summary>A copy made in the sandbox (base64 null: something that is not text, or text that must not come here).</summary>
        private static void Copied(string knownEpoch, string base64)
        {
            // A sandbox that gets nothing from here is not told of changes either, so it cannot name one.
            bool crossed = toSandbox && knownEpoch != Epoch();
            bool inFront = FrontNow() || Clock.ElapsedMilliseconds - leftAt <= GraceMs;
            if (crossed || !inFront)
            {
                Say(crossed ? "stat older" : "stat refused");
                // This PC's copy stays the newest: the sandbox hears it again, but only once its window is in front.
                if (pcNewest && FrontNow())
                {
                    TellChanged();
                }
                else if (pcNewest)
                {
                    TellLater();
                }
                return;
            }
            string text = toPc && base64 != null ? SbxClipboardText.Decode(base64, maxBytes) : null;
            if (text != null)
            {
                Say(Take(text) ? "stat copied" : "stat failed");
            }
            pcNewest = false;
        }

        private static bool Take(string text)
        {
            try
            {
                bool tooBig;
                if (SbxClipboardText.Read(maxBytes, out tooBig) == text)
                {
                    return true;
                }
                SbxClipboardText.Write(text);
                uint now = SbxClipboardText.Sequence();
                // Without the marker someone copied right after the write: that change is still to be noticed.
                if (SbxClipboardText.HasMarker())
                {
                    seen = now;
                }
                return true;
            }
            catch (Win32Exception)
            {
                return false;
            }
        }

        /// <summary>Notices a copy made on this PC (by the change counter).</summary>
        private static void LookAtClipboard()
        {
            uint now = SbxClipboardText.Sequence();
            if (now == seen)
            {
                return;
            }
            seen = now;
            witnessed = true;
            bool first = !pcNewest;
            pcNewest = true;
            TellLater();
            // Away from the sandbox it hears of the first copy only: not how many follow, or when.
            if (first || front == 1)
            {
                TellChanged();
            }
        }

        private static void TellLater()
        {
            if (!untold)
            {
                epoch++;
                untold = true;
            }
        }

        private static void TellChanged()
        {
            untold = false;
            if (toSandbox)
            {
                ToPeer("changed " + Epoch());
            }
        }

        private static void CheckFront()
        {
            int state = FrontNow() ? 1 : 0;
            if (state == front)
            {
                return;
            }
            if (front == 1)
            {
                leftAt = Clock.ElapsedMilliseconds;
            }
            front = state;
            Say("fg " + state);
            if (state == 1 && untold)
            {
                TellChanged();
            }
        }

        private static void OnForeground(IntPtr hook, uint eventType, IntPtr changed, int objectId, int childId, uint threadId, uint eventTime)
        {
            CheckFront();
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
                    queue = new SbxLineQueue(made.Wake);
                    seen = SbxClipboardText.Sequence();
                    made.ClipboardChanged = LookAtClipboard;
                    made.Woken = Drain;
                    made.Tick = CheckFront;
                    made.ListenToClipboard();
                    made.StartTimer(SafetyCheckMs);
                    // An out-of-context hook is called on the thread that installed it, through its message loop (Run).
                    hook = NativeMethods.SetWinEventHook(EventSystemForeground, EventSystemForeground, IntPtr.Zero, ForegroundCallback, 0, 0, WineventOutOfContext | WineventSkipOwnProcess);
                    Say("ready");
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
