// Hygiene.exe, part 3: the two rules, as a pure function over what the scan saw (no Win32 here, so --decide can test it
// with a fixture). docs/design/agent-hygiene-2026-12.md section 2.2. C# 5.
//   Rule 1 (ends a process): orphan + its whole tree idle for stray minutes + older than that.
//   Rule 2 (only tells): idle for notice minutes, not the agent's own child.
// Never a candidate: the session's root, a process that listens, owns a visible window, a shared server, a console
// host, the hygiene/hook helpers, or anything with such a process below it (or anything still working below it).
using System;
using System.Collections.Generic;

sealed class Proc
{
    public int Pid;
    public int Parent;
    public long Start;
    public string Name;
    public double AgeMinutes;
    /// <summary>Measured over at least one full interval (a first sighting is not).</summary>
    public bool Known;
    /// <summary>Little CPU and I/O in the last interval.</summary>
    public bool IdleNow;
    public double IdleMinutes;
    public bool Listener;
    public bool Window;
    public bool IsRoot;
    public List<Proc> Children = new List<Proc>();
}

sealed class Verdict
{
    public Proc Proc;
    public bool Kill;
    public string Reason;
}

sealed class Policy
{
    /// <summary>Null = rule 1 is off.</summary>
    public double? StrayMinutes;
    /// <summary>Null = rule 2 is off.</summary>
    public double? NoticeMinutes;
}

static class Reaper
{
    /// <summary>Started this long after the agent: a program it launched and waits for (MCP servers, their launchers).</summary>
    public const long LaunchWindow = 120L * 10000000L;
    private static readonly string[] SharedNames =
    {
        "postgres.exe", "pg_ctl.exe", "mysqld.exe", "mariadbd.exe", "redis-server.exe", "mongod.exe", "sccache.exe",
        "sbx-netproxy.exe",
    };
    private static readonly string[] HelperNames = { "hygiene.exe", "agentnotice.exe", "ptyhost.exe", "jobrun.exe", "memgov.exe" };
    private static readonly string[] ConsoleHosts = { "conhost.exe", "openconsole.exe" };

    public static bool IsConsoleHost(Proc p)
    {
        return Array.IndexOf(ConsoleHosts, Lower(p.Name)) >= 0;
    }

    private static string Lower(string text)
    {
        return (text ?? "").ToLowerInvariant();
    }

    /// <summary>Shared servers, the helpers, the agent itself, listeners and programs with a window.</summary>
    private static bool SparedSelf(Proc p, Func<Proc, string> commandOf)
    {
        string name = Lower(p.Name);
        if (p.IsRoot || p.Listener || p.Window || Array.IndexOf(SharedNames, name) >= 0 || Array.IndexOf(HelperNames, name) >= 0)
        {
            return true;
        }
        if (name.StartsWith("ptyhost", StringComparison.Ordinal) || name.StartsWith("sbx-", StringComparison.Ordinal))
        {
            return true;
        }
        if (name == "java.exe")
        {
            return Lower(commandOf(p)).IndexOf("dynamodblocal", StringComparison.Ordinal) >= 0;
        }
        return false;
    }

    private static bool SparedTree(Proc p, Func<Proc, string> commandOf, Dictionary<Proc, bool> memo)
    {
        bool known;
        if (memo.TryGetValue(p, out known))
        {
            return known;
        }
        bool result = SparedSelf(p, commandOf);
        for (int i = 0; !result && i < p.Children.Count; i++)
        {
            result = SparedTree(p.Children[i], commandOf, memo);
        }
        memo[p] = result;
        return result;
    }

    /// <summary>
    /// How long the whole tree below (and including) the process has been idle: the least of its members' idle
    /// minutes; -1 when any member is working or not measured yet. Console hosts do not count.
    /// </summary>
    private static double TreeIdle(Proc p, Dictionary<Proc, double> memo)
    {
        double known;
        if (memo.TryGetValue(p, out known))
        {
            return known;
        }
        double result;
        if (IsConsoleHost(p))
        {
            result = double.MaxValue;
        }
        else if (!p.Known || !p.IdleNow)
        {
            result = -1;
        }
        else
        {
            result = p.IdleMinutes;
        }
        for (int i = 0; result >= 0 && i < p.Children.Count; i++)
        {
            double below = TreeIdle(p.Children[i], memo);
            result = below < 0 ? -1 : Math.Min(result, below);
        }
        memo[p] = result;
        return result;
    }

    /// <summary>Links each process to its parent when the parent is in the list and started before it (not a reused id).</summary>
    public static void Link(List<Proc> procs)
    {
        Dictionary<int, Proc> byPid = new Dictionary<int, Proc>();
        foreach (Proc p in procs)
        {
            byPid[p.Pid] = p;
            p.Children.Clear();
        }
        foreach (Proc p in procs)
        {
            Proc parent;
            if (p.Parent != p.Pid && byPid.TryGetValue(p.Parent, out parent) && parent.Start < p.Start)
            {
                parent.Children.Add(p);
            }
        }
    }

    /// <summary>
    /// What to do with the processes of one session. `isOrphan` says whether the parent is gone (or its id was
    /// reused); `commandOf` reads the command line (only asked for java.exe and for the log).
    /// </summary>
    public static List<Verdict> Decide(List<Proc> procs, Proc root, Policy policy, Func<Proc, bool> isOrphan, Func<Proc, string> commandOf)
    {
        List<Verdict> verdicts = new List<Verdict>();
        Link(procs);
        Dictionary<Proc, bool> spared = new Dictionary<Proc, bool>();
        Dictionary<Proc, double> idle = new Dictionary<Proc, double>();
        foreach (Proc p in procs)
        {
            if (p.IsRoot || IsConsoleHost(p) || SparedTree(p, commandOf, spared))
            {
                continue;
            }
            double tree = TreeIdle(p, idle);
            if (tree < 0)
            {
                continue;
            }
            if (policy.StrayMinutes.HasValue && tree >= policy.StrayMinutes.Value && p.AgeMinutes >= policy.StrayMinutes.Value && isOrphan(p))
            {
                Verdict kill = new Verdict();
                kill.Proc = p;
                kill.Kill = true;
                kill.Reason = "idle " + Math.Floor(tree) + " min, parent gone";
                verdicts.Add(kill);
                continue;
            }
            bool launchedByAgent = p.Parent == root.Pid || p.Start - root.Start < LaunchWindow;
            if (policy.NoticeMinutes.HasValue && !launchedByAgent && tree >= policy.NoticeMinutes.Value)
            {
                Verdict tell = new Verdict();
                tell.Proc = p;
                tell.Kill = false;
                tell.Reason = "idle " + Math.Floor(tree) + " min";
                verdicts.Add(tell);
            }
        }
        return verdicts;
    }
}
