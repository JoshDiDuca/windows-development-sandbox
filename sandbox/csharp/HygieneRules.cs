// Hygiene.exe, part 3: the two rules, as a pure function over what the scan saw (no Win32 here, so --decide can test it
// with a fixture). docs/design/agent-hygiene-2026-12.md section 2.2. C# 5.
//   Rule 1 (ends a process): orphan + its whole tree idle for stray minutes + older than that.
//   Rule 2 (only tells): idle for notice minutes, not the agent's own child.
// Never a candidate: the session's root, a process that listens, owns a visible window, a shared server, a debugger
// (ending one can end the program it debugs), a watcher (nodemon, cargo watch, --watch ...), a console host, the
// hygiene/hook helpers, or anything with such a process below it (or anything still working below it).
// Build drivers (MSBuild, UnrealBuildTool, cargo, ninja, npm run ...) wait on locks and other sessions' builds for
// hours, and idle CPU cannot tell that from hung: a tree holding one is never ended, only reported.
// A process a debugger is attached to is spared too (it sits idle at a breakpoint).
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
    /// <summary>Somewhere above it is a program with a window (an editor, a game): its whole tree belongs to that program.</summary>
    public bool UnderWindow;
    public bool IsRoot;
    public List<Proc> Children = new List<Proc>();
}

sealed class Verdict
{
    public Proc Proc;
    public bool Kill;
    /// <summary>A shell waiting in a loop that starts many programs (rule 3): only ever reported.</summary>
    public bool Loop;
    public string Reason;
}

sealed class Policy
{
    /// <summary>Null = rule 1 is off.</summary>
    public double? StrayMinutes;
    /// <summary>Null = rule 2 is off.</summary>
    public double? NoticeMinutes;
    /// <summary>Programs the session started per minute since the last scan (rule 3); 0 when unknown.</summary>
    public double StartsPerMinute;
    /// <summary>The scan interval in minutes: a child younger than this was started since the last scan.</summary>
    public double ScanMinutes = 1;
}

static class Reaper
{
    /// <summary>Started this long after the agent: a program it launched and waits for (MCP servers, their launchers).</summary>
    /// <summary>Rule 3: a shell this old that keeps starting this many programs a minute is a polling loop.</summary>
    public const double LoopMinutes = 120;
    public const double LoopStartsPerMinute = 20;
    private static readonly string[] ShellNames = { "bash.exe", "sh.exe", "zsh.exe", "powershell.exe", "pwsh.exe", "cmd.exe" };
    public const long LaunchWindow = 120L * 10000000L;
    private static readonly string[] SharedNames =
    {
        "postgres.exe", "pg_ctl.exe", "mysqld.exe", "mariadbd.exe", "redis-server.exe", "mongod.exe", "sccache.exe",
        "sbx-netproxy.exe",
    };
    private static readonly string[] HelperNames = { "hygiene.exe", "agentnotice.exe", "ptyhost.exe", "jobrun.exe", "memgov.exe" };
    private static readonly string[] ConsoleHosts = { "conhost.exe", "openconsole.exe" };
    /// <summary>Ending a debugger ends the program it debugs (kill on exit is the default): never.</summary>
    private static readonly string[] Debuggers =
    {
        "cdb.exe", "ntsd.exe", "kd.exe", "windbgx.exe", "dbgx.shell.exe", "x64dbg.exe", "x32dbg.exe", "gdb.exe",
        "vsdbg.exe", "msvsmon.exe", "vsjitdebugger.exe",
    };
    private static readonly string[] DebuggerPrefixes = { "windbg", "lldb", "dnspy", "devenv" };
    private static readonly string[] WatcherNames = { "watchexec.exe", "nodemon.exe", "cargo-watch.exe", "chokidar.exe" };
    private static readonly string[] WatcherWords = { "nodemon", "chokidar", "watchexec", "cargo-watch" };
    private static readonly string[] BuildNames =
    {
        "msbuild.exe", "cargo.exe", "rustc.exe", "ninja.exe", "cmake.exe", "make.exe", "mingw32-make.exe", "link.exe", "cl.exe",
        "lld-link.exe", "dotnet.exe", "shadercompileworker.exe", "unrealeditor-cmd.exe", "pnpm.exe",
    };
    private static readonly string[] BuildPrefixes = { "unrealbuildtool", "gradle" };
    private static readonly string[] RunWords = { "run", "test", "build", "install", "ci", "exec" };

