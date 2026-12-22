// What an npm-style batch launcher (npm.cmd, a corepack or npm "cmd-shim" .cmd) runs, so that it can be started with
// CreateProcess and the caller's argument string left untouched (compiled into NodePmShim.exe and JobRun.exe). A batch
// file in between has cmd.exe read the arguments again: `react@^18` loses its ^, `a&b` runs `b`, `a>=2` writes a file.
// Compiled inside the sandbox with csc.exe (C# 5).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;

static class NodeLauncher
{
    const long MaxFileBytes = 64 * 1024;
    const int PrefixMs = 30000;

    public sealed class Target
    {
        /// <summary>The program to start: node.exe, or the .exe the launcher names.</summary>
        public string Program;
        /// <summary>What goes before the caller's arguments (the script, flags), already quoted; may be empty.</summary>
        public string Before;

        public string Arguments(string raw)
        {
            if (Before.Length == 0)
            {
                return raw;
            }
            return raw.Length == 0 ? Before : Before + " " + raw;
        }
    }

    /// <summary>What `launcher` (a .cmd or .bat) starts, or null when it is not a launcher understood here.</summary>
    public static Target Resolve(string launcher)
    {
        try
        {
            string full = Path.GetFullPath(launcher);
            string dir = Path.GetDirectoryName(full);
            FileInfo info = new FileInfo(full);
            if (!info.Exists || info.Length > MaxFileBytes)
            {
                return null;
            }
            string name = Path.GetFileNameWithoutExtension(full).ToLowerInvariant();
            if ((name == "npm" || name == "npx") && File.Exists(NpmScript(dir, name)))
            {
                return Npm(dir, name);
            }
            return Parse(dir, File.ReadAllLines(full));
        }
        catch (Exception)
        {
            return null; // unreadable or odd: the caller decides what it can still do safely
        }
    }

    /// <summary>
    /// Whether cmd.exe passes this argument string through a batch file's %* unchanged: nothing it reads as an operator,
    /// an escape or a variable.
    /// </summary>
    public static bool SafeForCmd(string raw)
    {
        return raw.IndexOfAny(new char[] { '^', '&', '|', '<', '>', '%', '!', '(', ')', '\r', '\n' }) < 0;
    }

    /// <summary>The first `name` (with .exe, .cmd or .bat) on PATH outside `skipDir` and the node shim folders.</summary>
    public static string FindOnPath(string name, string[] extensions, string skipDir)
    {
        string path = Environment.GetEnvironmentVariable("PATH") ?? "";
        string skip = Key(skipDir);
        foreach (string part in path.Split(';'))
        {
            string folder = part.Trim().Trim('"');
            if (folder.Length == 0)
            {
                continue;
            }
            try
            {
                string key = Key(folder);
                if (key == skip || key.EndsWith("\\shims\\node-pm", StringComparison.Ordinal) || !Path.IsPathRooted(folder))
                {
                    continue;
                }
                foreach (string extension in extensions)
                {
                    string file = Path.Combine(folder, name + extension);
                    if (File.Exists(file))
                    {
                        return file;
                    }
                }
            }
            catch (ArgumentException)
            {
                // a PATH entry that is no path
            }
        }
        return null;
    }

    static string Key(string folder)
    {
        return (folder ?? "").Replace('/', '\\').TrimEnd('\\').ToLowerInvariant();
    }

    static string Quoted(string s)
    {
        return "\"" + s + "\"";
    }

    static string NodeBeside(string dir)
    {
        string beside = Path.Combine(dir, "node.exe");
        return File.Exists(beside) ? beside : FindOnPath("node", new string[] { ".exe" }, "");
    }

    static string NpmScript(string dir, string name)
    {
        return Path.Combine(dir, "node_modules\\npm\\bin\\" + name + "-cli.js");
    }

    /// <summary>npm.cmd / npx.cmd: a newer npm installed globally under the configured prefix wins over node's own.</summary>
    static Target Npm(string dir, string name)
    {
        string node = NodeBeside(dir);
        if (node == null)
        {
            return null;
        }
        string script = NpmScript(dir, name);
        string prefixJs = Path.Combine(dir, "node_modules\\npm\\bin\\npm-prefix.js");
        if (File.Exists(prefixJs) && PrefixMayDiffer(dir))
        {
            string prefix = Prefix(node, prefixJs);
            if (prefix != null && File.Exists(NpmScript(prefix, name)))
            {
                script = NpmScript(prefix, name);
            }
        }
        Target target = new Target();
        target.Program = node;
        target.Before = Quoted(script);
        return target;
    }

