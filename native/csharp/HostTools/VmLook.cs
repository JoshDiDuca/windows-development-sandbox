// What this PC sees of a sandbox that froze, without administrator rights, for `sandbox freeze-report`: vm-cpu,
// vm-events and run-files. Each prints JSON; the caller gives up on one that takes too long. C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics.Eventing.Reader;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;

namespace AgentSandbox
{
    public static class VmLook
    {
        private const int MaxEventsPerLog = 60;
        private const int MaxEventText = 300;
        private const int MaxFileBytes = 64 * 1024;
        private const int MaxSessions = 16;

        private static readonly Regex Logs = new Regex("Hyper-V|VSmb|VMBus|SMBServer|Host-Network-Service", RegexOptions.IgnoreCase);
        private static readonly Regex NotRecorded = new Regex("(Analytic|Debug|Diagnostic|Trace)$", RegexOptions.IgnoreCase);
        private static readonly Regex Providers = new Regex("Hyper-V|VSmb|VMBus|VmSwitch|^Display$|DxgKrnl|nvlddmkm|amdkmdag|amdwddmg|igfx|WHEA|Resource-Exhaustion", RegexOptions.IgnoreCase);

        /// <summary>The CPU time each VM program and each of its threads used in `seconds`.</summary>
        public static string Cpu(int seconds)
        {
            Dictionary<string, ThreadTimes> before = new Dictionary<string, ThreadTimes>();
            Dictionary<long, long> started = new Dictionary<long, long>();
            foreach (ProcessTimes process in ProcessTable.VmPrograms(true))
            {
                started[process.Pid] = process.CpuMs;
                foreach (ThreadTimes thread in process.Threads)
                {
                    before[process.Pid + ":" + thread.Id] = thread;
                }
            }
            Thread.Sleep(seconds * 1000);
            List<object> programs = new List<object>();
            foreach (ProcessTimes process in ProcessTable.VmPrograms(true))
            {
                long at;
                if (!started.TryGetValue(process.Pid, out at))
                {
                    continue;
                }
                List<object> threads = new List<object>();
                foreach (ThreadTimes thread in process.Threads)
                {
                    ThreadTimes was;
                    if (before.TryGetValue(process.Pid + ":" + thread.Id, out was))
                    {
                        threads.Add(new Dictionary<string, object>
                        {
                            { "id", thread.Id },
                            { "ms", thread.CpuMs - was.CpuMs },
                            { "switches", Math.Max(0, thread.Switches - was.Switches) },
                            { "state", thread.State },
                            { "wait", thread.Wait },
                        });
                    }
                }
                programs.Add(new Dictionary<string, object>
                {
                    { "name", process.Name },
                    { "pid", process.Pid },
                    { "ms", process.CpuMs - at },
                    { "threads", threads },
                });
            }
            return Serializer().Serialize(programs);
        }

        /// <summary>
        /// One line of JSON per event of the last `minutes` from the logs of Hyper-V, its switch and file sharing, and
        /// from the graphics and hardware drivers in System; each line at once, so what was read is kept.
        /// </summary>
        public static void Events(int minutes, TextWriter to)
        {
            string time = "*[System[TimeCreated[timediff(@SystemTime) <= " + (minutes * 60000L).ToString(CultureInfo.InvariantCulture) + "]]]";
            IEnumerable<string> names = new string[0];
            try
            {
                names = EventLogSession.GlobalSession.GetLogNames().Where(n => Logs.IsMatch(n) && !NotRecorded.IsMatch(n));
            }
            catch (EventLogException e)
            {
                Say(to, new Dictionary<string, object> { { "log", "(list of logs)" }, { "problem", e.Message } });
            }
            foreach (string name in new[] { "System" }.Concat(names))
            {
                try
                {
                    ReadLog(name, time, to);
                }
                catch (Exception e)
                {
                    if (!(e is EventLogException) && !(e is UnauthorizedAccessException))
                    {
                        throw;
                    }
                    Say(to, new Dictionary<string, object> { { "log", name }, { "problem", e.Message } });
                }
            }
        }

        private static void ReadLog(string name, string time, TextWriter to)
        {
            EventLogQuery query = new EventLogQuery(name, PathType.LogName, time);
            query.ReverseDirection = true;
            int kept = 0;
            using (EventLogReader reader = new EventLogReader(query))
            {
                EventRecord record;
                while (kept < MaxEventsPerLog && (record = reader.ReadEvent()) != null)
                {
                    using (record)
                    {
                        string provider = record.ProviderName ?? "";
                        if (name == "System" && !Providers.IsMatch(provider))
                        {
                            continue;
                        }
                        kept++;
                        Say(to, new Dictionary<string, object>
                        {
                            { "log", name },
                            { "at", record.TimeCreated.HasValue ? record.TimeCreated.Value.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture) : "" },
                            { "id", record.Id },
                            { "level", (int)(record.Level ?? 0) },
                            { "provider", provider },
                            { "text", Text(record) },
                        });
                    }
                }
            }
        }

        private static string Text(EventRecord record)
        {
            string text;
            try
            {
                text = record.FormatDescription() ?? "";
            }
            catch (EventLogException)
            {
                text = "";
            }
            return text.Length > MaxEventText ? text.Substring(0, MaxEventText) : text;
        }

        private static void Say(TextWriter to, Dictionary<string, object> line)
        {
            to.WriteLine(Serializer().Serialize(line));
            to.Flush();
        }

        /// <summary>
        /// recorder.json and the session files of a data folder's run folder, as text. Its own program because a
        /// sandbox that froze can hold these files, and a read that hangs would hold the caller too.
        /// </summary>
        public static string RunFiles(string run)
        {
            string sessions = Path.Combine(run, "sessions");
            List<string> found = new List<string>();
            if (Plain(run, true) && Plain(sessions, true))
            {
                foreach (string file in Directory.EnumerateFiles(sessions, "*.json").Take(MaxSessions))
                {
                    string text = Read(file);
                    if (text != null)
                    {
                        found.Add(text);
                    }
                }
            }
            return Serializer().Serialize(new Dictionary<string, object>
            {
                { "recorder", Plain(run, true) ? Read(Path.Combine(run, "recorder.json")) : null },
                { "sessions", found },
            });
        }

        /// <summary>There, of the kind asked for, and not a link: the sandbox writes in this folder.</summary>
        private static bool Plain(string path, bool folder)
        {
            try
            {
                FileAttributes attributes = File.GetAttributes(path);
                return (attributes & FileAttributes.ReparsePoint) == 0 && ((attributes & FileAttributes.Directory) != 0) == folder;
            }
            catch (IOException)
            {
                return false;
            }
            catch (UnauthorizedAccessException)
            {
                return false;
            }
        }

        private static string Read(string path)
        {
            if (!Plain(path, false))
            {
                return null;
            }
            try
            {
                using (FileStream stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    byte[] bytes = new byte[MaxFileBytes + 1];
                    int length = 0;
                    int read;
                    while (length < bytes.Length && (read = stream.Read(bytes, length, bytes.Length - length)) > 0)
                    {
                        length += read;
                    }
                    return length > MaxFileBytes ? null : Encoding.UTF8.GetString(bytes, 0, length);
                }
            }
            catch (IOException)
            {
                return null;
            }
            catch (UnauthorizedAccessException)
            {
                return null;
            }
        }

        private static JavaScriptSerializer Serializer()
        {
            JavaScriptSerializer json = new JavaScriptSerializer();
            json.MaxJsonLength = 1 << 23;
            return json;
        }
    }
}
