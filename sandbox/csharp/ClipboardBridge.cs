// The clipboard bridge's helper in the sandbox: ClipboardBridge serve --max-bytes N --sides both|toPc|toSandbox --listen any|loopback --port N. It keeps text on this clipboard as a promise (ClipboardOffer.cs): every paste asks the PC's helper (HostTools clipboard-link) what the newest copy is and gives that text, or nothing when no answer comes in time; never an older text.
// The PC's helper connects to it (ClipboardLink.cs). Lines to the PC: "hello E C" (the answer to its hello; E = the newest PC change this side knows of, C = 1 when the newest copy it knows of was made here), "copy E BASE64" and "other E" (a copy made here, as text or as something that is not text), "ask ID" (a program is pasting). Lines from the PC: "hello", "changed E" (the PC has a newer copy; no text), "keep E" (after a hello: it has none), and the answers "text ID BASE64", "none ID" (the PC's copy is not text), "yours ID" (the copy made here is the newest), "away ID" (the sandbox window is not in front).
// stdin: first "token T", then nothing until it closes. stdout: "ready", "linked", "unlinked", "stat late" and "stat nolink" (a paste got nothing because the PC did not answer in time, or is not connected). Also `ClipboardBridge watch --parent PID`: prints "changed" per copy made here, until PID ends (the terminal viewer's Ctrl+C guard; SbxClipboardWatch.Run). Never prints text. Exit 0 when stdin closes, 2 on a usage error, 3 when the clipboard or the port cannot be used. C# 5.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Threading;

public static class SbxClipboardBridge
{
    private const int MaxBytesLimit = 4194304;
    private const int MinTokenChars = 32;
    private const int ExitUsage = 2;
    private const int ExitFailure = 3;
    /// <summary>A pasting program waits at most this long for the PC (its window stands still meanwhile).</summary>
    private const int AnswerMs = 1000;
    /// <summary>After an unanswered paste, more questions of the same paste get nothing at once (until there is a new copy or connection).</summary>
    private const int QuietMs = 300;
    /// <summary>Windows gives no event when a program lets go of the clipboard, so a locked one is tried again.</summary>
    private const int LockedMs = 25;
    private const int LockedReadAttempts = 40;
    /// <summary>A read this soon after the promise was renewed is a program that reads at every change, not a paste.</summary>
    private const int ReaderMs = 250;
    private const int ReaderReads = 8;
    private const long Never = long.MaxValue;

    private static readonly object OutLock = new object();
    private static readonly object AnswerLock = new object();
    private static readonly Stopwatch Clock = Stopwatch.StartNew();

    private static SbxMessageWindow window;
    private static SbxLineQueue queue;
    private static int maxBytes;
    private static bool toPc;
    private static bool toSandbox;
    private static SbxLineLink link;

    // The window thread's state.
    private static string epoch = "0";
    /// <summary>The last text copied here, kept after the PC copied something newer: programs in the sandbox get it while its window is not in front.</summary>
    private static SbxOwnCopy own;
    /// <summary>The newest copy this side knows of was made here.</summary>
    private static bool copiedHere;
    private static long promiseAt = Never;
    private static long readAt = Never;
    private static bool promiseOnlyOver;
    private static int lockedReads;
    private static long promisedAt = -ReaderMs;
    private static int quickReads;
    private static long quietUntil = -1;

    // The answer a paste is waiting for.
    private static uint asked;
    private static string answer;

    private static void Say(string line)
    {
        lock (OutLock)
        {
            Console.Out.WriteLine(line);
            Console.Out.Flush();
        }
    }

    private static bool Connected()
    {
        return Volatile.Read(ref link) != null;
    }

    private static bool ToPeer(string line)
    {
        SbxLineLink peer = Volatile.Read(ref link);
        return peer != null && peer.Send(line);
    }

    /// <summary>A line from the PC, on the connection's thread: answers go straight to the waiting paste, the rest to the window.</summary>
    private static void FromPeer(SbxLineLink source, string line)
    {
        string[] parts = line.Split(' ');
        string verb = parts[0];
        if (verb == "text" || verb == "none" || verb == "yours" || verb == "away")
        {
            lock (AnswerLock)
            {
                if (parts.Length >= 2 && asked != 0 && parts[1] == asked.ToString(CultureInfo.InvariantCulture))
                {
                    answer = line;
                    Monitor.PulseAll(AnswerLock);
                }
            }
            return;
        }
        queue.Put(source, line);
    }

    private static void OnLink(SbxLineLink made)
    {
        SbxLineLink old = Interlocked.Exchange(ref link, made);
        if (old != null)
        {
            old.Close();
        }
        Say("linked");
        made.Pump(delegate(string line) { FromPeer(made, line); });
        if (Interlocked.CompareExchange(ref link, null, made) == made)
        {
            Say("unlinked");
        }
        lock (AnswerLock)
        {
            Monitor.PulseAll(AnswerLock);
        }
    }

