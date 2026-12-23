// eventwatch.exe: the daemon's one long-lived reader of the Windows event logs (guest/audit/event-feed.ts). Windows
// tells it of new events, so nothing is started to look for them.
//
//   eventwatch.exe <name> <log> <predicate> <from> [the same four again ...]
//     predicate  XPath inside System[...], e.g. (EventID=4688)
//     from       a record id to go on after, "new" (only what comes now) or "recent" (the newest 20, then new ones)
// A subscription's position is how far its whole log has been read, not its last matching event: unrelated records
// that are overwritten later must not count as lost.
//
// Standard output, one line each:
//   S <name> <last id>                   its position: at the start, and when only unrelated records came
//   ready                                every subscription is live
//   B <name> <last id> <lost> <base64>   up to 500 events as their XML (UTF-8), oldest first; lost: records Windows
//                                        overwrote before they were read
// Base64 keeps one batch to one line whatever a program put on its command line. It ends when its standard input does.
using System;
using System.Collections.Generic;
using System.Diagnostics.Eventing.Reader;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;

internal static class EventWatch
{
    private const int BatchMax = 500;
    private const int Recent = 20;
    // A burst becomes a few batches, not one line for each event.
    private const int GatherMs = 1000;
    // A notification Windows drops (it does when a log is cleared) is made up for by looking anyway.
    private const int LookAnywayMs = 60000;

    private sealed class Subscription
    {
        public string Name;
        public string Log;
        public string Predicate;
        public long Last;
        public EventLogWatcher Watcher;

        public EventLogQuery Query(long after, bool newestFirst)
        {
            string more = after > 0 ? " and (EventRecordID>" + after.ToString(CultureInfo.InvariantCulture) + ")" : "";
            EventLogQuery query = new EventLogQuery(Log, PathType.LogName, "*[System[" + Predicate + more + "]]");
            query.ReverseDirection = newestFirst;
            return query;
        }
    }

    private static int Main(string[] args)
    {
        if (args.Length == 0 || args.Length % 4 != 0)
        {
            Console.Error.WriteLine("usage: eventwatch <name> <log> <predicate> <from> ...");
            return 2;
        }
        Thread input = new Thread(EndWithInput);
        input.IsBackground = true;
        input.Start();
        try
        {
            Run(args);
            return 0;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine(e.Message);
            return 1;
        }
    }

    private static void EndWithInput()
    {
        Stream input = Console.OpenStandardInput();
        byte[] buffer = new byte[256];
        try
        {
            while (input.Read(buffer, 0, buffer.Length) > 0) { }
        }
        catch (IOException)
        {
            // A broken pipe is the end too.
        }
        Environment.Exit(0);
    }

    private static void Run(string[] args)
    {
        AutoResetEvent told = new AutoResetEvent(true);
        List<Subscription> all = new List<Subscription>();
        for (int i = 0; i < args.Length; i += 4)
        {
            Subscription s = new Subscription { Name = args[i], Log = args[i + 1], Predicate = args[i + 2] };
            // Subscribed before the starting point is read, so nothing falls between the two.
            s.Watcher = new EventLogWatcher(s.Query(0, false));
            s.Watcher.EventRecordWritten += delegate(object sender, EventRecordWrittenEventArgs e)
            {
                if (e.EventRecord != null) e.EventRecord.Dispose();
                told.Set();
            };
            s.Watcher.Enabled = true;
            s.Last = StartOf(s, args[i + 3]);
            SayPosition(s);
            all.Add(s);
        }
        Say("ready");
        while (true)
        {
            told.WaitOne(LookAnywayMs);
            Thread.Sleep(GatherMs);
            foreach (Subscription s in all) Drain(s);
        }
    }

    private static long StartOf(Subscription s, string from)
    {
        long after;
        if (long.TryParse(from, NumberStyles.None, CultureInfo.InvariantCulture, out after)) return after;
        if (from != "recent") return NewestIn(s.Log);
        // The record before the newest 20 matches; 0 (all of them) when the log has no more than those.
        using (EventLogReader reader = new EventLogReader(s.Query(0, true)))
        {
            for (int i = 0; i <= Recent; i++)
            {
                using (EventRecord record = reader.ReadEvent())
                {
                    if (record == null) break;
                    if (i == Recent) return record.RecordId ?? 0;
                }
            }
        }
        return 0;
    }

    /// <summary>The newest record of the whole log, matching or not; 0 in an empty one.</summary>
    private static long NewestIn(string log)
    {
        EventLogQuery query = new EventLogQuery(log, PathType.LogName, "*");
        query.ReverseDirection = true;
        using (EventLogReader reader = new EventLogReader(query))
        using (EventRecord record = reader.ReadEvent())
        {
            return record == null ? 0 : record.RecordId ?? 0;
        }
    }

    private static long Lost(Subscription s)
    {
        if (s.Last <= 0) return 0;
        long? oldest = EventLogSession.GlobalSession.GetLogInformation(s.Log, PathType.LogName).OldestRecordNumber;
        return oldest.HasValue && oldest.Value > s.Last + 1 ? oldest.Value - s.Last - 1 : 0;
    }

    private static void Drain(Subscription s)
    {
        long lost = Lost(s);
        // Taken before the matches are read, so the query below sees everything up to here.
        long newest = NewestIn(s.Log);
        int count;
        do
        {
            StringBuilder xml = new StringBuilder();
            count = 0;
            using (EventLogReader reader = new EventLogReader(s.Query(s.Last, false)))
            {
                while (count < BatchMax)
                {
                    using (EventRecord record = reader.ReadEvent())
                    {
                        if (record == null) break;
                        xml.Append(record.ToXml());
                        s.Last = record.RecordId ?? s.Last;
                        count++;
                    }
                }
            }
            if (count == 0 && lost == 0) break;
            // Blocks while the daemon is behind: the events wait in the log, not in memory.
            Say("B " + s.Name + " " + s.Last.ToString(CultureInfo.InvariantCulture) + " "
                + lost.ToString(CultureInfo.InvariantCulture) + " "
                + Convert.ToBase64String(Encoding.UTF8.GetBytes(xml.ToString())));
            lost = 0;
        }
        while (count == BatchMax);
        if (newest > s.Last)
        {
            s.Last = newest;
            SayPosition(s);
        }
    }

    private static void SayPosition(Subscription s)
    {
        Say("S " + s.Name + " " + s.Last.ToString(CultureInfo.InvariantCulture));
    }

    private static void Say(string line)
    {
        Console.Out.WriteLine(line);
        Console.Out.Flush();
    }
}
