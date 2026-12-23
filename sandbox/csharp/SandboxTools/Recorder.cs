// The sandbox's flight recorder (SandboxTools memory-log): the one sampler. Every second it looks at the heartbeats,
// which run on threads of their own; it never touches a mapped folder itself. The record is kept in memory, written to
// the sandbox's own disk, mirrored to the data folder by another thread, and offered to the PC (Outside.cs). C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading;

/// <summary>Where one recorder writes and what it probes; tests give their own.</summary>
sealed class RecorderSetup
{
    public string LocalFolder;
    public string DataFolder;
    public string PublishFile;
    public string ViewerFile;
    /// <summary>The boot makes it when the sandbox is ready.</summary>
    public string BootOverFile;
    public string LaunchId = "";
    public string OffReason;
    public IPAddress Bind = IPAddress.Any;
    public bool AddFirewallRule;
    /// <summary>Test seam: see Mirror.</summary>
    public Action BeforeDataWrite;
    /// <summary>Test seam: see ProgramTable.</summary>
    public Func<int, string> ReadCommand;
    public List<KeyValuePair<string, Action<Action<string>>>> Beats = new List<KeyValuePair<string, Action<Action<string>>>>();
}

sealed class Recorder
{
    public static readonly Stopwatch Clock = Stopwatch.StartNew();

    private const int CalmSeconds = 30;
    private const int BusySeconds = 5;
    private const int StuckMs = 5000;
    private const int HeldUpMs = 2500;
    private const int MaxRing = 300;
    private const int MaxLine = 300;
    private const long MaxFileBytes = 1024 * 1024;
    // The snapshot stays in the PC's answer this long after the trouble ended.
    private const int SnapshotOfferMs = 10 * 60 * 1000;

    private readonly RecorderSetup setup;
    private readonly object gate = new object();
    private readonly Queue<KeyValuePair<long, string>> ring = new Queue<KeyValuePair<long, string>>();
    private readonly List<Beat> beats = new List<Beat>();
    private readonly Mirror local;
    private readonly Mirror data;
    private readonly Programs programs;
    private readonly Drivers drivers;
    private readonly Outside outside;
    private string name;
    private long bytes;
    private long lines;
    private long sampled;
    private DateTime sampledAt;
    private long eventEnded;
    private bool inEvent;
    private long viewerRead;
    private readonly Pace waitingPace = new Pace();
    private readonly Pace samplePace = new Pace();
    private readonly Pace failedPace = new Pace();
    private string published;

    public Recorder(RecorderSetup setup)
    {
        this.setup = setup;
        TimeSpan offset = TimeZoneInfo.Local.GetUtcOffset(DateTime.Now);
        string header = "time     | RAM used/total MB | commit used/limit MB | C: free/total MB | heartbeats | programs; biggest (private MB). Local time, UTC"
            + (offset < TimeSpan.Zero ? "-" : "+") + offset.ToString("hh\\:mm", CultureInfo.InvariantCulture);
        local = new Mirror(setup.LocalFolder, header, null);
        data = new Mirror(setup.DataFolder, header, setup.BeforeDataWrite);
        NewName();
        foreach (KeyValuePair<string, Action<Action<string>>> beat in setup.Beats)
        {
            beats.Add(new Beat(beat.Key, beat.Key == "new process" ? 10000 : 1000, beat.Value));
        }
        programs = new Programs(line => Say(line, false), setup.ReadCommand);
        if (setup.OffReason == null)
        {
            drivers = new Drivers(setup.LaunchId, setup.BootOverFile, line => Say(line, false));
            outside = new Outside(setup.Bind, setup.AddFirewallRule, setup.LaunchId, AnswerTo, line => Say(line, true));
        }
        else
        {
            Say("the view from the PC is off: " + setup.OffReason, true);
            Publish(Outside.Off(setup.LaunchId, setup.OffReason));
        }
    }

