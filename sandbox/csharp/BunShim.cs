// bun.exe / bunx.exe stand-in. Bun writes bun.lock with a POSIX-semantics rename (NtSetInformationFile), which mapped
// folders (the workspace share) refuse with EINVAL: `bun install`, `bun add`, `bun remove` and `bun update` fail there
// whenever the lockfile has to change. Everything else Bun does on the share works.
// So for those verbs, in a mapped folder, the shim resolves in a MIRROR on the sandbox's own disk
// (C:\nvm\bun-mirror\<hash of the folder>: package.json, bun.lock/bun.lockb, bunfig.toml, .npmrc, patches\ and the
// package.json of every workspace member) with `--lockfile-only` (no scripts, no node_modules), copies the changed
// package.json files and the lockfile back (temp file, delete, rename: no rename-over), and then runs
// `bun install --frozen-lockfile` in place, which needs no lockfile write. A dependency the mirror cannot resolve
// (file:, link:, portal: or a relative path that is not a workspace member) falls back to `--no-save` in place, with
// one line saying the lockfile was not updated. Anything else runs the real Bun with the arguments untouched.
// AGENT_REAL_BUN is the real bun.exe. AGENT_BUN_SHIM=0 turns the shim into pure pass-through. AGENT_MAPPED_ROOTS
// (semicolon list) adds mapped roots, AGENT_BUN_MIRROR_BASE moves the mirror folder (tests).
// Compiled inside the sandbox with csc.exe (C# 5).
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

