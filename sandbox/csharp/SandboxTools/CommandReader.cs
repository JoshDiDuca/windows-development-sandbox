// Reads the command lines of programs one after the other on a thread of its own. A read can hang for as long as its
// program does, and nothing can stop it: it keeps its thread and the next thread goes on. So that hanging reads never
// use up all threads for good, a thread counts again once its read returns, and one kind of program gets two at most:
// others of that name wait their turn until one of those returns. C# 5.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;

sealed class CommandReader
{
    private const int MaxQueue = 4096;
    private const int MaxStuck = 16;
    private const int MaxStuckOfOneName = 2;
    private const int StackBytes = 256 * 1024;

    /// <summary>One thread and what it reads now.</summary>
    private sealed class Reader
    {
        public ProgramEntry Reading;
        public long Since;
        /// <summary>Another thread took its place while its read hung.</summary>
        public bool Replaced;
    }

    private readonly object gate;
    private readonly Func<ProgramEntry, string> read;
    private readonly int stuckMs;
    private readonly Queue<ProgramEntry> unread = new Queue<ProgramEntry>();
    private readonly List<ProgramEntry> waiting = new List<ProgramEntry>();
    private readonly Dictionary<string, int> stuck = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
    private Reader current;

    /// <param name="gate">The lock under which entries change.</param>
    public CommandReader(object gate, Func<ProgramEntry, string> read, int stuckMs)
    {
        this.gate = gate;
        this.read = read;
        this.stuckMs = stuckMs;
        Start();
    }

    /// <summary>Its length and form follow; when too many wait they stay "not read".</summary>
    public void Add(ProgramEntry entry)
    {
        lock (gate)
        {
            if (unread.Count + waiting.Count < MaxQueue)
            {
                unread.Enqueue(entry);
                Monitor.PulseAll(gate);
            }
        }
    }

    /// <summary>Called again and again: gives the queue a new thread when the read of the present one hangs.</summary>
    public void Look()
    {
        lock (gate)
        {
            if (current.Reading == null || Recorder.Clock.ElapsedMilliseconds - current.Since <= stuckMs || stuck.Values.Sum() >= MaxStuck)
            {
                return;
            }
            current.Replaced = true;
            stuck[current.Reading.Name] = StuckOf(current.Reading.Name) + 1;
        }
        Start();
    }

    private void Start()
    {
        Reader reader = new Reader();
        lock (gate)
        {
            current = reader;
        }
        Thread thread = new Thread(() => Serve(reader), StackBytes);
        thread.IsBackground = true;
        thread.Start();
    }

    private int StuckOf(string name)
    {
        int count;
        return stuck.TryGetValue(name, out count) ? count : 0;
    }

    private void Serve(Reader reader)
    {
        while (!reader.Replaced)
        {
            ProgramEntry entry = Next(reader);
            string text = null;
            string form = "";
            try
            {
                text = read(entry);
                form = text == null ? "" : CommandForm.Of(text);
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
                    entry.Text = form;
                }
                reader.Reading = null;
                if (reader.Replaced)
                {
                    Return(entry.Name);
                }
            }
        }
    }

    private ProgramEntry Next(Reader reader)
    {
        lock (gate)
        {
            while (true)
            {
                while (unread.Count == 0)
                {
                    Monitor.Wait(gate);
                }
                ProgramEntry entry = unread.Dequeue();
                if (StuckOf(entry.Name) < MaxStuckOfOneName)
                {
                    reader.Reading = entry;
                    reader.Since = Recorder.Clock.ElapsedMilliseconds;
                    return entry;
                }
                waiting.Add(entry);
            }
        }
    }

    /// <summary>A read that hung came back: its place is free, and so are those that waited for it. Under the lock.</summary>
    private void Return(string name)
    {
        stuck[name] = StuckOf(name) - 1;
        if (stuck[name] == 0)
        {
            stuck.Remove(name);
        }
        foreach (ProgramEntry entry in waiting.Where(e => string.Equals(e.Name, name, StringComparison.OrdinalIgnoreCase)))
        {
            unread.Enqueue(entry);
        }
        waiting.RemoveAll(e => string.Equals(e.Name, name, StringComparison.OrdinalIgnoreCase));
        Monitor.PulseAll(gate);
    }
}