    public void Run(bool once)
    {
        long lastClock = Clock.ElapsedMilliseconds;
        DateTime lastWall = DateTime.UtcNow;
        long lastCalm = -CalmSeconds * 1000L;
        long wait = once ? Clock.ElapsedMilliseconds + 5000 : 0;
        while (once && Clock.ElapsedMilliseconds < wait && beats.Any(b => b.State().Done == 0))
        {
            Thread.Sleep(20);
        }
        string level = "ok";
        while (true)
        {
            try
            {
                long clock = Clock.ElapsedMilliseconds;
                // Either clock may stand still while the VM is paused: the longer gap counts.
                long gap = Math.Max(clock - lastClock, (long)(DateTime.UtcNow - lastWall).TotalMilliseconds);
                lastClock = clock;
                lastWall = DateTime.UtcNow;
                if (gap > HeldUpMs)
                {
                    Say("the recorder itself was held up " + Seconds(gap) + ": the whole sandbox stopped or had no CPU, not only a folder", true);
                }
                bool trouble = Look(clock);
                if (!trouble)
                {
                    waitingPace.Reset();
                    samplePace.Reset();
                }
                else if (waitingPace.Due(Stuck(), clock))
                {
                    Say("waiting: " + Beating(), true);
                }
                if (clock - lastCalm >= (level == "ok" ? CalmSeconds : BusySeconds) * 1000L)
                {
                    lastCalm = clock;
                    level = Sample(trouble, clock);
                }
                Viewers();
                // As soon as it listens, not at the next calm sample: a freeze early on needs the port on the PC.
                if (published == null && outside != null)
                {
                    Publish(outside.Published());
                }
                lock (gate)
                {
                    sampled = clock;
                    sampledAt = DateTime.UtcNow;
                }
            }
            catch (Exception e)
            {
                if (failedPace.Due(e.Message, Clock.ElapsedMilliseconds))
                {
                    Say("a sample failed: " + e.Message, true);
                }
            }
            if (once)
            {
                local.Flush(5000);
                data.Flush(5000);
                return;
            }
            Thread.Sleep(1000);
        }
    }

    /// <summary>The heartbeats: what answered again, and whether something has been stuck long enough for a snapshot.</summary>
    private bool Look(long clock)
    {
        bool waiting = false;
        bool stuck = false;
        foreach (Beat beat in beats)
        {
            BeatState state = beat.State();
            waiting |= state.PendingMs > Beat.SlowMs;
            stuck |= state.PendingMs > StuckMs;
            foreach (long took in beat.TakeSlow())
            {
                Say(state.Name + " answered again after " + Seconds(took), true);
            }
        }
        if (stuck && !inEvent)
        {
            inEvent = true;
            Say("STUCK: " + Beating() + "; taking a snapshot of every program", true);
            programs.Live = true;
            programs.TakeSnapshot();
        }
        else if (inEvent && !waiting)
        {
            inEvent = false;
            eventEnded = clock;
            programs.Live = false;
            Say("everything answers again", true);
        }
        return waiting;
    }

    /// <summary>What does not answer and in which step, without how long: this changes only when something happens.</summary>
    private string Stuck()
    {
        return string.Join(", ", beats.Select(b => b.State()).Where(s => s.PendingMs > Beat.SlowMs).Select(s => s.Name + " in " + s.Step));
    }

    private string Beating()
    {
        return string.Join(", ", beats.Select(b =>
        {
            BeatState s = b.State();
            if (s.PendingMs > Beat.SlowMs)
            {
                return s.Name + " pending " + Seconds(s.PendingMs) + " in " + s.Step;
            }
            return s.Name + " " + (s.Error == null ? s.LastMs + " ms" : "failed: " + s.Error);
        }));
    }

    private static string Seconds(long ms)
    {
        return (ms / 1000.0).ToString(ms < 10000 ? "0.0" : "0", CultureInfo.InvariantCulture) + " s";
    }

    /// <summary>The memory numbers. In trouble they keep the pace of an unchanged state too.</summary>
    private string Sample(bool trouble, long clock)
    {
        MemoryNumbers memory = MemoryNumbers.Read();
        string level = memory.Level();
        DateTime now = DateTime.Now;
        data.Put(Path.Combine(setup.DataFolder, "memory-pressure.txt"), string.Format(
            CultureInfo.InvariantCulture,
            "{0} {1:yyyy-MM-ddTHH:mm:ss} RAM {2}/{3} MB, commit {4}/{5} MB, C: free {6} MB\r\n",
            level, now, memory.RamUsed, memory.RamTotal, memory.CommitUsed, memory.CommitLimit, memory.DiskFree));
        if (trouble && !samplePace.Due(level, clock))
        {
            return level;
        }
        Process[] processes = Process.GetProcesses();
        Say(string.Format(
            CultureInfo.InvariantCulture,
            "{0}/{1} | {2}/{3} | {4}/{5} | {6} | {7} processes; {8}",
            memory.RamUsed, memory.RamTotal, memory.CommitUsed, memory.CommitLimit, memory.DiskFree, memory.DiskTotal,
            Beating(), processes.Length, MemoryNumbers.Biggest(processes)), true);
        foreach (Process p in processes)
        {
            p.Dispose();
        }
        if (MemoryNumbers.IsLowDisk(memory.DiskFree))
        {
            Say("WARNING: only " + memory.DiskFree + " MB free on C:; a full disk takes the sandbox down. Free space or stop builds.", true);
        }
        if (outside != null)
        {
            Publish(outside.Published());
        }
        return level;
    }

