// hygiene.exe: the sandbox's reaper for hung or forgotten programs inside a live agent session, and its disk watchdog.
// Started once by the daemon (outside every job), compiled with the .NET Framework csc.exe (C# 5). Design:
// docs/design/agent-hygiene-2026-12.md (2.2-2.5), rules in HygieneRules.cs, disk in HygieneDisk.cs.
//
//   hygiene --config <file>     scans every scanSeconds (60) until it is stopped. Only reads the job markers of
//                               sessions of kind "agent" (HygieneOs.JobMembers) and ends a process only by rule 1.
//   hygiene --config <file> --scans <n> [--interval-seconds <s>]
//                               the test form: n scans, no single-instance mutex.
//   hygiene --decide <fixture>  prints the rules' verdict for a hand-made process list (tests).
//   hygiene --disk-level <freeGb> <warnGb|off> <cleanGb|off>      prints ok, warn or low (tests).
//   hygiene --protected <path>  prints "protected" or "allowed": may the cleaner touch this path (tests).
//   hygiene --clean-test <folder>   the temp rule over a folder holding hygiene-test-root.txt (tests).
//   hygiene --hold-open <file>  keeps a file open until stdin closes (tests: a folder in use).
// One scan reads one snapshot of the processes; per process of the sessions it reads two counters. No WMI.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

sealed class Log
{
    private const long MaxBytes = 1024 * 1024;
    private readonly string file;

    public Log(string file)
    {
        this.file = file;
    }

    public void Write(string message)
    {
        try
        {
            if (string.IsNullOrEmpty(file))
            {
                return;
            }
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            FileInfo info = new FileInfo(file);
            if (info.Exists && info.Length > MaxBytes)
            {
                string old = file + ".1";
                File.Delete(old);
                File.Move(file, old);
            }
            File.AppendAllText(file, DateTime.Now.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture) + " " + message + Environment.NewLine);
        }
        catch (IOException)
        {
            // Logging never stops the watch.
        }
        catch (UnauthorizedAccessException)
        {
            // Same.
        }
    }
}

sealed class Config
{
    public string JobsDir;
    public string StatusFile;
    public string LogFile;
    public string NoticeFile;
    public double? StrayMinutes;
    public double? NoticeMinutes;
    public double? DiskWarnGb;
    public double? DiskCleanGb;
    public double ScanSeconds = 60;
    /// <summary>Tests only: end strays even when no window can be seen (a service session has none).</summary>
    public bool NoWindowCheck;

    private static double? Number(Dictionary<string, object> map, string key)
    {
        object value;
        if (!map.TryGetValue(key, out value) || value == null)
        {
            return null;
        }
        return Convert.ToDouble(value, CultureInfo.InvariantCulture);
    }

    private static string Text(Dictionary<string, object> map, string key)
    {
        object value;
        return map.TryGetValue(key, out value) && value != null ? Convert.ToString(value, CultureInfo.InvariantCulture) : null;
    }

    public static Config Load(string file)
    {
        Dictionary<string, object> map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(file));
        Config config = new Config();
        config.JobsDir = Text(map, "jobsDir");
        config.StatusFile = Text(map, "statusFile");
        config.LogFile = Text(map, "logFile");
        config.NoticeFile = Text(map, "noticeFile");
        config.StrayMinutes = Number(map, "strayMinutes");
        config.NoticeMinutes = Number(map, "noticeMinutes");
        config.DiskWarnGb = Number(map, "diskWarnGb");
        config.DiskCleanGb = Number(map, "diskCleanGb");
        double? seconds = Number(map, "scanSeconds");
        if (seconds.HasValue && seconds.Value >= 1)
        {
            config.ScanSeconds = seconds.Value;
        }
        object test;
        config.NoWindowCheck = map.TryGetValue("testNoWindowCheck", out test) && test is bool && (bool)test;
        if (string.IsNullOrEmpty(config.JobsDir) || string.IsNullOrEmpty(config.StatusFile))
        {
            throw new InvalidDataException("jobsDir and statusFile are required");
        }
        return config;
    }
}

