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

    /// <summary>The string value after a key found at `index` (past the key's closing quote): skips `:` and spaces; null if none.</summary>
    public static string StringAfterKey(string text, int index)
    {
        try
        {
            MiniJson json = new MiniJson(text);
            json.at = index;
            json.Space();
            json.Expect(':');
            json.Space();
            return json.Str();
        }
        catch (Exception)
        {
            return null;
        }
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
    private const uint JobObjectQuery = 0x0004;    private const long StatusMaxAgeMs = 5L * 60 * 1000;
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
        public static extern bool CloseHandle(IntPtr handle);    }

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
                output = PreFile();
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
        bool truncated;
        string tail;
        string text = ReadText(MaxInput, out tail, out truncated);
        return truncated ? null : Parse(text);
    }

    private const int TailBytes = 64 * 1024;

    /// <summary>
    /// Stdin as text. Up to `max` bytes are kept whole. When there is more, `truncated` is true, the text is only the
    /// first `max` bytes, `tail` is the LAST 64 KB of the whole input (a rolling buffer: the rest is read and dropped,
    /// so the sender never meets a closed pipe and a huge Write costs no memory). A read that fails also counts as
    /// truncated (with an empty tail): the caller then refuses what it cannot see.
    /// </summary>
    private static string ReadText(int max, out string tail, out bool truncated)
    {
        truncated = false;
        tail = "";
        try
        {
            using (Stream stdin = Console.OpenStandardInput())
            using (MemoryStream head = new MemoryStream())
            {
                byte[] buffer = new byte[64 * 1024];
                byte[] ring = null;
                int ringAt = 0;
                long ringFilled = 0;
                int n;
                while ((n = stdin.Read(buffer, 0, buffer.Length)) > 0)
                {
                    if (!truncated && head.Length + n <= max)
                    {
                        head.Write(buffer, 0, n);
                        continue;
                    }
                    if (!truncated)
                    {
                        truncated = true;
                        int room = (int)(max - head.Length);
                        head.Write(buffer, 0, room);
                        ring = new byte[TailBytes];
                    }
                    // Roll every byte of the input after the head into the ring.
                    for (int i = 0; i < n; i++)
                    {
                        ring[ringAt] = buffer[i];
                        ringAt = (ringAt + 1) % ring.Length;
                    }
                    ringFilled += n;
                }
                if (truncated)
                {
                    int have = (int)Math.Min(ringFilled, ring.Length);
                    byte[] ordered = new byte[have];
                    int start = (ringAt - have + ring.Length) % ring.Length;
                    for (int i = 0; i < have; i++)
                    {
                        ordered[i] = ring[(start + i) % ring.Length];
                    }
                    tail = Encoding.UTF8.GetString(ordered, 0, have);
                }
                return Encoding.UTF8.GetString(head.GetBuffer(), 0, (int)head.Length);
            }
        }
        catch (Exception)
        {
            truncated = true;
            tail = "";
            return "";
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
        // File.Exists first: a missing file must not throw (the first exception thrown costs about 50 ms).
        if (!File.Exists(file))
        {
            return null;
        }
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
        if (!string.IsNullOrEmpty(fake) && Environment.GetEnvironmentVariable("AGENTNOTICE_TEST") == "1" && long.TryParse(fake, NumberStyles.None, CultureInfo.InvariantCulture, out value))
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

    /// <summary>Unix ms of "yyyy-MM-ddTHH:mm:ssZ" (what the watch writes), by hand: DateTime.TryParse costs about 70 ms on a cold start; -1 when it is not that.</summary>
    private static long IsoMs(string text)
    {
        if (text == null || text.Length < 19 || text[4] != '-' || text[7] != '-' || text[10] != 'T' || text[13] != ':' || text[16] != ':')
        {
            return -1;
        }
        int[] v = new int[6];
        int[] starts = new int[] { 0, 5, 8, 11, 14, 17 };
        int[] lengths = new int[] { 4, 2, 2, 2, 2, 2 };
        for (int i = 0; i < 6; i++)
        {
            int value = 0;
            for (int j = starts[i]; j < starts[i] + lengths[i]; j++)
            {
                if (text[j] < '0' || text[j] > '9')
                {
                    return -1;
                }
                value = value * 10 + (text[j] - '0');
            }
            v[i] = value;
        }
        if (v[1] < 1 || v[1] > 12 || v[2] < 1 || v[2] > 31 || v[3] > 23 || v[4] > 59 || v[5] > 60)
        {
            return -1;
        }
        // Days since 1970-01-01 (proleptic Gregorian, civil-from-days inverse).
        long y = v[1] <= 2 ? v[0] - 1 : v[0];
        long era = (y >= 0 ? y : y - 399) / 400;
        long yoe = y - era * 400;
        long doy = (153 * (v[1] + (v[1] > 2 ? -3 : 9)) + 2) / 5 + v[2] - 1;
        long doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        long days = era * 146097 + doe - 719468;
        return ((days * 24 + v[3]) * 60 + v[4]) * 60000 + v[5] * 1000L;
    }

    /// <summary>The flag the watch keeps while there is something to say: gone once this run has looked at it.</summary>
    private static void ClearDue()
    {
        try
        {
            string flag = Path.Combine(HygieneDir(), "notice.due");
            if (File.Exists(flag))
            {
                File.Delete(flag);
            }
        }
        catch (Exception)
        {
            // A flag that stays only costs another start of this program.
        }
    }

    private static string PostTool(Dictionary<string, object> input)
    {
        string output = PostToolMessages(input);
        // Shown, or nothing new: either way the watch sets the flag again when it finds something at its next scan.
        ClearDue();
        return output;
    }

    private static string PostToolMessages(Dictionary<string, object> input)
    {
        Dictionary<string, object> status = ReadJsonFile(Path.Combine(HygieneDir(), "status.json"));
        if (status == null)
        {
            return null;
        }
        long now = NowMs();
        long updatedMs = IsoMs(Str(status, "updatedAt"));
        if (updatedMs < 0 || now - updatedMs > StatusMaxAgeMs)
        {
            ClearDue();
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

    private static string PreFile()
    {
        bool truncated;
        string tail;
        string text = ReadText(MaxInput, out tail, out truncated);
        Dictionary<string, object> input = truncated ? null : Parse(text);
        if (input == null)
        {
            // Not Claude Code's JSON: nothing to judge. But a Write too big to keep whole (or a stdin that failed
            // to read) still may have its path in the first MB or the last 64 KB: judge that, and refuse when it
            // cannot be found. Never let a big file through.
            return truncated ? PreFileTruncated(text, tail) : null;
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
        return Decide(raw, Str(input, "cwd"));
    }

    /// <summary>The input was longer than 1 MB (or unreadable): look for the paths in its first MB and last 64 KB; deny when none is found.</summary>
    private static string PreFileTruncated(string head, string tail)
    {
        string cwd = null;
        List<string> paths = new List<string>();
        string[] parts = new string[] { head, tail };
        foreach (string part in parts)
        {
            foreach (string key in new string[] { "\"file_path\"", "\"notebook_path\"", "\"cwd\"" })
            {
                int from = 0;
                int at;
                while ((at = part.IndexOf(key, from, StringComparison.Ordinal)) >= 0)
                {
                    from = at + key.Length;
                    string value = MiniJson.StringAfterKey(part, from);
                    if (value == null)
                    {
                        continue;
                    }
                    if (key == "\"cwd\"")
                    {
                        if (cwd == null)
                        {
                            cwd = value;
                        }
                    }
                    else
                    {
                        paths.Add(value);
                    }
                }
            }
        }
        string first = null;
        foreach (string p in paths)
        {
            string verdict = Decide(p, cwd);
            if (verdict != null)
            {
                return verdict;
            }
            first = p;
        }
        if (first != null)
        {
            return null;
        }
        return Deny("This write is too large for the sandbox to check where it goes, and no file path was found in it. Write smaller pieces, inside your project folder.");
    }

    /// <summary>The verdict for one path: null = allowed, otherwise the deny JSON.</summary>
    private static string Decide(string raw, string cwd)
    {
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
        bool unsafePath;
        string full = Resolve(raw, cwd, subst, out unsafePath);
        if (unsafePath)
        {
            // A device path (\\.\, \\?\GLOBALROOT ...) or one that cannot be normalised: never let it through.
            return Deny((raw.Length > 200 ? raw.Substring(0, 200) + "..." : raw) + " is a path the sandbox cannot check, so it is refused. " + Advice(locations));
        }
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
            string d = ResolveRoot(denied, subst);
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
            string root = ResolveRoot(a, subst);
            if (root != null && Inside(full, root))
            {
                return null;
            }
        }
        return Deny(Reason(full, locations));
    }

    /// <summary>Absolute, normalised path (a subst letter replaced by its target); null when it cannot be told.</summary>
    private static string ResolveRoot(string raw, Dictionary<string, string> subst)
    {
        bool unsafePath;
        string full = Resolve(raw, null, subst, out unsafePath);
        return unsafePath ? null : full;
    }

    /// <summary>
    /// Absolute, normalised path (a subst letter replaced by its target), by hand: no length limit, `..` and `.` folded,
    /// trailing dots and spaces cut per segment (Win32 does), an NTFS stream (`:name`, `::$DATA`) cut off. A UNC path
    /// comes back as `\\server\...` (not this hook's business). `unsafePath` is true for a device path (`\\.\`,
    /// `\\?\GLOBALROOT`, `\\?\Volume{...}`) and for anything that cannot be told: the caller refuses it.
    /// </summary>
    private static string Resolve(string raw, string cwd, Dictionary<string, string> subst, out bool unsafePath)
    {
        unsafePath = false;
        try
        {
            string p = raw.Trim().Replace('/', '\\');
            // Git Bash form /c/dir -> C:\dir (raw had forward slashes)
            string original = raw.Trim();
            if (original.Length >= 2 && original[0] == '/' && char.IsLetter(original[1]) && (original.Length == 2 || original[2] == '/'))
            {
                p = char.ToUpperInvariant(original[1]) + ":" + (original.Length > 2 ? p.Substring(2) : "\\");
            }
            if (p.StartsWith("\\\\?\\", StringComparison.Ordinal) || p.StartsWith("\\\\.\\", StringComparison.Ordinal))
            {
                string rest = p.Substring(4);
                if (rest.StartsWith("UNC\\", StringComparison.OrdinalIgnoreCase))
                {
                    return "\\\\" + rest.Substring(4);
                }
                if (rest.Length >= 2 && rest[1] == ':' && char.IsLetter(rest[0]) && (rest.Length == 2 || rest[2] == '\\'))
                {
                    p = rest;
                }
                else
                {
                    unsafePath = true;
                    return null;
                }
            }
            if (p.StartsWith("\\\\", StringComparison.Ordinal))
            {
                return p;
            }
            // The drive, then everything after it with a stream suffix cut off.
            string drive = null;
            string tail = p;
            if (p.Length >= 2 && p[1] == ':' && char.IsLetter(p[0]))
            {
                drive = char.ToUpperInvariant(p[0]).ToString();
                tail = p.Substring(2);
            }
            int colon = tail.IndexOf(':');
            if (colon >= 0)
            {
                tail = tail.Substring(0, colon);
            }
            string baseDir = !string.IsNullOrEmpty(cwd) ? cwd : Environment.CurrentDirectory;
            string baseDrive = null;
            string baseTail = baseDir.Replace('/', '\\');
            if (baseTail.Length >= 2 && baseTail[1] == ':' && char.IsLetter(baseTail[0]))
            {
                baseDrive = char.ToUpperInvariant(baseTail[0]).ToString();
                baseTail = baseTail.Substring(2);
            }
            if (drive == null)
            {
                drive = baseDrive;
            }
            if (drive == null)
            {
                unsafePath = true;
                return null;
            }
            // Relative to the current folder (also "C:foo" on the current drive); a rooted path starts at the drive root.
            string joined = tail.StartsWith("\\", StringComparison.Ordinal) ? tail : (baseDrive == drive ? baseTail + "\\" + tail : "\\" + tail);
            List<string> parts = new List<string>();
            foreach (string segment in joined.Split('\\'))
            {
                string s = segment;
                if (s.Length == 0 || s == ".")
                {
                    continue;
                }
                if (s == "..")
                {
                    if (parts.Count > 0)
                    {
                        parts.RemoveAt(parts.Count - 1);
                    }
                    continue;
                }
                s = s.TrimEnd('.', ' ');
                if (s.Length == 0)
                {
                    continue;
                }
                parts.Add(s);
            }
            string target;
            string result;
            if (subst.TryGetValue(drive, out target))
            {
                // A subst drive stands for a folder: its target (C:\Mirror\F) followed by the rest.
                string rootPath = target.Replace('/', '\\').TrimEnd('\\');
                result = rootPath + (parts.Count > 0 ? "\\" + string.Join("\\", parts.ToArray()) : "");
            }
            else
            {
                result = drive + ":\\" + string.Join("\\", parts.ToArray());
            }
            return result;
        }
        catch (Exception)
        {
            // Cannot be told: refuse (the caller denies).
            unsafePath = true;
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

    private static string Advice(Dictionary<string, object> locations)
    {
        string workspace = Str(locations, "workspace") ?? "your project folder";
        string project = Str(locations, "project") ?? "<project>";
        return "Write inside your project folder (" + workspace + "), C:\\nvm\\work\\" + project + " for what cannot live on a mapped folder, or %TEMP%.";
    }

    private static string Reason(string full, Dictionary<string, object> locations)
    {
        string advice = Advice(locations);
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
