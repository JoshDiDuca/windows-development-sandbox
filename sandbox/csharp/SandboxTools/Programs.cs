// The programs: which started and ended in the last minute (a ring, on a thread of its own), and on request a snapshot
// of every one with what its threads wait for. Command lines are blanked of credentials. No WMI, no counters. C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

sealed class Programs
{
    private const int EveryMs = 1000;
    private const int KeepSeconds = 60;
    private const int MaxRecent = 600;
    private const int MaxCommand = 200;
    private const int MaxSnapshot = 700;
    private const int MaxLine = 500;
    private const int ThreadEveryRounds = 5;
    private const uint QueryLimited = 0x1000;
    private const int CommandLineClass = 60;

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool EnumProcesses([Out] int[] ids, int bytes, out int used);

    [DllImport("kernel32.dll")]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int id);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process, int infoClass, IntPtr buffer, int length, out int returned);

    private readonly object gate = new object();
    private readonly Queue<KeyValuePair<long, string>> recent = new Queue<KeyValuePair<long, string>>();
    private readonly Dictionary<int, string> known = new Dictionary<int, string>();
    private readonly Action<string> say;
    private List<string> snapshot = new List<string>();
    private int snapshots;
    private bool live;
    private bool taking;
    private long lastRound;
    private Dictionary<string, int> threads = new Dictionary<string, int>();

    public Programs(Action<string> say)
    {
        this.say = say;
        Start(Watch);
    }

    public int Count { get; private set; }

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

    /// <summary>Every program now, then what started or ended in the last minute. On a thread of its own.</summary>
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
            Keep("snapshot: " + all.Length + " programs, with what their threads are doing");
            foreach (Process process in all)
            {
                using (process)
                {
                    try
                    {
                        Keep("  " + process.Id + " " + process.ProcessName + Started(process) + " [" + Waits(process) + "] " + CommandOf(process.Id));
                    }
                    catch (Exception)
                    {
                        // It ended while being read.
                    }
                }
            }
            List<string> before;
            lock (gate)
            {
                before = recent.Select(r => r.Value).ToList();
            }
            Keep("programs started (+) or ended (-) in the last " + KeepSeconds + " s:");
            foreach (string line in before)
            {
                Keep("  " + line);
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

    private static string CommandOf(int id)
    {
        IntPtr process = OpenProcess(QueryLimited, false, id);
        if (process == IntPtr.Zero)
        {
            return "";
        }
        IntPtr buffer = Marshal.AllocHGlobal(65536);
        try
        {
            int returned;
            if (NtQueryInformationProcess(process, CommandLineClass, buffer, 65536, out returned) != 0)
            {
                return "";
            }
            // A UNICODE_STRING: length in bytes, then (pointer-aligned) the address of the text.
            int length = (ushort)Marshal.ReadInt16(buffer);
            string text = Marshal.PtrToStringUni(Marshal.ReadIntPtr(buffer, IntPtr.Size), length / 2);
            string safe = Redact.CommandLine(text.Replace('\r', ' ').Replace('\n', ' '));
            return safe.Length > MaxCommand ? safe.Substring(0, MaxCommand) + "..." : safe;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
            CloseHandle(process);
        }
    }

    private static string NameOf(int id)
    {
        IntPtr process = OpenProcess(QueryLimited, false, id);
        if (process == IntPtr.Zero)
        {
            return "?";
        }
        try
        {
            StringBuilder path = new StringBuilder(1024);
            int size = path.Capacity;
            return QueryFullProcessImageName(process, 0, path, ref size) ? Path.GetFileName(path.ToString()) : "?";
        }
        finally
        {
            CloseHandle(process);
        }
    }

    private void Watch()
    {
        int[] ids = new int[8192];
        bool first = true;
        int round = 0;
        while (true)
        {
            try
            {
                Round(ids, first);
                first = false;
                if (round++ % ThreadEveryRounds == 0)
                {
                    CountThreads();
                }
            }
            catch (Exception e)
            {
                say("programs could not be listed: " + e.Message);
            }
            Thread.Sleep(EveryMs);
        }
    }

    private void Round(int[] ids, bool first)
    {
        int used;
        if (!EnumProcesses(ids, ids.Length * 4, out used))
        {
            return;
        }
        HashSet<int> now = new HashSet<int>(ids.Take(used / 4));
        string time = DateTime.Now.ToString("HH:mm:ss", CultureInfo.InvariantCulture);
        List<string> changes = new List<string>();
        foreach (int id in now)
        {
            if (known.ContainsKey(id))
            {
                continue;
            }
            string name = NameOf(id);
            known[id] = name;
            if (!first)
            {
                changes.Add(time + " + " + id + " " + name + " " + CommandOf(id));
            }
        }
        foreach (int id in known.Keys.Where(k => !now.Contains(k)).ToList())
        {
            changes.Add(time + " - " + id + " " + known[id]);
            known.Remove(id);
        }
        bool tell;
        long clock = Recorder.Clock.ElapsedMilliseconds;
        lock (gate)
        {
            Count = now.Count;
            lastRound = clock;
            tell = live;
            foreach (string change in changes)
            {
                recent.Enqueue(new KeyValuePair<long, string>(clock, change));
            }
            while (recent.Count > 0 && (recent.Count > MaxRecent || clock - recent.Peek().Key > KeepSeconds * 1000))
            {
                recent.Dequeue();
            }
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