/// <summary>A session job's marker (ptyhost / JobRun write it, see PtyHost.cs SessionJob.WriteMarker).</summary>
sealed class Marker
{
    public string File;
    public string Job;
    public string Kind;
    public string Session;
    public int RootPid;
    public long RootStart;
}

/// <summary>What was measured last scan for one process (keyed by id and start time: a reused id starts fresh).</summary>
sealed class Track
{
    public long Cpu;
    public ulong Io;
    public long IdleSinceMs;
}

sealed class Scanner
{
    /// <summary>Less than this much CPU (100 ns units: 0.3 s) and I/O in an interval is "idle".</summary>
    private const long IdleCpu = 3000000;
    private const ulong IdleIo = 256 * 1024;
    private const int NoticeCap = 20;
    private const string AgentJobPrefix = "Local\\AgentSandboxSession-";
    private const string TestJobPrefix = "Local\\AgentSandboxAgentsJobTest";

    private readonly Config config;
    private readonly Log log;
    private readonly Stopwatch clock = Stopwatch.StartNew();
    private readonly DiskWatch disk;
    private Dictionary<string, Track> tracks = new Dictionary<string, Track>();
    private long lastMs = -1;
    /// <summary>Programs each session's job had ever started at the last scan, and the shells already reported (rule 3).</summary>
    private Dictionary<string, long> totals = new Dictionary<string, long>();
    private readonly HashSet<string> loopsReported = new HashSet<string>();
    private bool warnedWindows;

    public Scanner(Config config, Log log)
    {
        this.config = config;
        this.log = log;
        disk = new DiskWatch(log, config.DiskWarnGb, config.DiskCleanGb, config.NoticeFile, DateTime.UtcNow);
    }

    private static string Key(int pid, long start)
    {
        return pid + ":" + start;
    }