static class BunShim
{
    static readonly string[] BuiltinRoots = { @"C:\Projects\", @"C:\AgentData\", @"C:\PcInstalls\", @"C:\Mirror\", @"F:\" };
    static readonly string[] Verbs = { "install", "i", "add", "a", "remove", "rm", "update", "upgrade" };
    static readonly string[] SkipFlags = { "--no-save", "--frozen-lockfile", "--lockfile-only", "-g", "--global", "--dry-run" };
    // Flags the final `bun install --frozen-lockfile` keeps, and the ones among them that take a value.
    static readonly string[] KeepFlags = { "--production", "-p", "--ignore-scripts", "--verbose", "--silent", "--no-progress", "--no-summary", "--force", "-f", "--no-cache", "--no-verify", "--registry", "--backend", "--linker", "--cache-dir", "--network-concurrency", "--concurrent-scripts", "--omit", "--filter", "-F" };
    static readonly string[] ValueFlags = { "--registry", "--backend", "--linker", "--cache-dir", "--network-concurrency", "--concurrent-scripts", "--omit", "--filter", "-F" };
    static readonly string[] DependencyFields = { "dependencies", "devDependencies", "optionalDependencies", "peerDependencies" };
    const int MaxMembers = 500;
    const int MaxDepth = 3;
    const int MaxPatchFiles = 2000;

    static int Main()
    {
        string real = Environment.GetEnvironmentVariable("AGENT_REAL_BUN");
        if (string.IsNullOrEmpty(real) || !File.Exists(real))
        {
            Console.Error.WriteLine("bun shim: the real bun was not found (AGENT_REAL_BUN).");
            return 1;
        }
        Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; };
        string raw = ArgumentsOf(Environment.CommandLine);
        string self = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]);
        if (string.Equals(self, "bunx", StringComparison.OrdinalIgnoreCase))
        {
            return Run(real, "x " + raw, Environment.CurrentDirectory);
        }
        List<string> tokens = Split(raw);
        string cwd = Environment.CurrentDirectory;
        if (Environment.GetEnvironmentVariable("AGENT_BUN_SHIM") == "0" || !ShouldAct(tokens, cwd, MappedRoots()))
        {
            return Run(real, raw, cwd);
        }
        return Resolve(real, raw, tokens, cwd);
    }

    // ---- the decision ----

    /// <summary>True for an install, add, remove, update or `pm migrate` in a mapped folder that holds a package.json, with no flag that avoids the lockfile.</summary>
    public static bool ShouldAct(List<string> tokens, string cwd, string[] roots)
    {
        if (!IsMapped(cwd.TrimEnd('\\') + "\\", roots) || !File.Exists(Path.Combine(cwd, "package.json")))
        {
            return false;
        }
        foreach (string t in tokens)
        {
            if (Array.IndexOf(SkipFlags, t) >= 0)
            {
                return false;
            }
        }
        string verb = VerbOf(tokens);
        if (verb == null)
        {
            return false;
        }
        return Array.IndexOf(Verbs, verb) >= 0 || verb == "pm migrate";
    }

    static string VerbOf(List<string> tokens)
    {
        for (int i = 0; i < tokens.Count; i++)
        {
            if (tokens[i].StartsWith("-"))
            {
                continue;
            }
            if (tokens[i] == "pm" && i + 1 < tokens.Count && tokens[i + 1] == "migrate")
            {
                return "pm migrate";
            }
            return tokens[i];
        }
        return null;
    }

    // ---- the mirror ----

    static int Resolve(string real, string raw, List<string> tokens, string cwd)
    {
        string root = Path.GetFullPath(cwd).TrimEnd('\\');
        Dictionary<string, object> package = ReadJson(Path.Combine(root, "package.json"));
        List<string> members = package == null ? null : Members(root, package);
        if (members == null || ExternalDependency(root, members) != null)
        {
            string why = members == null ? "package.json could not be read" : "'" + ExternalDependency(root, members) + "' cannot be resolved on the sandbox disk";
            Console.Error.WriteLine("bun shim: " + why + "; running with --no-save, bun.lock is not updated.");
            return Run(real, raw + " --no-save", cwd);
        }
        string mirror = MirrorOf(root);
        try
        {
            if (Directory.Exists(mirror))
            {
                Directory.Delete(mirror, true);
            }
            Directory.CreateDirectory(mirror);
            foreach (string file in MirrorFiles(root, members))
            {
                string to = Path.Combine(mirror, file);
                Directory.CreateDirectory(Path.GetDirectoryName(to));
                File.Copy(Path.Combine(root, file), to, true);
            }
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("bun shim: the mirror could not be made (" + e.Message + "); running with --no-save, bun.lock is not updated.");
            return Run(real, raw + " --no-save", cwd);
        }
        Console.Error.WriteLine("bun shim: the lockfile is resolved on the sandbox disk (mapped folders refuse its write).");
        int code = Run(real, raw + " --lockfile-only", mirror);
        if (code != 0)
        {
            return code;
        }
        try
        {
            CopyBack(root, mirror, members);
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("bun shim: the lockfile could not be copied back (" + e.Message + ").");
            return 1;
        }
        if (VerbOf(tokens) == "pm migrate")
        {
            return 0;
        }
        int installed = Run(real, "install --frozen-lockfile" + KeptFlags(tokens), cwd);
        string verb = VerbOf(tokens);
        if (installed == 0 && (verb == "remove" || verb == "rm"))
        {
            // A frozen install does not prune: the removed packages' folders go here, as `bun remove` would have done.
            for (int i = tokens.IndexOf(verb) + 1; i < tokens.Count; i++)
            {
                RemoveInstalled(root, tokens[i]);
            }
        }
        return installed;
    }

    static void RemoveInstalled(string root, string name)
    {
        if (name.StartsWith("-") || name.Length == 0 || name.IndexOf("..") >= 0 || name.IndexOf('\\') >= 0 || name.StartsWith("/"))
        {
            return;
        }
        try
        {
            string dir = Path.Combine(root, "node_modules", name.Replace('/', '\\'));
            if (Directory.Exists(dir))
            {
                Directory.Delete(dir, true);
            }
        }
        catch (Exception)
        {
            // A folder in use stays; the next install leaves it too.
        }
    }

    /// <summary>The flags of the user's command that the final in-place install keeps, as " --a --b value".</summary>
    public static string KeptFlags(List<string> tokens)
    {
        StringBuilder kept = new StringBuilder();
        for (int i = 0; i < tokens.Count; i++)
        {
            if (Array.IndexOf(KeepFlags, tokens[i]) < 0)
            {
                continue;
            }
            kept.Append(' ').Append(Quote(tokens[i]));
            if (Array.IndexOf(ValueFlags, tokens[i]) >= 0 && i + 1 < tokens.Count)
            {
                kept.Append(' ').Append(Quote(tokens[++i]));
            }
        }
        return kept.ToString();
    }

    static string Quote(string s)
    {
        return s.IndexOf(' ') >= 0 ? "\"" + s + "\"" : s;
    }

    /// <summary>The files the mirror holds, relative to the folder: what Bun reads to resolve, no sources and no node_modules.</summary>
    public static List<string> MirrorFiles(string root, List<string> members)
    {
        List<string> files = new List<string>();
        foreach (string name in new string[] { "package.json", "bun.lock", "bun.lockb", "bunfig.toml", ".npmrc" })
        {
            if (File.Exists(Path.Combine(root, name)))
            {
                files.Add(name);
            }
        }
        string patches = Path.Combine(root, "patches");
        if (Directory.Exists(patches))
        {
            foreach (string f in Directory.GetFiles(patches, "*", SearchOption.AllDirectories))
            {
                if (files.Count < MaxPatchFiles)
                {
                    files.Add(f.Substring(root.Length).TrimStart('\\'));
                }
            }
        }
        foreach (string member in members)
        {
            if (member.Length > 0)
            {
                files.Add(Path.Combine(member, "package.json"));
            }
        }
        return files;
    }

    static void CopyBack(string root, string mirror, List<string> members)
    {
        List<string> back = new List<string>();
        foreach (string member in members)
        {
            back.Add(Path.Combine(member, "package.json"));
        }
        back.Add("bun.lock");
        back.Add("bun.lockb");
        foreach (string file in back)
        {
            string from = Path.Combine(mirror, file);
            string to = Path.Combine(root, file);
            if (!File.Exists(from))
            {
                continue;
            }
            byte[] bytes = File.ReadAllBytes(from);
            if (File.Exists(to) && SameBytes(bytes, File.ReadAllBytes(to)))
            {
                continue;
            }
            string tmp = to + ".bun-shim.tmp";
            File.WriteAllBytes(tmp, bytes);
            if (File.Exists(to))
            {
                File.Delete(to);
            }
            File.Move(tmp, to);
        }
    }

    static bool SameBytes(byte[] a, byte[] b)
    {
        if (a.Length != b.Length)
        {
            return false;
        }
        for (int i = 0; i < a.Length; i++)
        {
            if (a[i] != b[i])
            {
                return false;
            }
        }
        return true;
    }

    static string MirrorOf(string root)
    {
        string baseDir = Environment.GetEnvironmentVariable("AGENT_BUN_MIRROR_BASE");
        if (string.IsNullOrEmpty(baseDir))
        {
            baseDir = @"C:\nvm\bun-mirror";
        }
        uint hash = 2166136261;
        foreach (char c in root.ToLowerInvariant())
        {
            hash = (hash ^ c) * 16777619;
        }
        return Path.Combine(baseDir, hash.ToString("x8"));
    }

    // ---- workspaces and dependencies ----

    /// <summary>The workspace members as folders relative to root ("" is the root itself), found by a bounded walk of the "workspaces" globs; null when the package.json cannot be used.</summary>
    public static List<string> Members(string root, Dictionary<string, object> package)
    {
        List<string> members = new List<string>();
        members.Add("");
        object ws;
        if (!package.TryGetValue("workspaces", out ws) || ws == null)
        {
            return members;
        }
        IEnumerable patterns = ws as IEnumerable;
        Dictionary<string, object> asObject = ws as Dictionary<string, object>;
        if (asObject != null)
        {
            object inner;
            patterns = asObject.TryGetValue("packages", out inner) ? inner as IEnumerable : null;
        }
        if (patterns == null || ws is string)
        {
            return members;
        }
        foreach (object p in patterns)
        {
            string pattern = p as string;
            if (pattern == null || pattern.StartsWith("!"))
            {
                continue;
            }
            string[] segments = pattern.Replace('\\', '/').Trim('/').Split('/');
            if (segments.Length > 0 && segments[0] == ".")
            {
                continue;
            }
            Expand(root, "", segments, 0, 0, members);
        }
        return members;
    }

    static void Expand(string root, string rel, string[] segments, int index, int depth, List<string> found)
    {
        if (found.Count >= MaxMembers || depth > MaxDepth)
        {
            return;
        }
        if (index == segments.Length)
        {
            if (rel.Length > 0 && !found.Contains(rel) && File.Exists(Path.Combine(root, rel, "package.json")))
            {
                found.Add(rel);
            }
            return;
        }
        string segment = segments[index];
        if (segment == "**")
        {
            Expand(root, rel, segments, index + 1, depth, found);
        }
        string folder = Path.Combine(root, rel);
        if (!Directory.Exists(folder) || depth >= MaxDepth)
        {
            return;
        }
        if (segment.IndexOf('*') < 0)
        {
            Expand(root, Path.Combine(rel, segment), segments, index + 1, depth + 1, found);
            return;
        }
        foreach (string dir in Directory.GetDirectories(folder))
        {
            string name = Path.GetFileName(dir);
            if (name == "node_modules" || name.StartsWith("."))
            {
                continue;
            }
            if (segment == "**")
            {
                Expand(root, Path.Combine(rel, name), segments, index, depth + 1, found);
            }
            else if (WildMatch(segment, name))
            {
                Expand(root, Path.Combine(rel, name), segments, index + 1, depth + 1, found);
            }
        }
    }

    public static bool WildMatch(string pattern, string name)
    {
        string[] parts = pattern.Split('*');
        int at = 0;
        for (int i = 0; i < parts.Length; i++)
        {
            if (i == 0)
            {
                if (!name.StartsWith(parts[0], StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }
                at = parts[0].Length;
                continue;
            }
            int found = parts[i].Length == 0 ? name.Length : name.IndexOf(parts[i], at, StringComparison.OrdinalIgnoreCase);
            if (found < 0)
            {
                return false;
            }
            if (i == parts.Length - 1 && parts[i].Length > 0 && !name.EndsWith(parts[i], StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            at = found + parts[i].Length;
        }
        return true;
    }

    /// <summary>The first dependency (name=value) the mirror cannot resolve: file:, link:, portal: or a relative path that is not the root or a member; null when there is none.</summary>
    public static string ExternalDependency(string root, List<string> members)
    {
        foreach (string member in members)
        {
            Dictionary<string, object> package = ReadJson(Path.Combine(root, member, "package.json"));
            if (package == null)
            {
                continue;
            }
            foreach (string field in DependencyFields)
            {
                object deps;
                Dictionary<string, object> table = package.TryGetValue(field, out deps) ? deps as Dictionary<string, object> : null;
                if (table == null)
                {
                    continue;
                }
                foreach (KeyValuePair<string, object> dep in table)
                {
                    string value = dep.Value as string;
                    string path = PathOf(value);
                    if (path == null)
                    {
                        continue;
                    }
                    string target = Path.GetFullPath(Path.Combine(root, member, path.Replace('/', '\\'))).TrimEnd('\\');
                    bool known = false;
                    foreach (string m in members)
                    {
                        if (string.Equals(Path.GetFullPath(Path.Combine(root, m)).TrimEnd('\\'), target, StringComparison.OrdinalIgnoreCase))
                        {
                            known = true;
                        }
                    }
                    if (!known)
                    {
                        return dep.Key + "=" + value;
                    }
                }
            }
        }
        return null;
    }

    /// <summary>The folder a file:/link:/portal: or relative dependency value points to, or null for a registry or workspace: value.</summary>
    static string PathOf(string value)
    {
        if (value == null)
        {
            return null;
        }
        foreach (string prefix in new string[] { "file:", "link:", "portal:" })
        {
            if (value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                return value.Substring(prefix.Length);
            }
        }
        if (value.StartsWith("./") || value.StartsWith("../") || value.StartsWith("/") || value.StartsWith(".\\") || value.StartsWith("..\\"))
        {
            return value;
        }
        return null;
    }

    static Dictionary<string, object> ReadJson(string file)
    {
        try
        {
            return new JavaScriptSerializer().DeserializeObject(File.ReadAllText(file)) as Dictionary<string, object>;
        }
        catch
        {
            return null;
        }
    }

    // ---- running the real bun ----

    static int Run(string real, string arguments, string cwd)
    {
        ProcessStartInfo start = new ProcessStartInfo(real, arguments);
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
            end = s.IndexOf(' ');
            if (end < 0)
            {
                end = s.Length;
            }
        }
        return s.Substring(end).TrimStart();
    }
}
