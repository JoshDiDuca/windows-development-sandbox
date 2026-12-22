// Every running program with when it started, who started it, how long its command line really is, and how it ended.
// Programs.cs calls Round once a second on its watching thread. Command lines are read on a thread of their own: the
// start is on record before its text is read, and a program that does not let itself be read holds up nothing else. C# 5.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

/// <summary>One program. Its fields change only under ProgramTable's lock; Handle belongs to the watching thread.</summary>
sealed class ProgramEntry
{
    public const int NotRead = -1;

    public long Number;
    public int Id;
    public int Parent;
    public string ParentName = "";
    public string Name = "?";
    public DateTime Started;
    /// <summary>It ran before the recorder did: known for its text, not offered as a start.</summary>
    public bool Before;
    /// <summary>The real length of its command line, or NotRead.</summary>
    public int Characters = NotRead;
    /// <summary>The start of it, without credentials.</summary>
    public string Text = "";
    public string Waits = "";
    public DateTime? Ended;
    public int? ExitCode;
    public long ChangedMs;
    public IntPtr Handle;

    /// <summary>"[26600 characters] bash.exe -c ...", as the record and the snapshot show it.</summary>
    public string Command()
    {
        return Characters == NotRead ? "[length not read]" : "[" + Characters.ToString(CultureInfo.InvariantCulture) + " characters] " + Text;
    }
}

sealed class ProgramTable
{
    // A program that started 3 minutes before the shares stopped (the PC's SUSPECT_MS) is still offered once the
    // snapshot has its waits.
    private const int KeepMs = 200 * 1000;
    private const int MaxRecent = 600;
    private const int MaxOffered = 300;
    private const int MaxHandles = 2048;
    private const int MaxText = 200;
    private const int MaxQueue = 4096;
    private const int ReaderStuckMs = 5000;
    private const int MaxReaders = 4;

    [DllImport("psapi.dll", SetLastError = true)]
    private static extern bool EnumProcesses([Out] int[] ids, int bytes, out int used);

    private readonly object gate = new object();
    private readonly Dictionary<int, ProgramEntry> known = new Dictionary<int, ProgramEntry>();
    private readonly LinkedList<ProgramEntry> recent = new LinkedList<ProgramEntry>();
    private readonly Queue<ProgramEntry> unread = new Queue<ProgramEntry>();
    private readonly Func<int, string> readCommand;
    private readonly int[] ids = new int[8192];
    private long numbers;
    private int handles;
    private bool first = true;
    private int readers;
    private int currentReader;
    private long readingSince = -1;

    /// <param name="readCommand">Test seam: the command line of a program id; null: ask Windows.</param>
    public ProgramTable(Func<int, string> readCommand)
    {
        this.readCommand = readCommand;
        StartReader();
    }

    public int Count { get; private set; }

    /// <summary>One look at the programs; returns a line per start (+) and end (-) since the last one.</summary>
    public List<string> Round()
    {
        List<string> changes = new List<string>();
        NoteEnds(changes);
        int used;
        if (!EnumProcesses(ids, ids.Length * 4, out used))
        {
            return changes;
        }
        HashSet<int> now = new HashSet<int>(ids.Take(used / 4));
        // Only this thread changes `known`, so it may read it without the lock.
        foreach (ProgramEntry gone in known.Values.Where(e => !now.Contains(e.Id)).ToList())
        {
            if (gone.Ended == null)
            {
                End(gone, DateTime.UtcNow, null, changes);
            }
            lock (gate)
            {
                known.Remove(gone.Id);
            }
        }
        foreach (int id in now)
        {
            ProgramEntry old;
            // An ended program stays listed while anyone holds a handle to it; its id can also be in use again.
            if (known.TryGetValue(id, out old) && old.Ended == null)
            {
                continue;
            }
            ProgramEntry entry = Look(id);
            if (old == null || (entry.Handle != IntPtr.Zero && entry.Started != old.Started))
            {
                Add(entry, changes);
            }
            else if (entry.Handle != IntPtr.Zero)
            {
                ProcessLook.CloseHandle(entry.Handle);
            }
        }
        Count = now.Count;
        first = false;
        Trim();
        ReplaceStuckReader();
        return changes;
    }