    private List<Marker> ReadMarkers()
    {
        List<Marker> markers = new List<Marker>();
        if (!Directory.Exists(config.JobsDir))
        {
            return markers;
        }
        JavaScriptSerializer json = new JavaScriptSerializer();
        foreach (string file in Directory.GetFiles(config.JobsDir, "*.json"))
        {
            try
            {
                FileInfo info = new FileInfo(file);
                if (info.Length > 16 * 1024)
                {
                    continue;
                }
                Dictionary<string, object> map = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(file));
                Dictionary<string, object> root = (Dictionary<string, object>)map["root"];
                Marker marker = new Marker();
                marker.File = file;
                marker.Job = Convert.ToString(map["job"], CultureInfo.InvariantCulture);
                marker.Kind = Convert.ToString(map["kind"], CultureInfo.InvariantCulture);
                marker.Session = Convert.ToString(map["session"], CultureInfo.InvariantCulture);
                marker.RootPid = Convert.ToInt32(root["pid"], CultureInfo.InvariantCulture);
                marker.RootStart = Convert.ToInt64(root["start"], CultureInfo.InvariantCulture);
                if (marker.Job.StartsWith(AgentJobPrefix, StringComparison.Ordinal) || marker.Job.StartsWith(TestJobPrefix, StringComparison.Ordinal))
                {
                    markers.Add(marker);
                }
            }
            catch (Exception e)
            {
                if (!(e is IOException) && !(e is UnauthorizedAccessException) && !(e is InvalidOperationException) &&
                    !(e is KeyNotFoundException) && !(e is InvalidCastException) && !(e is FormatException) &&
                    !(e is OverflowException) && !(e is ArgumentException))
                {
                    throw;
                }
                // A marker that is half written or not ours is skipped; ptyhost writes it aside and moves it.
            }
        }
        return markers;
    }

    /// <summary>One scan. Returns nothing: the status file is written here.</summary>
    public void Tick()
    {
        long now = clock.ElapsedMilliseconds;
        bool reliable = lastMs >= 0 && now - lastMs <= (long)(config.ScanSeconds * 3000);
        long lastScanMs = lastMs;
        lastMs = now;
        List<Dictionary<string, object>> sessions = new List<Dictionary<string, object>>();
        Dictionary<string, Track> next = new Dictionary<string, Track>();
        Dictionary<string, long> nextTotals = new Dictionary<string, long>();
        List<Marker> markers = ReadMarkers();
        Dictionary<int, Entry> snapshot = null;
        foreach (Marker marker in markers)
        {
            if (marker.Kind != "agent")
            {
                continue;
            }
            int error;
            long total;
            List<int> members = Os.JobMembers(marker.Job, out error, out total);
            if (members == null)
            {
                if (error == Os.ErrorFileNotFound || error == Os.ErrorPathNotFound)
                {
                    // The job is gone: the marker is stale.
                    TryDelete(marker.File);
                }
                continue;
            }
            if (snapshot == null)
            {
                snapshot = Os.Snapshot();
                if (snapshot == null)
                {
                    break;
                }
            }
            double startsPerMinute = 0;
            long before;
            if (reliable && total >= 0 && totals.TryGetValue(marker.Job, out before) && total >= before)
            {
                startsPerMinute = (total - before) / ((now - lastScanMs) / 60000.0);
            }
            if (total >= 0)
            {
                nextTotals[marker.Job] = total;
            }
            Dictionary<string, object> session = Session(marker, members, snapshot, next, now, reliable, startsPerMinute);
            if (session != null)
            {
                sessions.Add(session);
            }
        }
        tracks = next;
        totals = nextTotals;
        Dictionary<string, object> status = new Dictionary<string, object>();
        status["updatedAt"] = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture);
        status["disk"] = disk.Tick(DateTime.UtcNow);
        status["sessions"] = sessions;
        try
        {
            Os.WriteAtomic(config.StatusFile, new JavaScriptSerializer().Serialize(status));
        }
        catch (IOException e)
        {
            log.Write("the status file could not be written (" + e.Message + ")");
        }
        catch (UnauthorizedAccessException e)
        {
            log.Write("the status file could not be written (" + e.Message + ")");
        }
        catch (System.ComponentModel.Win32Exception e)
        {
            log.Write("the status file could not be written (" + e.Message + ")");
        }
        SetNoticeFlag(status);
    }

    /// <summary>
    /// notice.due beside the status file: present while there is something for the agents' post-tool hook to say (a disk
    /// warning or a program idle for the notice time). The hook command runs AgentNotice.exe only when it exists, so a
    /// Bash call costs no .NET start in the common case. AgentNotice deletes it once it has shown the messages.
    /// </summary>
    private void SetNoticeFlag(Dictionary<string, object> status)
    {
        bool due = false;
        try
        {
            Dictionary<string, object> disk = status["disk"] as Dictionary<string, object>;
            object level;
            if (disk != null && disk.TryGetValue("level", out level) && level is string && (string)level != "ok")
            {
                due = true;
            }
            foreach (Dictionary<string, object> s in (List<Dictionary<string, object>>)status["sessions"])
            {
                System.Collections.ICollection idle = s["idle"] as System.Collections.ICollection;
                if (idle != null && idle.Count > 0)
                {
                    due = true;
                }
            }
            string flag = Path.Combine(Path.GetDirectoryName(config.StatusFile), "notice.due");
            if (due && !File.Exists(flag))
            {
                File.WriteAllText(flag, "1");
            }
            else if (!due && File.Exists(flag))
            {
                File.Delete(flag);
            }
        }
        catch (Exception e)
        {
            // The flag is an optimisation only; without it the hook just stays quiet.
            log.Write("the notice flag could not be updated (" + e.Message + ")");
        }
    }

    private static void TryDelete(string file)
    {
        try
        {
            File.Delete(file);
        }
        catch (IOException)
        {
            // Removed next scan.
        }
        catch (UnauthorizedAccessException)
        {
            // Same.
        }
    }

    private Dictionary<string, object> Session(Marker marker, List<int> members, Dictionary<int, Entry> snapshot, Dictionary<string, Track> next, long now, bool reliable, double startsPerMinute)
    {
        long fileTimeNow = DateTime.UtcNow.ToFileTimeUtc();
        List<Proc> procs = new List<Proc>();
        Dictionary<int, long> starts = new Dictionary<int, long>();
        Proc root = null;
        double minimum = Math.Min(config.StrayMinutes.HasValue ? config.StrayMinutes.Value : double.MaxValue, config.NoticeMinutes.HasValue ? config.NoticeMinutes.Value : double.MaxValue);
        bool candidate = false;
        foreach (int pid in members)
        {
            Entry entry;
            Usage usage = Os.Read(pid);
            if (usage == null || !snapshot.TryGetValue(pid, out entry))
            {
                continue;
            }
            string key = Key(pid, usage.Start);
            Track old;
            Track track = new Track();
            track.Cpu = usage.Cpu;
            track.Io = usage.Io;
            Proc p = new Proc();
            p.Pid = pid;
            p.Parent = entry.Parent;
            p.Start = usage.Start;
            p.Name = entry.Name;
            p.AgeMinutes = (fileTimeNow - usage.Start) / 600000000.0;
            if (tracks.TryGetValue(key, out old) && reliable)
            {
                bool idle = usage.Cpu - old.Cpu < IdleCpu && usage.Io - old.Io < IdleIo;
                track.IdleSinceMs = idle ? old.IdleSinceMs : now;
                p.Known = true;
                p.IdleNow = idle;
            }
            else
            {
                track.IdleSinceMs = tracks.TryGetValue(key, out old) && reliable ? old.IdleSinceMs : now;
            }
            p.IdleMinutes = (now - track.IdleSinceMs) / 60000.0;
            p.IsRoot = pid == marker.RootPid && usage.Start == marker.RootStart;
            if (p.IsRoot)
            {
                root = p;
            }
            if (p.Known && p.IdleNow && p.IdleMinutes >= minimum)
            {
                candidate = true;
            }
            if (startsPerMinute >= Reaper.LoopStartsPerMinute && p.AgeMinutes >= Reaper.LoopMinutes)
            {
                candidate = true;
            }
            next[key] = track;
            starts[pid] = usage.Start;
            procs.Add(p);
        }
        // Without the agent itself there is nothing to judge a program against: leave everything alone.
        if (root == null)
        {
            return null;
        }
        Dictionary<string, object> result = new Dictionary<string, object>();
        result["job"] = marker.Job;
        result["session"] = marker.Session;
        result["kind"] = "agent";
        List<Dictionary<string, object>> idleList = new List<Dictionary<string, object>>();
        result["idle"] = idleList;
        if (!candidate)
        {
            return result;
        }
        HashSet<int> listeners = Os.Listeners();
        HashSet<int> windows = Os.WindowOwners();
        if (listeners == null || (windows == null && !config.NoWindowCheck))
        {
            if (!warnedWindows)
            {
                warnedWindows = true;
                log.Write("cannot list sockets or windows: leaving every program alone");
            }
            return result;
        }
        foreach (Proc p in procs)
        {
            p.Listener = listeners.Contains(p.Pid);
            p.Window = windows != null && windows.Contains(p.Pid);
        }
        Policy policy = new Policy();
        policy.StrayMinutes = config.StrayMinutes;
        policy.NoticeMinutes = config.NoticeMinutes;
        policy.StartsPerMinute = startsPerMinute;
        policy.ScanMinutes = config.ScanSeconds / 60.0;
        Dictionary<int, string> commands = new Dictionary<int, string>();
        Func<Proc, string> commandOf = delegate(Proc p)
        {
            string text;
            if (!commands.TryGetValue(p.Pid, out text))
            {
                text = Os.CommandLine(p.Pid);
                commands[p.Pid] = text;
            }
            return text;
        };
        Func<Proc, bool> isOrphan = delegate(Proc p)
        {
            Entry parent;
            if (!snapshot.TryGetValue(p.Parent, out parent))
            {
                return true;
            }
            long parentStart;
            if (!starts.TryGetValue(p.Parent, out parentStart))
            {
                parentStart = Os.StartOf(p.Parent);
            }
            // An unreadable parent counts as alive: in doubt, nothing ends.
            return parentStart != 0 && parentStart > p.Start;
        };
        foreach (Verdict verdict in Reaper.Decide(procs, root, policy, isOrphan, commandOf, delegate(Proc p) { return Os.IsDebugged(p.Pid); }))
        {
            Proc p = verdict.Proc;
            if (verdict.Kill)
            {
                string line = p.Name + " (pid " + p.Pid + ", session " + marker.Session + ", " + verdict.Reason + "): " + commandOf(p);
                if (Os.Terminate(p.Pid, p.Start, marker.Job))
                {
                    log.Write("ended stray " + line);
                }
                else
                {
                    log.Write("could not end stray " + line);
                }
            }
            else if (idleList.Count < NoticeCap)
            {
                if (verdict.Loop && loopsReported.Add(Key(p.Pid, p.Start)))
                {
                    log.Write("notice: " + p.Name + " (pid " + p.Pid + ", session " + marker.Session + ") is a " + verdict.Reason + ": " + commandOf(p));
                }
                Dictionary<string, object> row = new Dictionary<string, object>();
                row["pid"] = p.Pid;
                row["start"] = p.Start.ToString(CultureInfo.InvariantCulture);
                row["name"] = p.Name;
                row["minutes"] = (int)Math.Floor(p.IdleMinutes);
                row["command"] = commandOf(p);
                idleList.Add(row);
            }
        }
        return result;
    }
}

