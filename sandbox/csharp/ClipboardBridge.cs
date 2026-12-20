// The clipboard bridge's guest helper: ClipboardBridge serve --max-bytes N. Protocol v2, one line each way. stdin: "get ID", "set ID BASE64" (BASE64 = UTF-8 text; ID = 1-10 decimal digits, a line with a bad id or an unknown verb is ignored). stdout: "ready", "got ID BASE64", "none ID", "too-big ID", "ok ID", "fail ID", and when the clipboard changes by someone else's copy "changed BASE64" (text) or "changed-other" (no text, too big). Event-driven: a clipboard listener window, no polling. Also `ClipboardBridge watch --parent PID`: prints "changed" per change the bridge did not make, until PID ends (the terminal viewer's Ctrl+C guard; SbxClipboardWatch.Run). Compiled with ClipboardText.cs, ClipboardEvents.cs and ClipboardWatch.cs. Exit 0 when stdin closes, 2 on a usage error. C# 5.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.Threading;

public static class SbxClipboardBridge
{
    private const int MaxBytesLimit = 4194304;
    private const int ReadAttempts = 5;
    private const int RetryMs = 100;
    private const int ExitUsage = 2;
    private const int ExitFailure = 3;

    private static readonly object QueueLock = new object();
    private static readonly Queue<string> Commands = new Queue<string>();
    private static bool stdinClosed;
    private static SbxMessageWindow window;
    private static int maxBytes;
    private static int retries;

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

    /// <summary>A clipboard change: report someone's copy (the bridge's own writes carry the marker and are not reported).</summary>
    private static void Report()
    {
        try
        {
            bool tooBig;
            bool marked;
            string text = SbxClipboardText.ReadChange(maxBytes, out tooBig, out marked);
            retries = 0;
            if (marked)
            {
                return;
            }
            Say(text == null ? "changed-other" : "changed " + SbxClipboardText.Encode(text));
        }
        catch (Win32Exception)
        {
            retries++;
            if (retries < ReadAttempts)
            {
                window.StartTimer(RetryMs);
            }
            else
            {
                retries = 0;
                Say("changed-other");
            }
        }
    }

    private static void Retry()
    {
        window.StopTimer();
        Report();
    }

    public static int Main(string[] args)
    {
        uint parentPid;
        if (args.Length == 3 && args[0] == "watch" && args[1] == "--parent"
            && uint.TryParse(args[2], NumberStyles.None, CultureInfo.InvariantCulture, out parentPid))
        {
            return SbxClipboardWatch.Run(parentPid);
        }
        if (args.Length != 3 || args[0] != "serve" || args[1] != "--max-bytes"
            || !int.TryParse(args[2], NumberStyles.None, CultureInfo.InvariantCulture, out maxBytes)
            || maxBytes < 1 || maxBytes > MaxBytesLimit)
        {
            Console.Error.WriteLine("Usage: ClipboardBridge serve --max-bytes N | watch --parent PID");
            return ExitUsage;
        }
        try
        {
            using (SbxMessageWindow made = new SbxMessageWindow())
            {
                window = made;
                made.ClipboardChanged = Report;
                made.Woken = Drain;
                made.Tick = Retry;
                made.ListenToClipboard();
                Thread reader = new Thread(ReadStdin);
                reader.IsBackground = true;
                reader.Start();
                Say("ready");
                made.Run(IntPtr.Zero);
            }
        }
        catch (Win32Exception)
        {
            return ExitFailure;
        }
        return 0;
    }
}
