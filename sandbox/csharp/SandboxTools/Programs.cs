// The programs: which started and ended (ProgramTable, looked at every second on a thread of its own), and on request a
// snapshot of every one with what its threads wait for. No WMI, no counters. C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Threading;

sealed class Programs
{
    private const int EveryMs = 1000;
    private const int MaxSnapshot = 700;
    private const int MaxLine = 500;
    private const int ThreadEveryRounds = 5;

    private readonly object gate = new object();
    private readonly ProgramTable table;
    private readonly Action<string> say;
    private List<string> snapshot = new List<string>();
    private int snapshots;
    private bool live;
    private bool taking;
    private long lastRound;
    private Dictionary<string, int> threads = new Dictionary<string, int>();

    public Programs(Action<string> say, Func<int, string> readCommand)
    {
        this.say = say;
        table = new ProgramTable(readCommand);
        Start(Watch);
    }

    public int Count
    {
        get { return table.Count; }
    }

    /// <summary>The starts and ends of the last 200 seconds, for the PC, most important first.</summary>
    public List<KeyValuePair<long, object>> Offered()
    {
        return table.Offered();
    }

    /// <summary>How long ago the watching thread last got round.</summary>
    public long Age
    {
        get { lock (gate) { return Recorder.Clock.ElapsedMilliseconds - lastRound; } }
    }

    /// <summary>All threads by what they wait for (or their state), counted every 5 s.</summary>
    public Dictionary<string, int> Threads
    {
        get { lock (gate) { return new Dictionary<string, int>(threads); } }
    }

    /// <summary>While on, every start and end is also written into the record.</summary>
    public bool Live
    {
        set { lock (gate) { live = value; } }
    }

    public int SnapshotNumber
    {
        get { lock (gate) { return snapshots; } }
    }

    public List<string> Snapshot()
    {
        lock (gate)
        {
            return new List<string>(snapshot);
        }
    }

    /// <summary>Every program now, on a thread of its own. Starts and ends travel separately (Offered).</summary>
    public void TakeSnapshot()
    {
        lock (gate)
        {
            if (taking)
            {
                return;
            }
            taking = true;
            snapshots++;
            snapshot = new List<string>();
        }
        Start(Take);
    }

    private static void Start(ThreadStart work)
    {
        Thread thread = new Thread(work);
        thread.IsBackground = true;
        thread.Start();
    }

    private void Keep(string line)
    {
        // The PC rejects an answer with a longer line.
        if (line.Length > MaxLine)
        {
            line = line.Substring(0, MaxLine);
        }
        lock (gate)
        {
            if (snapshot.Count < MaxSnapshot)
            {
                snapshot.Add(line);
            }
        }
        say(line);
    }

    private void Take()
    {
        try
        {
            Process[] all = Process.GetProcesses();
            table.NoteWaits(WaitsOf(all));
            Keep("snapshot: " + all.Length + " programs, with what their threads are doing");
            foreach (Process process in all)
            {
                using (process)
                {
                    try
                    {
                        Keep("  " + process.Id + " " + process.ProcessName + Started(process) + " [" + Waits(process) + "] " + table.CommandOf(process.Id));
                    }
                    catch (Exception)
                    {
                        // It ended while being read.
                    }
                }
            }
            foreach (string line in table.Lines())
            {
                say("  " + line);
            }
        }
        catch (Exception e)
        {
            Keep("snapshot failed: " + e.Message);
        }
        lock (gate)
        {
            taking = false;
        }
    }

    private static string Started(Process process)
    {
        try
        {
            return " since " + process.StartTime.ToString("HH:mm:ss", CultureInfo.InvariantCulture);
        }
        catch (Exception)
        {
            // Protected system processes do not say.
            return "";
        }
    }

    private static void AddWaits(Process process, Dictionary<string, int> waits)
    {
        foreach (ProcessThread thread in process.Threads)
        {
            string key = thread.ThreadState == System.Diagnostics.ThreadState.Wait ? thread.WaitReason.ToString() : thread.ThreadState.ToString();
            int count;
            waits.TryGetValue(key, out count);
            waits[key] = count + 1;
        }
    }

    private void CountThreads()
    {
        Dictionary<string, int> waits = new Dictionary<string, int>();
        foreach (Process process in Process.GetProcesses())
        {
            using (process)
            {
                try
                {
                    AddWaits(process, waits);
                }
                catch (InvalidOperationException)
                {
                    // It ended while being read.
                }
            }
        }
        lock (gate)
        {
            threads = waits;
        }
    }

    private static string Waits(Process process)
    {
        Dictionary<string, int> waits = new Dictionary<string, int>();
        AddWaits(process, waits);
        return string.Join(" ", waits.OrderByDescending(w => w.Value).Select(w => w.Key + "=" + w.Value));
    }

    /// <summary>What each program's threads wait for, from the one list Windows already gave.</summary>
    private static Dictionary<int, string> WaitsOf(Process[] all)
    {
        Dictionary<int, string> found = new Dictionary<int, string>();
        foreach (Process process in all)
        {
            try
            {
                found[process.Id] = Waits(process);
            }
            catch (InvalidOperationException)
            {
                // It ended while being read.
            }
        }
        return found;
    }

    private void Watch()
    {
        int round = 0;
        Pace failed = new Pace();
        while (true)
        {
            try
            {
                Round();
                if (round++ % ThreadEveryRounds == 0)
                {
                    CountThreads();
                }
            }
            catch (Exception e)
            {
                if (failed.Due(e.Message, Recorder.Clock.ElapsedMilliseconds))
                {
                    say("programs could not be listed: " + e.Message);
                }
            }
            Thread.Sleep(EveryMs);
        }
    }

    private void Round()
    {
        List<string> changes = table.Round();
        bool tell;
        lock (gate)
        {
            lastRound = Recorder.Clock.ElapsedMilliseconds;
            tell = live;
        }
        if (tell)
        {
            foreach (string change in changes)
            {
                say(change);
            }
        }
    }
}