    private void Publish(string content)
    {
        if (content != null && content != published && setup.PublishFile != null)
        {
            published = content;
            data.Put(setup.PublishFile, content);
        }
    }

    /// <summary>ptyhost notes who connected, left and resized in a file on the sandbox's own disk.</summary>
    private void Viewers()
    {
        if (setup.ViewerFile == null || !File.Exists(setup.ViewerFile))
        {
            return;
        }
        using (FileStream stream = new FileStream(setup.ViewerFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            if (stream.Length < viewerRead)
            {
                viewerRead = 0;
            }
            stream.Position = viewerRead;
            byte[] buffer = new byte[(int)Math.Min(stream.Length - viewerRead, 16384)];
            int read = stream.Read(buffer, 0, buffer.Length);
            int end = Array.LastIndexOf(buffer, (byte)'\n', read - 1, read);
            if (end < 0)
            {
                return;
            }
            viewerRead += end + 1;
            foreach (string line in Encoding.UTF8.GetString(buffer, 0, end).Split('\n'))
            {
                Say(line.Trim(), true);
            }
        }
    }

    private void NewName()
    {
        name = "memory-" + DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + ".log";
        bytes = 0;
    }

    /// <summary>One line of the record. forPc: also offered to the PC (a snapshot travels separately).</summary>
    private void Say(string text, bool forPc)
    {
        string line = DateTime.Now.ToString("HH:mm:ss", CultureInfo.InvariantCulture) + " | " + text.Replace('\r', ' ').Replace('\n', ' ');
        string file;
        lock (gate)
        {
            if (bytes >= MaxFileBytes)
            {
                NewName();
            }
            bytes += line.Length + 2;
            file = name;
            if (forPc)
            {
                ring.Enqueue(new KeyValuePair<long, string>(++lines, line.Length > MaxLine ? line.Substring(0, MaxLine) : line));
                while (ring.Count > MaxRing)
                {
                    ring.Dequeue();
                }
            }
            local.Append(file, line);
            data.Append(file, line);
        }
    }

    private string AnswerTo(string type)
    {
        return type == "status" ? Status() : type == "drivers" ? drivers.Json : null;
    }

    /// <summary>The PC's answer, from memory only.</summary>
    private string Status()
    {
        long clock = Clock.ElapsedMilliseconds;
        Dictionary<string, object> status = new Dictionary<string, object>();
        status["v"] = 1;
        status["type"] = "status";
        status["launchId"] = setup.LaunchId;
        status["upSeconds"] = clock / 1000;
        status["clockMs"] = clock;
        status["programsAgeMs"] = programs.Age;
        status["programs"] = programs.Count;
        status["drivers"] = drivers.Number;
        status["threads"] = programs.Threads;
        status["beats"] = beats.Select(b =>
        {
            BeatState s = b.State();
            return new Dictionary<string, object>
            {
                { "name", s.Name }, { "lastMs", s.LastMs }, { "pendingMs", s.PendingMs }, { "step", s.Step }
            };
        }).ToArray();
        // Taken whether offered or not, so the rehearsal at start compiles all of it (Outside.Rehearse).
        int number = programs.SnapshotNumber;
        List<string> snapshot = programs.Snapshot();
        List<KeyValuePair<long, object>> newest;
        bool offer;
        lock (gate)
        {
            status["samplerAgeMs"] = clock - sampled;
            status["tickUtc"] = sampledAt.ToString("HH:mm:ss.fff", CultureInfo.InvariantCulture);
            // The PC has the older ones already, unless it could not ask for long.
            newest = ring.Reverse().Select(l => new KeyValuePair<long, object>(l.Key, new Dictionary<string, object> { { "n", l.Key }, { "text", l.Value } })).ToList();
            offer = inEvent || (eventEnded > 0 && clock - eventEnded < SnapshotOfferMs);
        }
        return AnswerText.Json(status, newest, programs.Offered(), offer ? number : (int?)null, snapshot);
    }
}