    public static bool IsConsoleHost(Proc p)
    {
        return Array.IndexOf(ConsoleHosts, Lower(p.Name)) >= 0;
    }

    private static string Lower(string text)
    {
        return (text ?? "").ToLowerInvariant();
    }

    private static bool StartsWithAny(string name, string[] prefixes)
    {
        foreach (string prefix in prefixes)
        {
            if (name.StartsWith(prefix, StringComparison.Ordinal))
            {
                return true;
            }
        }
        return false;
    }

    private static string[] Words(string command)
    {
        return (command ?? "").Split(new char[] { ' ', '\t', '"' }, StringSplitOptions.RemoveEmptyEntries);
    }

    /// <summary>A program that waits for files to change: by name, or "--watch", "-w", or "watch" as a word.</summary>
    private static bool IsWatcher(Proc p, Func<Proc, string> commandOf)
    {
        string name = Lower(p.Name);
        if (Array.IndexOf(WatcherNames, name) >= 0)
        {
            return true;
        }
        string command = commandOf(p);
        string lower = Lower(command);
        foreach (string word in WatcherWords)
        {
            if (lower.IndexOf(word, StringComparison.Ordinal) >= 0)
            {
                return true;
            }
        }
        foreach (string word in Words(command))
        {
            if (word == "-w" || word == "watch" || word.ToLowerInvariant().StartsWith("--watch", StringComparison.Ordinal))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsBuildDriver(Proc p, Func<Proc, string> commandOf)
    {
        string name = Lower(p.Name);
        if (Array.IndexOf(BuildNames, name) >= 0 || StartsWithAny(name, BuildPrefixes))
        {
            return true;
        }
        string lower = Lower(commandOf(p));
        if (lower.IndexOf("unrealbuildtool", StringComparison.Ordinal) >= 0 || lower.IndexOf("msbuild", StringComparison.Ordinal) >= 0)
        {
            return true;
        }
        if (lower.IndexOf("npm", StringComparison.Ordinal) >= 0 || lower.IndexOf("pnpm", StringComparison.Ordinal) >= 0 || lower.IndexOf("yarn", StringComparison.Ordinal) >= 0)
        {
            foreach (string word in Words(lower))
            {
                if (Array.IndexOf(RunWords, word) >= 0)
                {
                    return true;
                }
            }
        }
        return false;
    }

    /// <summary>Shared servers, debuggers, watchers, the helpers, the agent itself, listeners and programs with a window.</summary>
    private static bool SparedSelf(Proc p, Func<Proc, string> commandOf, Func<Proc, bool> isDebugged)
    {
        string name = Lower(p.Name);
        if (p.IsRoot || p.Listener || p.Window || p.UnderWindow || Array.IndexOf(SharedNames, name) >= 0 || Array.IndexOf(HelperNames, name) >= 0)
        {
            return true;
        }
        if (name.StartsWith("ptyhost", StringComparison.Ordinal) || name.StartsWith("sbx-", StringComparison.Ordinal))
        {
            return true;
        }
        if (Array.IndexOf(Debuggers, name) >= 0 || StartsWithAny(name, DebuggerPrefixes))
        {
            return true;
        }
        if (name == "java.exe" && Lower(commandOf(p)).IndexOf("dynamodblocal", StringComparison.Ordinal) >= 0)
        {
            return true;
        }
        return IsWatcher(p, commandOf) || isDebugged(p);
    }

    private static bool SparedTree(Proc p, Func<Proc, string> commandOf, Func<Proc, bool> isDebugged, Dictionary<Proc, bool> memo)
    {
        bool known;
        if (memo.TryGetValue(p, out known))
        {
            return known;
        }
        bool result = SparedSelf(p, commandOf, isDebugged);
        for (int i = 0; !result && i < p.Children.Count; i++)
        {
            result = SparedTree(p.Children[i], commandOf, isDebugged, memo);
        }
        memo[p] = result;
        return result;
    }

    /// <summary>True when the process or anything below it is a build driver.</summary>
    private static bool HoldsBuild(Proc p, Func<Proc, string> commandOf, Dictionary<Proc, bool> memo)
    {
        bool known;
        if (memo.TryGetValue(p, out known))
        {
            return known;
        }
        bool result = IsBuildDriver(p, commandOf);
        for (int i = 0; !result && i < p.Children.Count; i++)
        {
            result = HoldsBuild(p.Children[i], commandOf, memo);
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

    private static void MarkUnderWindow(Proc owner)
    {
        foreach (Proc child in owner.Children)
        {
            if (!child.UnderWindow)
            {
                child.UnderWindow = true;
                MarkUnderWindow(child);
            }
        }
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
    public static List<Verdict> Decide(List<Proc> procs, Proc root, Policy policy, Func<Proc, bool> isOrphan, Func<Proc, string> commandOf, Func<Proc, bool> isDebugged)
    {
        List<Verdict> verdicts = new List<Verdict>();
        Link(procs);
        foreach (Proc p in procs)
        {
            if (p.Window)
            {
                MarkUnderWindow(p);
            }
        }
        // Rule 3 (report only): a long-lived shell with a program it started a moment ago, in a session that starts
        // programs at a high rate. Only the shell is named; nothing is ended.
        HashSet<Proc> looping = new HashSet<Proc>();
        if (policy.StartsPerMinute >= LoopStartsPerMinute)
        {
            foreach (Proc p in procs)
            {
                if (p.IsRoot || p.UnderWindow || p.Window || p.AgeMinutes < LoopMinutes || Array.IndexOf(ShellNames, Lower(p.Name)) < 0)
                {
                    continue;
                }
                bool fresh = false;
                foreach (Proc child in p.Children)
                {
                    fresh = fresh || child.AgeMinutes <= policy.ScanMinutes * 1.5;
                }
                if (fresh)
                {
                    looping.Add(p);
                    Verdict loop = new Verdict();
                    loop.Proc = p;
                    loop.Loop = true;
                    loop.Reason = "polling loop, " + Math.Round(policy.StartsPerMinute) + " programs a minute for " + Math.Floor(p.AgeMinutes) + " min";
                    verdicts.Add(loop);
                }
            }
        }
        Dictionary<Proc, bool> spared = new Dictionary<Proc, bool>();
        Dictionary<Proc, double> idle = new Dictionary<Proc, double>();
        Dictionary<Proc, bool> builds = new Dictionary<Proc, bool>();
        double least = Math.Min(policy.StrayMinutes.HasValue ? policy.StrayMinutes.Value : double.MaxValue, policy.NoticeMinutes.HasValue ? policy.NoticeMinutes.Value : double.MaxValue);
        foreach (Proc p in procs)
        {
            if (p.IsRoot || IsConsoleHost(p) || looping.Contains(p))
            {
                continue;
            }
            // Cheap checks first: command lines are only read for trees that have been idle long enough to matter.
            double tree = TreeIdle(p, idle);
            if (tree < 0 || tree < least || SparedTree(p, commandOf, isDebugged, spared))
            {
                continue;
            }
            // A build may be waiting for another session's build: it is told about, never ended.
            double stray = policy.StrayMinutes.HasValue ? policy.StrayMinutes.Value : 0;
            if (policy.StrayMinutes.HasValue && tree >= stray && p.AgeMinutes >= stray && !HoldsBuild(p, commandOf, builds) && isOrphan(p))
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
