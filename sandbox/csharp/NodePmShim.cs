// npm.exe / pnpm.exe / yarn.exe / bun.exe stand-in (docs/design/builds-gaps-2026-12-21.md section 1). Mapped folders (the
// workspace share) allow no symlinks or junctions, and npm, pnpm, yarn and bun workspaces and `file:` dependencies need
// them in the project's root node_modules. So before an INSTALL verb in a mapped project whose root is a workspace (or
// has a local-path dependency), the root's node_modules is shown from a local folder by `BuildDisk.exe bind-local`
// (the build disk when it is on, else C:\nvm\local-binds). Nothing is written to the share; the PC keeps its own
// node_modules. Every other verb is pure pass-through: only CreateProcess and a wait.
// Real tools: AGENT_REAL_NPM / AGENT_REAL_PNPM / AGENT_REAL_YARN, and for bun AGENT_BUN_SHIM_EXE (else the first one on
// PATH outside this folder). A .cmd is never run with the caller's arguments: what it starts (node and a script,
// NodeLauncher.cs) is started directly, so the arguments arrive as written.
// AGENT_BUN_SHIM_EXE (the BunShim exe, which keeps writing bun.lock). AGENT_BUILD_DISK_EXE is BuildDisk.exe,
// AGENT_NODE_BIND_GIT the real git.exe (a node_modules git tracks files in is never bound). AGENT_NODE_BIND=0 turns the
// binding off; AGENT_MAPPED_ROOTS (semicolon list) adds mapped roots (tests).
// Compiled inside the sandbox with csc.exe (C# 5).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

