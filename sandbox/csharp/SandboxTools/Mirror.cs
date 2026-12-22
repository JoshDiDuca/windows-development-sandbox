// One destination's writer: the record is queued in memory and a thread of its own brings the files there up to date,
// so a folder that stops answering holds up only itself. Queued lines are written when it answers again. C# 5.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;

sealed class Mirror
{
    private const int MaxQueued = 4000;
    private const int KeepFiles = 10;
    private const int RetryMs = 1000;

    private readonly string folder;
    private readonly string header;
    private readonly object gate = new object();
    private readonly Queue<KeyValuePair<string, string>> lines = new Queue<KeyValuePair<string, string>>();
    private readonly Dictionary<string, string> files = new Dictionary<string, string>();
    private readonly AutoResetEvent added = new AutoResetEvent(false);
    private int dropped;
    private bool writing;

    /// <summary>Test seam, run on the writer's thread before it writes: a test makes a folder stop answering here.</summary>
    private readonly Action beforeWrite;

    public Mirror(string folder, string header, Action beforeWrite)
    {
        this.beforeWrite = beforeWrite;
        this.folder = folder;
        this.header = header;
        Thread thread = new Thread(Serve);
        thread.IsBackground = true;
        thread.Start();
    }

    /// <summary>One line for the log file of this name.</summary>
    public void Append(string name, string line)
    {
        lock (gate)
        {
            if (lines.Count >= MaxQueued)
            {
                lines.Dequeue();
                dropped++;
            }
            lines.Enqueue(new KeyValuePair<string, string>(name, line));
        }
        added.Set();
    }

    /// <summary>A whole file that is replaced; only the newest content is written.</summary>
    public void Put(string path, string content)
    {
        lock (gate)
        {
            files[path] = content;
        }
        added.Set();
    }

    /// <summary>Waits until everything queued is written, at most this long.</summary>
    public void Flush(int timeoutMs)
    {
        DateTime end = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < end)
        {
            lock (gate)
            {
                if (lines.Count == 0 && files.Count == 0 && !writing)
                {
                    return;
                }
            }
            Thread.Sleep(20);
        }
    }

    private void Serve()
    {
        while (true)
        {
            added.WaitOne(RetryMs);
            List<KeyValuePair<string, string>> batch;
            List<KeyValuePair<string, string>> whole;
            int lost;
            lock (gate)
            {
                batch = lines.ToList();
                lines.Clear();
                whole = files.ToList();
                files.Clear();
                lost = dropped;
                dropped = 0;
                writing = true;
            }
            int done = 0;
            try
            {
                if (beforeWrite != null && batch.Count + whole.Count > 0)
                {
                    beforeWrite();
                }
                if (lost > 0 && batch.Count > 0)
                {
                    AppendTo(batch[0].Key, lost + " lines were dropped while this folder did not answer\r\n");
                }
                while (done < batch.Count)
                {
                    string name = batch[done].Key;
                    StringBuilder text = new StringBuilder();
                    int next = done;
                    while (next < batch.Count && batch[next].Key == name)
                    {
                        text.Append(batch[next++].Value).Append("\r\n");
                    }
                    AppendTo(name, text.ToString());
                    done = next;
                }
                while (whole.Count > 0)
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(whole[0].Key));
                    File.WriteAllText(whole[0].Key, whole[0].Value, new UTF8Encoding(false));
                    whole.RemoveAt(0);
                }
            }
            catch (Exception)
            {
                // The folder is not there for the moment: what was not written is queued again, oldest first.
                Requeue(batch.Skip(done), whole);
            }
            lock (gate)
            {
                writing = false;
            }
        }
    }

    private void Requeue(IEnumerable<KeyValuePair<string, string>> unwritten, List<KeyValuePair<string, string>> whole)
    {
        lock (gate)
        {
            List<KeyValuePair<string, string>> all = unwritten.Concat(lines).ToList();
            dropped += Math.Max(0, all.Count - MaxQueued);
            lines.Clear();
            foreach (KeyValuePair<string, string> line in all.Skip(Math.Max(0, all.Count - MaxQueued)))
            {
                lines.Enqueue(line);
            }
            foreach (KeyValuePair<string, string> file in whole)
            {
                if (!files.ContainsKey(file.Key))
                {
                    files[file.Key] = file.Value;
                }
            }
        }
        Thread.Sleep(RetryMs);
    }

    private void AppendTo(string name, string text)
    {
        string path = Path.Combine(folder, name);
        if (!File.Exists(path))
        {
            Directory.CreateDirectory(folder);
            File.WriteAllText(path, header + "\r\n", Encoding.UTF8);
            Prune();
        }
        using (FileStream stream = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete))
        {
            byte[] bytes = Encoding.UTF8.GetBytes(text);
            stream.Write(bytes, 0, bytes.Length);
        }
    }

    private void Prune()
    {
        foreach (FileInfo old in new DirectoryInfo(folder).GetFiles("memory-*.log").OrderByDescending(f => f.LastWriteTimeUtc).Skip(KeepFiles))
        {
            try
            {
                old.Delete();
            }
            catch (IOException)
            {
                // In use: the next new log tries again.
            }
        }
    }
}