    private static void ReadStdin()
    {
        while (Console.In.ReadLine() != null)
        {
            // Nothing is expected after the token: this only waits for the end.
        }
        window.Stop();
    }

    private static void Drain()
    {
        object source;
        string line;
        while (queue.TryTake(out source, out line))
        {
            // A line from a connection that was replaced says nothing about the present one.
            if (source != Volatile.Read(ref link))
            {
                continue;
            }
            if (line == "hello")
            {
                quietUntil = -1;
                ToPeer("hello " + epoch + (copiedHere ? " 1" : " 0"));
            }
            else if (line.StartsWith("keep ", StringComparison.Ordinal))
            {
                epoch = line.Substring(5);
                if (copiedHere)
                {
                    // Copied while there was no connection: the PC hears of it now.
                    if (SbxClipboardOffer.IsOurs(window.Handle))
                    {
                        Tell(own == null ? null : own.Text);
                    }
                    else
                    {
                        Changed();
                    }
                }
            }
            else if (line.StartsWith("changed ", StringComparison.Ordinal))
            {
                epoch = line.Substring(8);
                PcIsNewest();
            }
        }
    }

    /// <summary>The PC has a newer copy: whatever is here (an older copy) makes place for the promise of the PC's.</summary>
    private static void PcIsNewest()
    {
        if (!toSandbox)
        {
            return;
        }
        quickReads = 0;
        quietUntil = -1;
        bool there = !copiedHere && promiseAt == Never && SbxClipboardOffer.IsOurs(window.Handle);
        copiedHere = false;
        readAt = Never;
        if (!there)
        {
            Promise(false);
        }
    }

    /// <summary>Puts the promise on the clipboard; while another program has it open, again a moment later.</summary>
    private static void Promise(bool onlyOver)
    {
        promiseAt = Never;
        if (SbxClipboardOffer.TryPromise(window.Handle, copiedHere ? own : null, true, onlyOver))
        {
            promisedAt = Clock.ElapsedMilliseconds;
        }
        else
        {
            promiseAt = Clock.ElapsedMilliseconds + LockedMs;
            promiseOnlyOver = onlyOver;
        }
        Schedule();
    }

    private static void Schedule()
    {
        long next = Math.Min(promiseAt, readAt);
        if (next == Never)
        {
            window.StopTimer();
        }
        else
        {
            window.StartTimer((int)Math.Max(1, next - Clock.ElapsedMilliseconds));
        }
    }

    private static void Due()
    {
        long now = Clock.ElapsedMilliseconds;
        if (readAt <= now)
        {
            Changed();
        }
        if (promiseAt <= now)
        {
            Promise(promiseOnlyOver);
        }
        Schedule();
    }

    /// <summary>The clipboard changed: a copy made here goes to the PC, and its text becomes a promise too.</summary>
    private static void Changed()
    {
        readAt = Never;
        if (SbxClipboardOffer.IsOurs(window.Handle))
        {
            return;
        }
        // A copy made here is newer than a promise that was still waiting for the clipboard.
        promiseAt = Never;
        string text;
        SbxOwnCopy taken = null;
        if (toSandbox && Connected())
        {
            bool locked;
            taken = SbxClipboardOffer.TakeOver(window.Handle, maxBytes, out locked);
            if (locked)
            {
                ReadLater();
                return;
            }
        }
        if (taken != null)
        {
            text = taken.Text;
            promisedAt = Clock.ElapsedMilliseconds;
        }
        else
        {
            try
            {
                bool tooBig;
                text = SbxClipboardText.Read(maxBytes, out tooBig);
            }
            catch (Win32Exception)
            {
                ReadLater();
                return;
            }
        }
        lockedReads = 0;
        quickReads = 0;
        quietUntil = -1;
        own = taken;
        copiedHere = true;
        Tell(text);
    }

    private static void Tell(string text)
    {
        ToPeer(toPc && text != null ? "copy " + epoch + " " + SbxClipboardText.Encode(text) : "other " + epoch);
    }

    private static void ReadLater()
    {
        lockedReads++;
        if (lockedReads < LockedReadAttempts)
        {
            readAt = Clock.ElapsedMilliseconds + LockedMs;
        }
        else
        {
            lockedReads = 0;
            own = null;
            copiedHere = true;
            Tell(null);
        }
        Schedule();
    }