    /// <summary>What a snapshot found the threads of each program waiting for.</summary>
    public void NoteWaits(Dictionary<int, string> waits)
    {
        lock (gate)
        {
            foreach (ProgramEntry entry in known.Values)
            {
                string found;
                if (entry.Ended == null && waits.TryGetValue(entry.Id, out found))
                {
                    entry.Waits = found;
                }
            }
        }
    }

    /// <summary>The command of a program as read when it started: never asks the program again.</summary>
    public string CommandOf(int id)
    {
        lock (gate)
        {
            ProgramEntry entry;
            return known.TryGetValue(id, out entry) ? entry.Command() : "";
        }
    }

    /// <summary>
    /// Programs that started or ended in the last 200 seconds, for the PC, from memory: those still running first when there
    /// are too many.
    /// </summary>
    public object[] Offered()
    {
        lock (gate)
        {
            return recent.OrderBy(e => e.Ended == null ? 0 : 1).ThenByDescending(e => e.Number)
                .Take(MaxOffered).OrderBy(e => e.Number).Select(e => Describe(e)).ToArray();
        }
    }

    /// <summary>The same as lines for the sandbox's own record.</summary>
    public List<string> Lines()
    {
        lock (gate)
        {
            return recent.Select(e => (e.Before ? "ran before, " : Local(e.Started) + " + ") + e.Id + " " + e.Name
                + (e.Ended == null ? ", still running " : ", ended " + Local(e.Ended.Value) + " ") + e.Command()).ToList();
        }
    }

    private static object Describe(ProgramEntry entry)
    {
        Dictionary<string, object> program = new Dictionary<string, object>();
        program["n"] = entry.Number;
        program["pid"] = entry.Id;
        program["parent"] = entry.Parent;
        program["parentName"] = entry.ParentName;
        program["name"] = entry.Name;
        program["startedUtc"] = Iso(entry.Started);
        program["characters"] = entry.Characters;
        program["text"] = entry.Text;
        program["waits"] = entry.Waits;
        if (entry.Ended != null)
        {
            program["endedUtc"] = Iso(entry.Ended.Value);
            if (entry.ExitCode != null)
            {
                program["exitCode"] = entry.ExitCode.Value;
            }
        }
        return program;
    }

    private static string Iso(DateTime utc)
    {
        return utc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
    }

    private static string Local(DateTime utc)
    {
        return utc.ToLocalTime().ToString("HH:mm:ss", CultureInfo.InvariantCulture);
    }

    private void NoteEnds(List<string> changes)
    {
        foreach (ProgramEntry entry in known.Values.Where(e => e.Handle != IntPtr.Zero && ProcessLook.Ended(e.Handle)).ToList())
        {
            DateTime started, ended;
            bool said = ProcessLook.Times(entry.Handle, out started, out ended);
            End(entry, said ? ended : DateTime.UtcNow, ProcessLook.ExitCode(entry.Handle), changes);
        }
    }

    private void End(ProgramEntry entry, DateTime when, int? exitCode, List<string> changes)
    {
        if (entry.Handle != IntPtr.Zero)
        {
            ProcessLook.CloseHandle(entry.Handle);
            entry.Handle = IntPtr.Zero;
            handles--;
        }
        lock (gate)
        {
            entry.Ended = when;
            entry.ExitCode = exitCode;
            entry.ChangedMs = Recorder.Clock.ElapsedMilliseconds;
            recent.Remove(entry);
            recent.AddLast(entry);
        }
        changes.Add(Local(when) + " - " + entry.Id + " " + entry.Name + (exitCode == null ? "" : " exit " + exitCode.Value.ToString(CultureInfo.InvariantCulture)));
    }

    private static ProgramEntry Look(int id)
    {
        ProgramEntry entry = new ProgramEntry();
        entry.Id = id;
        entry.Handle = ProcessLook.Open(id);
        // A program that gives no handle keeps this start: DateTime.MinValue would make two of them look the same.
        entry.Started = DateTime.UtcNow;
        if (entry.Handle != IntPtr.Zero)
        {
            DateTime started, ended;
            if (ProcessLook.Times(entry.Handle, out started, out ended))
            {
                entry.Started = started;
            }
            entry.Name = ProcessLook.Name(entry.Handle);
            entry.Parent = ProcessLook.Parent(entry.Handle);
        }
        return entry;
    }