    /// <summary>
    /// Asking npm for its prefix costs a node start, and without any setting of it the answer is node's own folder: it is
    /// asked only when a variable or one of npm's config files names a prefix (or another config file).
    /// </summary>
    static bool PrefixMayDiffer(string dir)
    {
        foreach (string variable in new string[] { "npm_config_prefix", "npm_config_globalconfig", "npm_config_userconfig", "PREFIX" })
        {
            if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable(variable)))
            {
                return true;
            }
        }
        string home = Environment.GetEnvironmentVariable("USERPROFILE") ?? "";
        string[] files = { Path.Combine(dir, "node_modules\\npm\\npmrc"), Path.Combine(dir, "etc\\npmrc"), home.Length == 0 ? "" : Path.Combine(home, ".npmrc") };
        foreach (string file in files)
        {
            if (file.Length == 0 || !File.Exists(file))
            {
                continue;
            }
            if (new FileInfo(file).Length > MaxFileBytes)
            {
                return true;
            }
            foreach (string line in File.ReadAllLines(file))
            {
                string t = line.Trim();
                if (t.StartsWith("prefix", StringComparison.OrdinalIgnoreCase) || t.StartsWith("globalconfig", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
        }
        return false;
    }

    static string Prefix(string node, string prefixJs)
    {
        ProcessStartInfo start = new ProcessStartInfo(node, Quoted(prefixJs));
        start.UseShellExecute = false;
        start.RedirectStandardOutput = true;
        using (Process p = Process.Start(start))
        {
            System.Threading.Tasks.Task<string> output = p.StandardOutput.ReadToEndAsync();
            if (!p.WaitForExit(PrefixMs))
            {
                try
                {
                    p.Kill();
                }
                catch (Exception)
                {
                    // already gone
                }
                return null;
            }
            if (p.ExitCode != 0)
            {
                return null;
            }
            string[] lines = output.Result.Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            return lines.Length == 0 ? null : lines[lines.Length - 1].Trim();
        }
    }

    /// <summary>
    /// The generic launchers: the last line ending in %* is `"node" [flags] "script" %*` (corepack, npm's cmd-shim, which
    /// puts `... &amp; ` in front) or `"...\program.exe" %*`. A launcher that sets variables for its program is left alone.
    /// </summary>
    static Target Parse(string dir, string[] lines)
    {
        string run = null;
        foreach (string line in lines)
        {
            string t = line.Trim();
            Match set = Regex.Match(t, "^@?SET\\s+\"?([A-Za-z0-9_]+)=(.*?)\"?$", RegexOptions.IgnoreCase);
            if (set.Success)
            {
                string variable = set.Groups[1].Value.ToLowerInvariant();
                string value = set.Groups[2].Value.ToLowerInvariant();
                if (variable == "_prog" ? value != "node" && value != "%dp0%\\node.exe" : variable != "pathext" && variable != "dp0")
                {
                    return null;
                }
            }
            if (t.EndsWith("%*", StringComparison.Ordinal))
            {
                run = t;
            }
        }
        if (run == null)
        {
            return null;
        }
        int chain = run.LastIndexOf(" & ", StringComparison.Ordinal);
        if (chain >= 0)
        {
            run = run.Substring(chain + 3);
        }
        List<string> words = new List<string>();
        foreach (Match m in Regex.Matches(run.TrimStart('@', ' '), "\"([^\"]*)\"|([^\\s\"]+)"))
        {
            words.Add(m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value);
        }
        if (words.Count < 2 || words[words.Count - 1] != "%*")
        {
            return null;
        }
        string first = words[0].ToLowerInvariant();
        bool node = first == "node" || first == "node.exe" || first == "%_prog%" || first == "%~dp0\\node.exe" || first == "%dp0%\\node.exe";
        Target target = new Target();
        target.Program = node ? NodeBeside(dir) : Expand(words[0], dir);
        if (target.Program == null || (!node && (!target.Program.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) || !File.Exists(target.Program))))
        {
            return null;
        }
        List<string> before = new List<string>();
        bool script = false;
        for (int i = 1; i < words.Count - 1; i++)
        {
            if (words[i].StartsWith("-", StringComparison.Ordinal))
            {
                before.Add(words[i]);
                continue;
            }
            string file = Expand(words[i], dir);
            if (file == null || !File.Exists(file))
            {
                return null;
            }
            script = true;
            before.Add(Quoted(file));
        }
        if (node && !script)
        {
            return null;
        }
        target.Before = string.Join(" ", before.ToArray());
        return target;
    }

    /// <summary>%~dp0 and %dp0% as the launcher's folder; null when another variable is left (or it is not a full path).</summary>
    static string Expand(string word, string dir)
    {
        string folder = dir.TrimEnd('\\') + "\\";
        string s = Regex.Replace(word, "%~dp0\\\\?|%dp0%\\\\?", delegate(Match m) { return folder; }, RegexOptions.IgnoreCase);
        if (s.IndexOf('%') >= 0 || !Path.IsPathRooted(s))
        {
            return null;
        }
        return Path.GetFullPath(s);
    }
}