static class Hygiene
{
    private const string MutexName = "Local\\AgentSandboxHygiene";

    private static double? Parse(string text)
    {
        return text == "off" ? (double?)null : double.Parse(text, CultureInfo.InvariantCulture);
    }

    private static string ArgAfter(string[] args, string flag)
    {
        int at = Array.IndexOf(args, flag);
        return at >= 0 && at + 1 < args.Length ? args[at + 1] : null;
    }

    private static int Decide(string file)
    {
        Dictionary<string, object> map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(file));
        Policy policy = new Policy();
        object value;
        policy.StrayMinutes = map.TryGetValue("strayMinutes", out value) && value != null ? (double?)Convert.ToDouble(value, CultureInfo.InvariantCulture) : null;
        policy.NoticeMinutes = map.TryGetValue("noticeMinutes", out value) && value != null ? (double?)Convert.ToDouble(value, CultureInfo.InvariantCulture) : null;
        policy.StartsPerMinute = map.TryGetValue("startsPerMinute", out value) && value != null ? Convert.ToDouble(value, CultureInfo.InvariantCulture) : 0;
        List<Proc> procs = new List<Proc>();
        Dictionary<int, bool> orphans = new Dictionary<int, bool>();
        Dictionary<int, bool> debugged = new Dictionary<int, bool>();
        Dictionary<int, string> commands = new Dictionary<int, string>();
        Proc root = null;
        foreach (object item in (System.Collections.ArrayList)map["processes"])
        {
            Dictionary<string, object> row = (Dictionary<string, object>)item;
            Proc p = new Proc();
            p.Pid = Convert.ToInt32(row["pid"], CultureInfo.InvariantCulture);
            p.Parent = row.ContainsKey("parent") ? Convert.ToInt32(row["parent"], CultureInfo.InvariantCulture) : 0;
            p.Name = Convert.ToString(row["name"], CultureInfo.InvariantCulture);
            p.AgeMinutes = Convert.ToDouble(row["ageMinutes"], CultureInfo.InvariantCulture);
            p.Start = -(long)(p.AgeMinutes * 600000000.0);
            p.Known = !row.ContainsKey("known") || (bool)row["known"];
            p.IdleNow = !row.ContainsKey("idleNow") || (bool)row["idleNow"];
            p.IdleMinutes = row.ContainsKey("idleMinutes") ? Convert.ToDouble(row["idleMinutes"], CultureInfo.InvariantCulture) : 0;
            p.Listener = row.ContainsKey("listener") && (bool)row["listener"];
            p.Window = row.ContainsKey("window") && (bool)row["window"];
            p.IsRoot = row.ContainsKey("root") && (bool)row["root"];
            debugged[p.Pid] = row.ContainsKey("debugged") && (bool)row["debugged"];
            orphans[p.Pid] = row.ContainsKey("orphan") && (bool)row["orphan"];
            commands[p.Pid] = row.ContainsKey("command") ? Convert.ToString(row["command"], CultureInfo.InvariantCulture) : "";
            if (p.IsRoot)
            {
                root = p;
            }
            procs.Add(p);
        }
        List<Verdict> verdicts = Reaper.Decide(procs, root, policy, delegate(Proc p) { return orphans[p.Pid]; }, delegate(Proc p) { return commands[p.Pid]; }, delegate(Proc p) { return debugged[p.Pid]; });
        verdicts.Sort(delegate(Verdict a, Verdict b) { return a.Proc.Pid.CompareTo(b.Proc.Pid); });
        foreach (Verdict v in verdicts)
        {
            Console.WriteLine((v.Kill ? "kill " : v.Loop ? "loop " : "tell ") + v.Proc.Pid + " " + v.Reason);
        }
        return 0;
    }

    private static int CleanTest(string folder)
    {
        if (!File.Exists(Path.Combine(folder, "hygiene-test-root.txt")))
        {
            Console.Error.WriteLine("hygiene: not a test folder");
            return 2;
        }
        List<string> kept = new List<string>();
        Cleaner cleaner = new Cleaner(new Log(null), 0);
        foreach (Cleaned c in cleaner.RunTemp(folder, DateTime.UtcNow, kept))
        {
            Console.WriteLine("CLEANED " + Path.GetFileName(c.Path));
        }
        foreach (string k in kept)
        {
            Console.WriteLine("KEPT " + k);
        }
        return 0;
    }

    private static int Watch(string[] args)
    {
        Config config = Config.Load(ArgAfter(args, "--config"));
        string scans = ArgAfter(args, "--scans");
        string interval = ArgAfter(args, "--interval-seconds");
        if (interval != null)
        {
            config.ScanSeconds = double.Parse(interval, CultureInfo.InvariantCulture);
        }
        Mutex only = null;
        if (scans == null)
        {
            bool created;
            only = new Mutex(true, MutexName, out created);
            if (!created)
            {
                return 0;
            }
        }
        try
        {
            Os.BackgroundPriority();
            Log log = new Log(config.LogFile);
            Scanner scanner = new Scanner(config, log);
            int remaining = scans == null ? -1 : int.Parse(scans, CultureInfo.InvariantCulture);
            while (remaining != 0)
            {
                try
                {
                    scanner.Tick();
                }
                catch (Exception e)
                {
                    // A scan that fails (a process vanished mid-read, a odd file) must not end the watch.
                    log.Write("scan failed (continuing): " + e.GetType().Name + ": " + e.Message);
                }
                if (remaining > 0)
                {
                    remaining--;
                }
                if (remaining != 0)
                {
                    Thread.Sleep((int)(config.ScanSeconds * 1000));
                }
            }
            return 0;
        }
        finally
        {
            if (only != null)
            {
                only.ReleaseMutex();
                only.Dispose();
            }
        }
    }

    static int Main(string[] args)
    {
        try
        {
            if (args.Length >= 2 && args[0] == "--decide")
            {
                return Decide(args[1]);
            }
            if (args.Length >= 4 && args[0] == "--disk-level")
            {
                Console.WriteLine(DiskWatch.LevelOf(double.Parse(args[1], CultureInfo.InvariantCulture), Parse(args[2]), Parse(args[3])));
                return 0;
            }
            if (args.Length >= 2 && args[0] == "--protected")
            {
                Console.WriteLine(Cleaner.IsProtected(args[1]) ? "protected" : "allowed");
                return 0;
            }
            if (args.Length >= 2 && args[0] == "--clean-test")
            {
                return CleanTest(args[1]);
            }
            if (args.Length >= 2 && args[0] == "--hold-open")
            {
                // Tests: keeps one file open without share-delete (a program using a folder) until stdin closes.
                using (FileStream held = new FileStream(args[1], FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    Console.WriteLine("held");
                    Console.In.ReadToEnd();
                    return held.CanRead ? 0 : 1;
                }
            }
            if (ArgAfter(args, "--config") != null)
            {
                return Watch(args);
            }
            Console.Error.WriteLine("usage: hygiene --config <file> [--scans <n>] [--interval-seconds <s>]");
            return 2;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("hygiene: " + e.Message);
            return 1;
        }
    }
}
