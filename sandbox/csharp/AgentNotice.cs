// AgentNotice.exe: what Claude Code's managed-settings hooks run (docs/design/agent-hygiene-2026-12.md, package H3).
//   session-start / subagent-start  live free space of C: and the mapped folders -> additionalContext
//   post-tool                       the hygiene watch's disk warning and forgotten programs of this session
//   pre-file                        refuses Write/Edit/MultiEdit/NotebookEdit outside the allowed places
// It runs on every tool call of every agent: no walking folders, two small files at most, never a message other than
// the one JSON object, and always exit 0 on an error (a broken hook must never block the agent). C# 5.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

/// <summary>JSON to Dictionary / List / string / double / bool / null. Throws on anything malformed (callers catch).</summary>
sealed class MiniJson
{
    private readonly string text;
    private int at;

    public MiniJson(string text)
    {
        this.text = text;
    }

    public object Read()
    {
        object value = Value(0);
        Space();
        if (at != text.Length)
        {
            throw new FormatException("trailing data");
        }
        return value;
    }

    private void Space()
    {
        while (at < text.Length && (text[at] == ' ' || text[at] == '\t' || text[at] == '\n' || text[at] == '\r' || text[at] == '\ufeff'))
        {
            at++;
        }
    }

    private object Value(int depth)
    {
        if (depth > 64)
        {
            throw new FormatException("too deep");
        }
        Space();
        if (at >= text.Length)
        {
            throw new FormatException("end");
        }
        char c = text[at];
        if (c == '{')
        {
            at++;
            Dictionary<string, object> map = new Dictionary<string, object>();
            Space();
            if (At('}'))
            {
                at++;
                return map;
            }
            while (true)
            {
                Space();
                string key = Str();
                Space();
                Expect(':');
                map[key] = Value(depth + 1);
                Space();
                if (At(','))
                {
                    at++;
                    continue;
                }
                Expect('}');
                return map;
            }
        }
        if (c == '[')
        {
            at++;
            List<object> list = new List<object>();
            Space();
            if (At(']'))
            {
                at++;
                return list;
            }
            while (true)
            {
                list.Add(Value(depth + 1));
                Space();
                if (At(','))
                {
                    at++;
                    continue;
                }
                Expect(']');
                return list;
            }
        }
        if (c == '"')
        {
            return Str();
        }
        if (Word("true"))
        {
            return true;
        }
        if (Word("false"))
        {
            return false;
        }
        if (Word("null"))
        {
            return null;
        }
        int start = at;
        while (at < text.Length && "+-0123456789.eE".IndexOf(text[at]) >= 0)
        {
            at++;
        }
        if (at == start)
        {
            throw new FormatException("value");
        }
        return double.Parse(text.Substring(start, at - start), CultureInfo.InvariantCulture);
    }

    private bool At(char c)
    {
        return at < text.Length && text[at] == c;
    }

    private void Expect(char c)
    {
        if (!At(c))
        {
            throw new FormatException("expected " + c);
        }
        at++;
    }

    private bool Word(string word)
    {
        if (string.CompareOrdinal(text, at, word, 0, word.Length) == 0)
        {
            at += word.Length;
            return true;
        }
        return false;
    }

    private string Str()
    {
        Expect('"');
        StringBuilder sb = new StringBuilder();
        while (true)
        {
            if (at >= text.Length)
            {
                throw new FormatException("string");
            }
            char c = text[at++];
            if (c == '"')
            {
                return sb.ToString();
            }
            if (c != '\\')
            {
                sb.Append(c);
                continue;
            }
            if (at >= text.Length)
            {
                throw new FormatException("escape");
            }
            char e = text[at++];
            switch (e)
            {
                case 'n': sb.Append('\n'); break;
                case 't': sb.Append('\t'); break;
                case 'r': sb.Append('\r'); break;
                case 'b': sb.Append('\b'); break;
                case 'f': sb.Append('\f'); break;
                case 'u':
                    if (at + 4 > text.Length)
                    {
                        throw new FormatException("unicode");
                    }
                    sb.Append((char)int.Parse(text.Substring(at, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture));
                    at += 4;
                    break;
                default: sb.Append(e); break;
            }
        }
    }
}

static class AgentNotice
{
    private const int MaxInput = 1024 * 1024;
    private const int MaxFile = 256 * 1024;
    private const uint JobObjectQuery = 0x0004;
    private const long StatusMaxAgeMs = 5L * 60 * 1000;
    private const long DiskEveryMs = 10L * 60 * 1000;
    private const long IdleAgainMs = 6L * 60 * 60 * 1000;