    private void Add(ProgramEntry entry, List<string> changes)
    {
        entry.Before = first;
        bool readable = entry.Handle != IntPtr.Zero;
        if (readable && handles >= MaxHandles)
        {
            // Its end then shows when its id is no longer listed, without an exit code.
            ProcessLook.CloseHandle(entry.Handle);
            entry.Handle = IntPtr.Zero;
        }
        handles += entry.Handle != IntPtr.Zero ? 1 : 0;
        lock (gate)
        {
            ProgramEntry parent;
            // Ids are reused: only a program that was there first can be the parent.
            if (known.TryGetValue(entry.Parent, out parent) && parent.Started <= entry.Started)
            {
                entry.ParentName = parent.Name;
            }
            entry.Number = ++numbers;
            entry.ChangedMs = Recorder.Clock.ElapsedMilliseconds;
            known[entry.Id] = entry;
            if (!entry.Before)
            {
                recent.AddLast(entry);
            }
            if (readable && unread.Count < MaxQueue)
            {
                unread.Enqueue(entry);
                Monitor.Pulse(gate);
            }
        }
        if (!entry.Before)
        {
            changes.Add(Local(entry.Started) + " + " + entry.Id + " " + entry.Name + " by " + entry.Parent + " " + entry.ParentName);
        }
    }

    private void Trim()
    {
        long clock = Recorder.Clock.ElapsedMilliseconds;
        lock (gate)
        {
            while (recent.Count > 0 && clock - recent.First.Value.ChangedMs > KeepMs)
            {
                recent.RemoveFirst();
            }
            // Under a burst the ended ones go first: only a program that still runs can be what a freeze waits for.
            LinkedListNode<ProgramEntry> node = recent.First;
            while (node != null && recent.Count > MaxRecent)
            {
                LinkedListNode<ProgramEntry> next = node.Next;
                if (node.Value.Ended != null || recent.Count > 2 * MaxRecent)
                {
                    recent.Remove(node);
                }
                node = next;
            }
        }
    }

    private void StartReader()
    {
        int reader = ++readers;
        lock (gate)
        {
            currentReader = reader;
            readingSince = -1;
        }
        Thread thread = new Thread(() => Read(reader));
        thread.IsBackground = true;
        thread.Start();
    }

    /// <summary>A program that does not let its text be read keeps that one thread; the others go on with a new one.</summary>
    private void ReplaceStuckReader()
    {
        bool stuck;
        lock (gate)
        {
            stuck = readingSince >= 0 && Recorder.Clock.ElapsedMilliseconds - readingSince > ReaderStuckMs;
        }
        if (stuck && readers < MaxReaders)
        {
            StartReader();
        }
    }

    private void Read(int reader)
    {
        while (true)
        {
            ProgramEntry entry;
            lock (gate)
            {
                while (currentReader == reader && unread.Count == 0)
                {
                    Monitor.Wait(gate);
                }
                if (currentReader != reader)
                {
                    return;
                }
                entry = unread.Dequeue();
                readingSince = Recorder.Clock.ElapsedMilliseconds;
            }
            string text = null;
            string safe = "";
            try
            {
                text = readCommand == null ? CommandLine(entry) : readCommand(entry.Id);
                safe = text == null ? "" : Shorten(text);
            }
            catch (Exception)
            {
                // Its length stays "not read".
                text = null;
            }
            lock (gate)
            {
                if (text != null)
                {
                    entry.Characters = text.Length;
                    entry.Text = safe;
                }
                if (currentReader != reader)
                {
                    return;
                }
                readingSince = -1;
            }
        }
    }

    private static string Shorten(string text)
    {
        // Redact looks at the first 2,048 characters only, so a secret cut at its limit never reaches these 200.
        string safe = Redact.CommandLine(text.Replace('\r', ' ').Replace('\n', ' '));
        return safe.Length > MaxText ? safe.Substring(0, MaxText) + "..." : safe;
    }

    /// <summary>With a handle of its own: the entry's is closed by the watching thread when the program ends.</summary>
    private static string CommandLine(ProgramEntry entry)
    {
        IntPtr process = ProcessLook.Open(entry.Id);
        if (process == IntPtr.Zero)
        {
            return null;
        }
        try
        {
            DateTime started, ended;
            // Another program has this id by now.
            if (!ProcessLook.Times(process, out started, out ended) || started != entry.Started)
            {
                return null;
            }
            return ProcessLook.CommandLine(process);
        }
        finally
        {
            ProcessLook.CloseHandle(process);
        }
    }
}