    /// <summary>A program pastes: ask the PC what is newest, wait for the answer, hand it over (or nothing).</summary>
    private static void Render(uint format)
    {
        long started = Clock.ElapsedMilliseconds;
        if (started < quietUntil)
        {
            return;
        }
        // Renewing the promise is a change too, so a program that reads at every change would read for ever: after a few
        // such reads it gets nothing, and the promise stays as it is. Old text is never left there for it.
        quickReads = started - promisedAt < ReaderMs ? quickReads + 1 : 0;
        if (quickReads > ReaderReads)
        {
            return;
        }
        string got = Ask();
        if (got == null)
        {
            quietUntil = Clock.ElapsedMilliseconds + QuietMs;
            return;
        }
        string[] parts = got.Split(' ');
        string text = null;
        SbxOwnCopy from = null;
        if ((parts[0] == "yours" || parts[0] == "away") && own != null)
        {
            text = own.Text;
            from = own;
        }
        else if (parts[0] == "text" && parts.Length == 3)
        {
            text = SbxClipboardText.Decode(parts[2], maxBytes);
        }
        if (text == null || !SbxClipboardOffer.Render(format, text, from))
        {
            return;
        }
        // Windows keeps what was handed over, so it would answer the next paste: the promise is renewed as soon as the
        // program closes the clipboard. Until then (10 ms or more: a timer) another paste gets the same text again, also
        // when the PC has a newer copy: Windows does not ask for a format it already has.
        promiseOnlyOver = true;
        promiseAt = Clock.ElapsedMilliseconds + 1;
        Schedule();
    }

    private static string Ask()
    {
        lock (AnswerLock)
        {
            asked = asked >= 4000000000 ? 1 : asked + 1;
            answer = null;
        }
        if (!ToPeer("ask " + asked.ToString(CultureInfo.InvariantCulture)))
        {
            return WithoutPc();
        }
        long end = Clock.ElapsedMilliseconds + AnswerMs;
        string got;
        lock (AnswerLock)
        {
            while (answer == null)
            {
                long left = end - Clock.ElapsedMilliseconds;
                if (left <= 0 || !Connected())
                {
                    break;
                }
                Monitor.Wait(AnswerLock, (int)left);
            }
            got = answer;
            answer = null;
        }
        if (got != null)
        {
            return got;
        }
        if (!Connected())
        {
            return WithoutPc();
        }
        Say("stat late");
        return null;
    }

    /// <summary>No PC to ask: copy and paste inside the sandbox goes on, and the PC's text is not there.</summary>
    private static string WithoutPc()
    {
        if (copiedHere && own != null)
        {
            return "yours";
        }
        Say("stat nolink");
        return null;
    }

    private static int Usage()
    {
        Console.Error.WriteLine("Usage: ClipboardBridge serve --max-bytes N --sides both|toPc|toSandbox --listen any|loopback --port N | watch --parent PID");
        return ExitUsage;
    }

    private static int Serve(bool anyAddress, int port)
    {
        string first = Console.In.ReadLine();
        if (first == null || !first.StartsWith("token ", StringComparison.Ordinal) || first.Trim().Length < 6 + MinTokenChars)
        {
            return Usage();
        }
        string token = first.Substring(6).Trim();
        try
        {
            using (SbxMessageWindow made = new SbxMessageWindow())
            {
                window = made;
                queue = new SbxLineQueue(made.Wake);
                made.ClipboardChanged = Changed;
                made.RenderFormat = Render;
                made.Woken = Drain;
                made.Tick = Due;
                made.ListenToClipboard();
                SbxLineLink.Listen(anyAddress, port, token, OnLink);
                Thread reader = new Thread(ReadStdin);
                reader.IsBackground = true;
                reader.Start();
                Say("ready");
                made.Run(IntPtr.Zero);
            }
        }
        catch (Win32Exception)
        {
            // Also a SocketException: the port is taken.
            return ExitFailure;
        }
        return 0;
    }

    public static int Main(string[] args)
    {
        uint parentPid;
        if (args.Length == 3 && args[0] == "watch" && args[1] == "--parent"
            && uint.TryParse(args[2], NumberStyles.None, CultureInfo.InvariantCulture, out parentPid))
        {
            return SbxClipboardWatch.Run(parentPid);
        }
        int port;
        if (args.Length != 9 || args[0] != "serve" || args[1] != "--max-bytes" || args[3] != "--sides" || args[5] != "--listen" || args[7] != "--port"
            || !int.TryParse(args[2], NumberStyles.None, CultureInfo.InvariantCulture, out maxBytes)
            || maxBytes < 1 || maxBytes > MaxBytesLimit
            || (args[4] != "both" && args[4] != "toPc" && args[4] != "toSandbox")
            || (args[6] != "any" && args[6] != "loopback")
            || !int.TryParse(args[8], NumberStyles.None, CultureInfo.InvariantCulture, out port) || port < 1 || port > 65535)
        {
            return Usage();
        }
        toPc = args[4] != "toSandbox";
        toSandbox = args[4] != "toPc";
        return Serve(args[6] == "any", port);
    }
}