    private static class NativeMethods
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool GetDiskFreeSpaceExW(string dir, out ulong available, out ulong total, out ulong free);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);

        [DllImport("kernel32.dll")]
        public static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll")]
        public static extern bool CloseHandle(IntPtr handle);
    }

    public static int Main(string[] args)
    {
        try
        {
            string mode = args.Length > 0 ? args[0] : "";
            string output = null;
            if (mode == "session-start")
            {
                output = SessionStart("SessionStart");
            }
            else if (mode == "subagent-start")
            {
                output = SessionStart("SubagentStart");
            }
            else if (mode == "post-tool")
            {
                output = PostTool(ReadInput());
            }
            else if (mode == "pre-file")
            {
                output = PreFile(ReadInput());
            }
            if (!string.IsNullOrEmpty(output))
            {
                byte[] bytes = new UTF8Encoding(false).GetBytes(output);
                using (Stream stdout = Console.OpenStandardOutput())
                {
                    stdout.Write(bytes, 0, bytes.Length);
                }
            }
        }
        catch (Exception)
        {
            // Never block the agent: say nothing.
        }
        return 0;
    }

    // ---- input, files, clock -------------------------------------------------------------------------------

    private static Dictionary<string, object> ReadInput()
    {
        try
        {
            using (Stream stdin = Console.OpenStandardInput())
            {
                byte[] buffer = new byte[MaxInput];
                int total = 0;
                int n;
                while (total < MaxInput && (n = stdin.Read(buffer, total, MaxInput - total)) > 0)
                {
                    total += n;
                }
                return Parse(Encoding.UTF8.GetString(buffer, 0, total));
            }
        }
        catch (Exception)
        {
            return null;
        }
    }

    private static Dictionary<string, object> Parse(string text)
    {
        try
        {
            // A small parser of our own: loading System.Web.Extensions costs more than the whole rest of the hook.
            return new MiniJson(text).Read() as Dictionary<string, object>;
        }
        catch (Exception)
        {
            return null;
        }
    }

    private static Dictionary<string, object> ReadJsonFile(string file)
    {
        try
        {
            using (FileStream stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                if (stream.Length > MaxFile)
                {
                    return null;
                }
                byte[] bytes = new byte[(int)stream.Length];
                int total = 0;
                int n;
                while (total < bytes.Length && (n = stream.Read(bytes, total, bytes.Length - total)) > 0)
                {
                    total += n;
                }
                return Parse(Encoding.UTF8.GetString(bytes, 0, total));
            }
        }
        catch (Exception)
        {
            return null;
        }
    }

    private static string HygieneDir()
    {
        string state = Environment.GetEnvironmentVariable("AGENT_DAEMON_STATE_DIR");
        if (string.IsNullOrEmpty(state))
        {
            string programData = Environment.GetEnvironmentVariable("ProgramData");
            state = Path.Combine(string.IsNullOrEmpty(programData) ? "C:\\ProgramData" : programData, "AgentSandboxDaemon");
        }
        return Path.Combine(state, "hygiene");
    }

    /// <summary>Unix milliseconds; AGENTNOTICE_NOW fakes the clock for the self-test.</summary>
    private static long NowMs()
    {
        string fake = Environment.GetEnvironmentVariable("AGENTNOTICE_NOW");
        long value;
        if (!string.IsNullOrEmpty(fake) && long.TryParse(fake, NumberStyles.None, CultureInfo.InvariantCulture, out value))
        {
            return value;
        }
        return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
    }

    private static string Str(Dictionary<string, object> map, string key)
    {
        object value;
        if (map != null && map.TryGetValue(key, out value) && value is string)
        {
            return (string)value;
        }
        return null;
    }

    private static double Num(Dictionary<string, object> map, string key)
    {
        object value;
        if (map != null && map.TryGetValue(key, out value) && value != null)
        {
            try
            {
                return Convert.ToDouble(value, CultureInfo.InvariantCulture);
            }
            catch (Exception)
            {
                return 0;
            }
        }
        return 0;
    }

    private static Dictionary<string, object> Map(Dictionary<string, object> map, string key)
    {
        object value;
        if (map != null && map.TryGetValue(key, out value))
        {
            return value as Dictionary<string, object>;
        }
        return null;
    }

    private static List<Dictionary<string, object>> Maps(Dictionary<string, object> map, string key)
    {
        List<Dictionary<string, object>> result = new List<Dictionary<string, object>>();
        object value;
        if (map != null && map.TryGetValue(key, out value) && value is IEnumerable && !(value is string))
        {
            foreach (object item in (IEnumerable)value)
            {
                Dictionary<string, object> entry = item as Dictionary<string, object>;
                if (entry != null)
                {
                    result.Add(entry);
                }
            }
        }
        return result;
    }

    private static List<string> Strings(Dictionary<string, object> map, string key)
    {
        List<string> result = new List<string>();
        object value;
        if (map != null && map.TryGetValue(key, out value) && value is IEnumerable && !(value is string))
        {
            foreach (object item in (IEnumerable)value)
            {
                string text = item as string;
                if (!string.IsNullOrEmpty(text))
                {
                    result.Add(text);
                }
            }
        }
        return result;
    }

    // ---- output ---------------------------------------------------------------------------------------------

    /// <summary>JSON string with everything outside printable ASCII escaped: the console code page never matters.</summary>
    private static string Quote(string text)
    {
        StringBuilder sb = new StringBuilder("\"");
        foreach (char c in text)
        {
            if (c == '"' || c == '\\')
            {
                sb.Append('\\').Append(c);
            }
            else if (c < 0x20 || c > 0x7e)
            {
                sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
            }
            else
            {
                sb.Append(c);
            }
        }
        return sb.Append('"').ToString();
    }

    private static string Context(string eventName, string text)
    {
        return "{\"hookSpecificOutput\":{\"hookEventName\":" + Quote(eventName) + ",\"additionalContext\":" + Quote(text) + "}}";
    }

    private static string Deny(string reason)
    {
        return "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\",\"permissionDecisionReason\":" + Quote(reason) + "}}";
    }

    private static string Gb(double gb)
    {
        return (gb >= 100 ? Math.Round(gb).ToString("0", CultureInfo.InvariantCulture) : gb.ToString("0.0", CultureInfo.InvariantCulture)) + " GB";
    }

    private static bool Space(string path, out double freeGb, out double totalGb)
    {
        freeGb = 0;
        totalGb = 0;
        ulong available;
        ulong total;
        ulong free;
        if (!NativeMethods.GetDiskFreeSpaceExW(path, out available, out total, out free))
        {
            return false;
        }
        freeGb = available / 1073741824.0;
        totalGb = total / 1073741824.0;
        return true;
    }

    // ---- session-start --------------------------------------------------------------------------------------

    private static string SessionStart(string eventName)
    {
        Dictionary<string, object> locations = ReadJsonFile(Path.Combine(HygieneDir(), "locations.json"));
        List<Dictionary<string, object>> list = Maps(locations, "locations");
        if (list.Count == 0)
        {
            return null;
        }
        List<string> parts = new List<string>();
        foreach (Dictionary<string, object> place in list)
        {
            string guest = Str(place, "guest");
            if (string.IsNullOrEmpty(guest))
            {
                continue;
            }
            double free;
            double total;
            if (!Space(guest, out free, out total))
            {
                continue;
            }
            string label = Str(place, "label");
            bool isC = guest.Length <= 3 && guest.StartsWith("C:", StringComparison.OrdinalIgnoreCase);
            parts.Add(
                (isC ? "C:" : guest) + (string.IsNullOrEmpty(label) ? "" : " (" + label + ")") + " " + Gb(free) + " free" + (isC ? " of " + Gb(total) : "")
            );
        }
        if (parts.Count == 0)
        {
            return null;
        }
        return Context(
            eventName,
            "Disk space now: " + string.Join(" \u00b7 ", parts.ToArray())
                + ". Bare df, Get-PSDrive, Get-Volume and fsutil show C:'s numbers for every drive letter; for a folder's real space run df -h <folder> (Git Bash) or dir <folder> (cmd)."
        );
    }

    // ---- post-tool ------------------------------------------------------------------------------------------

    private static string PostTool(Dictionary<string, object> input)
    {
        Dictionary<string, object> status = ReadJsonFile(Path.Combine(HygieneDir(), "status.json"));
        if (status == null)
        {
            return null;
        }
        long now = NowMs();
        DateTime updated;
        if (!DateTime.TryParse(Str(status, "updatedAt"), CultureInfo.InvariantCulture, DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out updated))
        {
            return null;
        }
        long updatedMs = (long)(updated - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
        if (now - updatedMs > StatusMaxAgeMs)
        {
            return null;
        }
        string sessionId = Str(input, "session_id");
        string seenFile = null;
        if (!string.IsNullOrEmpty(sessionId) && SafeId(sessionId))
        {
            seenFile = Path.Combine(Path.Combine(HygieneDir(), "seen"), sessionId + ".txt");
        }
        Dictionary<string, string> seen = ReadSeen(seenFile);
        List<string> messages = new List<string>();
        bool changed = false;

        Dictionary<string, object> disk = Map(status, "disk");
        string level = Str(disk, "level");
        if (disk != null && (level == "warn" || level == "low"))
        {
            string last;
            long lastMs;
            if (!(seen.TryGetValue("disk", out last) && long.TryParse(last, NumberStyles.None, CultureInfo.InvariantCulture, out lastMs) && now - lastMs < DiskEveryMs && now >= lastMs))
            {
                StringBuilder sb = new StringBuilder();
                sb.Append("C: (the sandbox's " + Math.Round(Num(disk, "totalGb")).ToString("0", CultureInfo.InvariantCulture) + " GB disk, wiped on close) has " + Gb(Num(disk, "freeGb")) + " free.");
                List<Dictionary<string, object>> growing = Maps(disk, "growing");
                if (growing.Count > 0)
                {
                    Dictionary<string, object> top = growing[0];
                    sb.Append(" Growing fastest: " + Str(top, "path") + " (+" + Gb(Num(top, "grewGb")) + " in " + ((int)Num(top, "minutes")).ToString(CultureInfo.InvariantCulture) + " min, " + Gb(Num(top, "sizeGb")) + " now). Delete what you no longer need there; keep your work in your project folder.");
                }
                List<Dictionary<string, object>> cleaned = Maps(disk, "cleaned");
                if (cleaned.Count > 0)
                {
                    string newest = Str(cleaned[cleaned.Count - 1], "at") ?? "";
                    string before;
                    seen.TryGetValue("cleaned", out before);
                    if (before != newest)
                    {
                        sb.Append(" The sandbox cleaned old temp files and download caches.");
                        seen["cleaned"] = newest;
                    }
                }
                messages.Add(sb.ToString());
                seen["disk"] = now.ToString(CultureInfo.InvariantCulture);
                changed = true;
            }
        }

        string idleText = IdleMessage(status, seen, now, ref changed);
        if (idleText != null)
        {
            messages.Add(idleText);
        }
        if (changed && seenFile != null)
        {
            WriteSeen(seenFile, seen, now);
        }
        if (messages.Count == 0)
        {
            return null;
        }
        return Context("PostToolUse", "[sandbox] " + string.Join(" ", messages.ToArray()));
    }

    /// <summary>[A-Za-z0-9-]{1,64} (no Regex: loading it costs 30 ms).</summary>
    private static bool SafeId(string id)
    {
        if (id.Length < 1 || id.Length > 64)
        {
            return false;
        }
        foreach (char c in id)
        {
            if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-'))
            {
                return false;
            }
        }
        return true;
    }

    private static string IdleMessage(Dictionary<string, object> status, Dictionary<string, string> seen, long now, ref bool changed)
    {
        Dictionary<string, object> mine = null;
        foreach (Dictionary<string, object> session in Maps(status, "sessions"))
        {
            string job = Str(session, "job");
            if (!string.IsNullOrEmpty(job) && InJob(job))
            {
                mine = session;
                break;
            }
        }
        if (mine == null)
        {
            return null;
        }
        List<string> items = new List<string>();
        foreach (Dictionary<string, object> p in Maps(mine, "idle"))
        {
            string key = "idle:" + ((long)Num(p, "pid")).ToString(CultureInfo.InvariantCulture) + "|" + Str(p, "start");
            string last;
            long lastMs;
            if (seen.TryGetValue(key, out last) && long.TryParse(last, NumberStyles.None, CultureInfo.InvariantCulture, out lastMs) && now >= lastMs && now - lastMs < IdleAgainMs)
            {
                continue;
            }
            int minutes = (int)Num(p, "minutes");
            string age = minutes >= 60 ? (minutes / 60).ToString(CultureInfo.InvariantCulture) + " h " + (minutes % 60).ToString(CultureInfo.InvariantCulture) + " min" : minutes.ToString(CultureInfo.InvariantCulture) + " min";
            string command = Str(p, "command") ?? "";
            if (command.Length > 120)
            {
                command = command.Substring(0, 120) + "...";
            }
            items.Add("pid " + ((long)Num(p, "pid")).ToString(CultureInfo.InvariantCulture) + " " + Str(p, "name") + " (" + age + ") " + command);
            seen[key] = now.ToString(CultureInfo.InvariantCulture);
            changed = true;
            if (items.Count >= 8)
            {
                break;
            }
        }
        if (items.Count == 0)
        {
            return null;
        }
        return "Programs started in this session have done nothing for 2 h or more: " + string.Join("; ", items.ToArray()) + ". End the ones you no longer need: taskkill /PID <pid> /T /F.";
    }

    private static bool InJob(string name)
    {
        IntPtr job = NativeMethods.OpenJobObjectW(JobObjectQuery, false, name);
        if (job == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            bool inJob;
            return NativeMethods.IsProcessInJob(NativeMethods.GetCurrentProcess(), job, out inJob) && inJob;
        }
        finally
        {
            NativeMethods.CloseHandle(job);
        }
    }

    private static Dictionary<string, string> ReadSeen(string file)
    {
        Dictionary<string, string> seen = new Dictionary<string, string>();
        if (file == null)
        {
            return seen;
        }
        try
        {
            FileInfo info = new FileInfo(file);
            if (!info.Exists || info.Length > 64 * 1024)
            {
                return seen;
            }
            foreach (string line in File.ReadAllLines(file, Encoding.UTF8))
            {
                int tab = line.IndexOf('\t');
                if (tab > 0)
                {
                    seen[line.Substring(0, tab)] = line.Substring(tab + 1);
                }
            }
        }
        catch (Exception)
        {
            // An unreadable seen file means "nothing shown yet".
        }
        return seen;
    }

    private static void WriteSeen(string file, Dictionary<string, string> seen, long now)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file));
            StringBuilder sb = new StringBuilder();
            int count = 0;
            foreach (KeyValuePair<string, string> pair in seen)
            {
                long at;
                // Idle entries older than the re-show time carry nothing: drop them so the file stays small.
                if (pair.Key.StartsWith("idle:", StringComparison.Ordinal) && long.TryParse(pair.Value, NumberStyles.None, CultureInfo.InvariantCulture, out at) && now - at > IdleAgainMs)
                {
                    continue;
                }
                if (++count > 500)
                {
                    break;
                }
                sb.Append(pair.Key).Append('\t').Append(pair.Value).Append('\n');
            }
            string tmp = file + "." + Environment.TickCount.ToString(CultureInfo.InvariantCulture) + ".tmp";
            File.WriteAllText(tmp, sb.ToString(), new UTF8Encoding(false));
            try
            {
                if (File.Exists(file))
                {
                    File.Delete(file);
                }
                File.Move(tmp, file);
            }
            catch (IOException)
            {
                File.Delete(tmp);
            }
        }
        catch (Exception)
        {
            // Seen-state is best effort: at worst a message shows twice.
        }
    }

    // ---- pre-file -------------------------------------------------------------------------------------------

    private static string PreFile(Dictionary<string, object> input)
    {
        if (input == null)
        {
            return null;
        }
        Dictionary<string, object> toolInput = Map(input, "tool_input");
        string raw = Str(toolInput, "file_path");
        if (string.IsNullOrEmpty(raw))
        {
            raw = Str(toolInput, "notebook_path");
        }
        if (string.IsNullOrEmpty(raw))
        {
            return null;
        }
        Dictionary<string, object> locations = ReadJsonFile(Path.Combine(HygieneDir(), "locations.json"));
        if (locations == null)
        {
            return null;
        }
        Dictionary<string, string> subst = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (Dictionary<string, object> s in Maps(locations, "subst"))
        {
            string letter = Str(s, "letter");
            string target = Str(s, "target");
            if (!string.IsNullOrEmpty(letter) && !string.IsNullOrEmpty(target))
            {
                subst[letter.Substring(0, 1)] = target;
            }
        }
        string full = Resolve(raw, Str(input, "cwd"), subst);
        if (full == null)
        {
            return null;
        }
        // Not a local drive letter (a UNC path ...): not this hook's business.
        if (full.Length < 3 || full[1] != ':')
        {
            return null;
        }
        foreach (string denied in Strings(locations, "denied"))
        {
            string d = Resolve(denied, null, subst);
            if (d != null && Inside(full, d))
            {
                return Deny(Reason(full, locations));
            }
        }
        List<string> allowed = Strings(locations, "allowed");
        string temp = Environment.GetEnvironmentVariable("TEMP");
        string tmp = Environment.GetEnvironmentVariable("TMP");
        string profile = Environment.GetEnvironmentVariable("USERPROFILE");
        string claudeConfig = Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR");
        if (!string.IsNullOrEmpty(temp)) allowed.Add(temp);
        if (!string.IsNullOrEmpty(tmp)) allowed.Add(tmp);
        if (!string.IsNullOrEmpty(profile)) allowed.Add(Path.Combine(profile, ".claude"));
        if (!string.IsNullOrEmpty(claudeConfig)) allowed.Add(claudeConfig);
        foreach (string a in allowed)
        {
            string root = Resolve(a, null, subst);
            if (root != null && Inside(full, root))
            {
                return null;
            }
        }
        return Deny(Reason(full, locations));
    }

    /// <summary>Absolute, normalised path (a subst letter replaced by its target); null when it cannot be told.</summary>
    private static string Resolve(string raw, string cwd, Dictionary<string, string> subst)
    {
        try
        {
            string p = raw.Trim();
            if (p.StartsWith("\\\\?\\", StringComparison.Ordinal) && p.Length > 4 && !p.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase))
            {
                p = p.Substring(4);
            }
            // Git Bash form /c/dir -> C:\dir
            if (p.Length >= 2 && p[0] == '/' && char.IsLetter(p[1]) && (p.Length == 2 || p[2] == '/'))
            {
                p = char.ToUpperInvariant(p[1]) + ":" + (p.Length > 2 ? p.Substring(2) : "\\");
            }
            p = p.Replace('/', '\\');
            if (!Path.IsPathRooted(p) || (p.Length >= 1 && p[0] == '\\' && !(p.Length > 1 && p[1] == '\\')))
            {
                string baseDir = !string.IsNullOrEmpty(cwd) ? cwd : Environment.CurrentDirectory;
                if (p.Length >= 1 && p[0] == '\\' && !(p.Length > 1 && p[1] == '\\'))
                {
                    // Rooted on the current drive.
                    string drive = Path.GetPathRoot(Path.GetFullPath(baseDir));
                    p = drive.TrimEnd('\\') + p;
                }
                else
                {
                    p = Path.Combine(baseDir, p);
                }
            }
            p = Path.GetFullPath(p);
            string target;
            if (p.Length >= 2 && p[1] == ':' && subst.TryGetValue(p.Substring(0, 1), out target))
            {
                p = Path.GetFullPath(Path.Combine(target, p.Length > 3 ? p.Substring(3) : ""));
            }
            return p;
        }
        catch (Exception)
        {
            return null;
        }
    }

    /// <summary>Separator-terminated prefix match, case-insensitive: C:\AgentProjectsX is not inside C:\AgentProjects.</summary>
    private static bool Inside(string path, string root)
    {
        string r = root.TrimEnd('\\');
        if (string.Equals(path.TrimEnd('\\'), r, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return path.StartsWith(r + "\\", StringComparison.OrdinalIgnoreCase);
    }

    private static string Reason(string full, Dictionary<string, object> locations)
    {
        string workspace = Str(locations, "workspace") ?? "your project folder";
        string project = Str(locations, "project") ?? "<project>";
        string advice = "Write inside your project folder (" + workspace + "), C:\\nvm\\work\\" + project + " for what cannot live on a mapped folder, or %TEMP%.";
        if (full.StartsWith("C:", StringComparison.OrdinalIgnoreCase))
        {
            double free;
            double total;
            string size = Space("C:\\", out free, out total) ? Math.Round(total).ToString("0", CultureInfo.InvariantCulture) + " GB " : "";
            return full + " is outside your project folder, on C: (the sandbox's own " + size + "disk, lost when it closes). " + advice;
        }
        return full + " is not in a folder the sandbox keeps for you. " + advice;
    }
}