static class NodePmShim
{
    static readonly string[] BuiltinRoots = { @"C:\Projects\", @"C:\AgentData\", @"C:\PcInstalls\", @"C:\Mirror\", @"F:\" };
    static readonly string[] NpmVerbs = { "install", "i", "in", "ins", "inst", "add", "ci", "clean-install", "install-test", "it", "install-ci-test", "cit", "remove", "rm", "r", "un", "uninstall", "unlink", "update", "up", "upgrade", "dedupe", "ddp", "find-dupes", "link", "ln" };
    static readonly string[] PnpmVerbs = { "install", "i", "add", "remove", "rm", "uninstall", "un", "update", "up", "upgrade", "dedupe", "link", "ln" };
    static readonly string[] YarnVerbs = { "install", "add", "remove", "up", "upgrade", "dedupe", "link" };
    static readonly string[] BunVerbs = { "install", "i", "add", "a", "remove", "rm", "update", "upgrade", "link" };
    // Flags whose next token is their value (so it is not taken for the verb); the first four also name the project folder.
    static readonly string[] FolderFlags = { "--prefix", "--dir", "-C", "--cwd" };
    static readonly string[] ValueFlags = { "--filter", "-F", "--workspace", "--registry", "--userconfig", "--cache", "--loglevel", "--config" };
    static readonly string[] DependencyFields = { "dependencies", "devDependencies", "optionalDependencies" };
    const int MaxWalk = 6;
    const long MaxJsonBytes = 1024 * 1024;
    const int GitMs = 20000;

    // This shim again: the same name in its own folder. Starting it would never end.
    static bool IsOwn(string real, string self, string name)
    {
        string full = Path.GetFullPath(real);
        return string.Equals(Path.GetDirectoryName(full), self, StringComparison.OrdinalIgnoreCase)
            && string.Equals(Path.GetFileNameWithoutExtension(full), name, StringComparison.OrdinalIgnoreCase);
    }

    static int Main()
    {
        string name = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]).ToLowerInvariant();
        string real = Environment.GetEnvironmentVariable(name == "bun" ? "AGENT_BUN_SHIM_EXE" : "AGENT_REAL_" + name.ToUpperInvariant());
        string self = Path.GetDirectoryName(Process.GetCurrentProcess().MainModule.FileName);
        if (string.IsNullOrEmpty(real) || !File.Exists(real))
        {
            // A shim left from an earlier boot (the folder is kept) must not take the command away.
            real = NodeLauncher.FindOnPath(name, new string[] { ".exe", ".cmd", ".bat" }, self);
        }
        if (real == null || IsOwn(real, self, name))
        {
            Console.Error.WriteLine(name + " shim: the real " + name + " was not found (AGENT_REAL_" + name.ToUpperInvariant() + ").");
            return 1;
        }
        Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; HeavySlot.Interrupted = true; };
        string raw = ArgumentsOf(Environment.CommandLine);
        string cwd = Environment.CurrentDirectory;
        // Re-entry guard: a shim started by an install this shim began (a lifecycle script, a nested npm) passes straight
        // through. The real tool is an absolute path, from AGENT_REAL_* or found on PATH outside the shim folders.
        bool inside = Environment.GetEnvironmentVariable("SANDBOX_NODEPM_SHIM") == "1";
        List<string> tokens = inside ? null : Split(raw);
        string folder = cwd;
        string slot = null;
        bool install = !inside && IsInstall(name, tokens, ref folder, cwd);
        if (install)
        {
            // Everything this install starts passes straight through, and an install on the share waits for a heavy-I/O
            // slot (HeavySlot.cs) first: bounded, and never when an outer process already holds one.
            Environment.SetEnvironmentVariable("SANDBOX_NODEPM_SHIM", "1");
            if (IsMapped(folder.TrimEnd('\\') + "\\", MappedRoots()))
            {
                bool cancelled;
                slot = HeavySlot.Take(name + " " + Verb(tokens), cwd, out cancelled);
                if (cancelled)
                {
                    return 130;
                }
            }
        }
        try
        {
            if (install && Environment.GetEnvironmentVariable("AGENT_NODE_BIND") != "0")
            {
                try
                {
                    Bind(folder, MappedRoots(), name == "pnpm" || name == "bun");
                }
                catch (Exception e)
                {
                    Console.Error.WriteLine(name + " shim: node_modules was not redirected to the sandbox disk (" + e.Message + ")");
                }
            }
            return Run(real, raw, cwd);
        }
        finally
        {
            HeavySlot.Release(slot);
        }
    }

    /// <summary>The first word that is not a flag: `ci` in `npm --silent ci`.</summary>
    static string Verb(List<string> tokens)
    {
        foreach (string t in tokens)
        {
            if (!t.StartsWith("-"))
            {
                return t;
            }
        }
        return "";
    }

    // ---- the decision ----

    /// <summary>Whether the arguments are an install verb; `folder` is the project folder (--prefix, --dir, -C, --cwd).</summary>
    public static bool IsInstall(string name, List<string> tokens, ref string folder, string cwd)
    {
        string[] verbs = name == "npm" ? NpmVerbs : name == "pnpm" ? PnpmVerbs : name == "yarn" ? YarnVerbs : name == "bun" ? BunVerbs : null;
        if (verbs == null)
        {
            return false;
        }
        string verb = null;
        string next = null;
        for (int i = 0; i < tokens.Count; i++)
        {
            string t = tokens[i];
            if (t == "-g" || t == "--global" || t == "--location=global")
            {
                return false;
            }
            if (t.StartsWith("-"))
            {
                bool more = i + 1 < tokens.Count;
                if (t.IndexOf('=') < 0 && more && Array.IndexOf(FolderFlags, t) >= 0)
                {
                    folder = Path.GetFullPath(Path.Combine(cwd, tokens[i + 1]));
                    i++;
                }
                else if (t.IndexOf('=') < 0 && more && (Array.IndexOf(ValueFlags, t) >= 0 || (name == "npm" && t == "-w")))
                {
                    i++;
                }
                else if (t.StartsWith("--prefix=") || t.StartsWith("--dir=") || t.StartsWith("--cwd="))
                {
                    folder = Path.GetFullPath(Path.Combine(cwd, t.Substring(t.IndexOf('=') + 1)));
                }
                continue;
            }
            if (verb == null)
            {
                verb = t;
            }
            else if (next == null)
            {
                next = t;
            }
        }
        if (verb == null)
        {
            // Bare pnpm, yarn and bun... only pnpm and yarn: a bare `npm` and a bare `bun` print their help.
            return name == "pnpm" || name == "yarn";
        }
        if (name == "bun" && verb == "pm")
        {
            return next == "migrate";
        }
        return Array.IndexOf(verbs, verb.ToLowerInvariant()) >= 0;
    }

    /// <summary>
    /// Whether the project folder is a workspace root or holds a local-path dependency: `workspaces` in package.json,
    /// pnpm-workspace.yaml, or a dependency value starting with file:, link:, portal:, ./ or ../. Bounded: package.json
    /// is read only up to 1 MB.
    /// </summary>
    public static bool NeedsLinks(string dir)
    {
        if (File.Exists(Path.Combine(dir, "pnpm-workspace.yaml")))
        {
            return true;
        }
        string file = Path.Combine(dir, "package.json");
        FileInfo info = new FileInfo(file);
        if (!info.Exists || info.Length > MaxJsonBytes)
        {
            return false;
        }
        Dictionary<string, object> pkg;
        try
        {
            pkg = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(file)) as Dictionary<string, object>;
        }
        catch (Exception)
        {
            return false; // not JSON we can read: leave the project alone
        }
        if (pkg == null)
        {
            return false;
        }
        object workspaces;
        if (pkg.TryGetValue("workspaces", out workspaces))
        {
            if (workspaces is object[])
            {
                return true;
            }
            Dictionary<string, object> map = workspaces as Dictionary<string, object>;
            if (map != null && map.ContainsKey("packages"))
            {
                return true;
            }
        }
        foreach (string field in DependencyFields)
        {
            object deps;
            Dictionary<string, object> list;
            if (!pkg.TryGetValue(field, out deps) || (list = deps as Dictionary<string, object>) == null)
            {
                continue;
            }
            foreach (object value in list.Values)
            {
                string v = value as string;
                if (v != null && (v.StartsWith("file:") || v.StartsWith("link:") || v.StartsWith("portal:") || v.StartsWith("./") || v.StartsWith("../") || v.StartsWith(".\\") || v.StartsWith("..\\")))
                {
                    return true;
                }
            }
        }
        return false;
    }

    /// <summary>
    /// The nearest folder at or above `start` (at most 6 levels, never above a mapped root, stopping at the repository's
    /// root) that needs links; null when none does.
    /// </summary>
    public static string FindRoot(string start, string[] roots)
    {
        string dir = start.TrimEnd('\\');
        for (int level = 0; level < MaxWalk && dir != null && dir.Length > 3; level++)
        {
            if (!IsMapped(dir + "\\", roots) || IsRoot(dir, roots))
            {
                return null;
            }
            if (NeedsLinks(dir))
            {
                return dir;
            }
            if (Directory.Exists(Path.Combine(dir, ".git")) || File.Exists(Path.Combine(dir, ".git")))
            {
                return null;
            }
            dir = Path.GetDirectoryName(dir);
        }
        return null;
    }

    static bool IsRoot(string dir, string[] roots)
    {
        foreach (string root in roots)
        {
            if (string.Equals(dir + "\\", root, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    // ---- the bind ----

    static void Bind(string cwd, string[] roots, bool members)
    {
        if (!IsMapped(cwd.TrimEnd('\\') + "\\", roots))
        {
            return;
        }
        string root = FindRoot(cwd, roots);
        string exe = Environment.GetEnvironmentVariable("AGENT_BUILD_DISK_EXE");
        if (root == null || string.IsNullOrEmpty(exe) || !File.Exists(exe))
        {
            return;
        }
        string modules = Path.Combine(root, "node_modules");
        if (Directory.Exists(modules) && IsTracked(root))
        {
            return;
        }
        BindOne(exe, modules);
        if (members)
        {
            // pnpm and bun also link each member's own dependencies (packages\a\node_modules\b): bind those folders too.
            foreach (string member in Members(root))
            {
                string memberModules = Path.Combine(root, member, "node_modules");
                if (!WorkspaceMembers.Under(root, memberModules))
                {
                    continue;
                }
                if (!Directory.Exists(memberModules) || !IsTracked(Path.Combine(root, member)))
                {
                    BindOne(exe, memberModules);
                }
            }
        }
    }

    static void BindOne(string exe, string modules)
    {
        ProcessStartInfo start = new ProcessStartInfo(exe, "bind-local \"" + modules + "\"");
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardOutput = true;
        using (Process p = Process.Start(start))
        {
            string output = p.StandardOutput.ReadToEnd();
            p.WaitForExit();
            if (p.ExitCode != 0)
            {
                Console.Error.WriteLine("node_modules was not redirected to the sandbox disk: " + output.Trim());
            }
        }
    }

    // ---- workspace members (same bounded glob walk as BunShim.Members; pnpm-workspace.yaml and package.json) ----

    /// <summary>Member folders relative to root (never the root itself), from pnpm-workspace.yaml "packages:" and package.json "workspaces".</summary>
    public static List<string> Members(string root)
    {
        List<string> patterns = new List<string>();
        string yaml = Path.Combine(root, "pnpm-workspace.yaml");
        FileInfo yinfo = new FileInfo(yaml);
        if (yinfo.Exists && yinfo.Length <= MaxJsonBytes)
        {
            bool inPackages = false;
            foreach (string line in File.ReadAllLines(yaml))
            {
                string t = line.Trim();
                if (t.StartsWith("packages:"))
                {
                    inPackages = true;
                }
                else if (inPackages && t.StartsWith("-"))
                {
                    patterns.Add(t.Substring(1).Trim().Trim('\'', '"'));
                }
                else if (inPackages && t.Length > 0 && !t.StartsWith("#"))
                {
                    inPackages = false;
                }
            }
        }
        FileInfo pinfo = new FileInfo(Path.Combine(root, "package.json"));
        if (pinfo.Exists && pinfo.Length <= MaxJsonBytes)
        {
            try
            {
                Dictionary<string, object> pkg = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(pinfo.FullName)) as Dictionary<string, object>;
                object ws;
                if (pkg != null && pkg.TryGetValue("workspaces", out ws))
                {
                    Dictionary<string, object> map = ws as Dictionary<string, object>;
                    object[] list = map != null && map.ContainsKey("packages") ? map["packages"] as object[] : ws as object[];
                    if (list != null)
                    {
                        foreach (object o in list)
                        {
                            if (o is string)
                            {
                                patterns.Add((string)o);
                            }
                        }
                    }
                }
            }
            catch (Exception)
            {
                // unreadable package.json: no members from it
            }
        }
        List<string> found = new List<string>();
        foreach (string pattern in patterns)
        {
            if (pattern.Length == 0 || pattern.StartsWith("!"))
            {
                continue;
            }
            string[] segments = WorkspaceMembers.Segments(pattern);
            if (segments != null)
            {
                WorkspaceMembers.Expand(root, "", segments, 0, 0, found);
            }
        }
        return found;
    }

    /// <summary>Whether git tracks files in node_modules (or git cannot say): then it is not bound.</summary>
    static bool IsTracked(string root)
    {
        string git = Environment.GetEnvironmentVariable("AGENT_NODE_BIND_GIT");
        if (string.IsNullOrEmpty(git) || !File.Exists(git))
        {
            return false;
        }
        ProcessStartInfo start = new ProcessStartInfo(git, "-c safe.directory=* -C \"" + root + "\" ls-files -- node_modules");
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardOutput = true;
        start.RedirectStandardError = true;
        List<string> own = new List<string>();
        foreach (System.Collections.DictionaryEntry e in start.EnvironmentVariables)
        {
            if (((string)e.Key).StartsWith("GIT_", StringComparison.OrdinalIgnoreCase))
            {
                own.Add((string)e.Key);
            }
        }
        foreach (string key in own)
        {
            start.EnvironmentVariables.Remove(key);
        }
        using (Process p = Process.Start(start))
        {
            string err = null;
            System.Threading.ThreadPool.QueueUserWorkItem(delegate { err = p.StandardError.ReadToEnd(); });
            string output = p.StandardOutput.ReadToEnd();
            if (!p.WaitForExit(GitMs))
            {
                try
                {
                    p.Kill();
                }
                catch (Exception)
                {
                    // already gone
                }
                return true;
            }
            if (p.ExitCode != 0)
            {
                // "not a git repository" means nothing is tracked; any other failure fails closed.
                return !(err != null && err.IndexOf("not a git repository", StringComparison.OrdinalIgnoreCase) >= 0);
            }
            return output.Trim().Length > 0;
        }
    }

    // ---- running the real tool ----

    static int Run(string real, string arguments, string cwd)
    {
        ProcessStartInfo start;
        if (real.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase) || real.EndsWith(".bat", StringComparison.OrdinalIgnoreCase))
        {
            NodeLauncher.Target target = NodeLauncher.Resolve(real);
            if (target != null)
            {
                start = new ProcessStartInfo(target.Program, target.Arguments(arguments));
            }
            else if (NodeLauncher.SafeForCmd(arguments))
            {
                string shell = Environment.GetEnvironmentVariable("ComSpec");
                if (string.IsNullOrEmpty(shell) || !File.Exists(shell))
                {
                    shell = Path.Combine(Environment.SystemDirectory, "cmd.exe");
                }
                start = new ProcessStartInfo(shell, "/d /s /c \"\"" + real + "\" " + arguments + "\"");
            }
            else
            {
                Console.Error.WriteLine("shim: cannot find the script behind " + real + ", and cmd.exe would change these arguments, so it was not run.");
                return 1;
            }
        }
        else
        {
            start = new ProcessStartInfo(real, arguments);
        }
        start.UseShellExecute = false;
        start.WorkingDirectory = cwd;
        using (Process p = Process.Start(start))
        {
            p.WaitForExit();
            return p.ExitCode;
        }
    }

    static string[] MappedRoots()
    {
        List<string> roots = new List<string>(BuiltinRoots);
        string more = Environment.GetEnvironmentVariable("AGENT_MAPPED_ROOTS");
        if (!string.IsNullOrEmpty(more))
        {
            foreach (string r in more.Split(';'))
            {
                if (r.Trim().Length > 0)
                {
                    roots.Add(r.Trim().TrimEnd('\\') + "\\");
                }
            }
        }
        return roots.ToArray();
    }

    public static bool IsMapped(string full, string[] roots)
    {
        foreach (string root in roots)
        {
            if (full.StartsWith(root, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    /// <summary>The command line's arguments as separate tokens (quotes removed).</summary>
    public static List<string> Split(string line)
    {
        List<string> tokens = new List<string>();
        StringBuilder current = new StringBuilder();
        bool quoted = false;
        bool any = false;
        foreach (char c in line)
        {
            if (c == '"')
            {
                quoted = !quoted;
                any = true;
            }
            else if (char.IsWhiteSpace(c) && !quoted)
            {
                if (any || current.Length > 0)
                {
                    tokens.Add(current.ToString());
                }
                current.Length = 0;
                any = false;
            }
            else
            {
                current.Append(c);
            }
        }
        if (any || current.Length > 0)
        {
            tokens.Add(current.ToString());
        }
        return tokens;
    }

    // Everything after the program name, untouched, so quoting survives exactly as the caller wrote it.
    static string ArgumentsOf(string commandLine)
    {
        string s = commandLine.TrimStart();
        int end;
        if (s.StartsWith("\""))
        {
            end = s.IndexOf('"', 1);
            end = end < 0 ? s.Length : end + 1;
        }
        else
        {
            end = s.IndexOfAny(new char[] { ' ', '\t' });
            if (end < 0)
            {
                end = s.Length;
            }
        }
        return s.Substring(end).TrimStart();
    }
}
