// The heavy-I/O slot an npm, pnpm, yarn or bun INSTALL takes before it touches the mapped share (compiled into
// NodePmShim.exe; docs/toolchains.md). The slots are the folders scripts/test.mjs and the agents use by hand,
// %TEMP%\wsbx-heavy-1.lock and -2.lock, with the same owner.json and the same stale rule, so the shim and the test
// runner agree. A folder is claimed with CreateDirectoryW, which fails when it exists (Directory.CreateDirectory
// succeeds silently). Waits are bounded: after AGENT_HEAVY_WAIT_MS (10 minutes) the tool runs without a slot.
// Compiled inside the sandbox with csc.exe (C# 5).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

static class HeavySlot
{
    const int PollMs = 2000;
    const int NoteMs = 60000;
    const int DefaultWaitMs = 600000;
    const int HandMadeStaleMinutes = 60;
    const int OwnedStaleMinutes = 45;
    const long MaxOwnerBytes = 4096;

    /// <summary>Set by the console's Ctrl+C handler: a shim that is still waiting then exits 130 without starting the tool.</summary>
    public static volatile bool Interrupted;

    // What Create wrote into owner.json: Release deletes a slot only while owner.json still says this.
    static string ownStarted;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateDirectoryW(string path, IntPtr attributes);

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessBasicInformation
    {
        public IntPtr ExitStatus;
        public IntPtr PebBaseAddress;
        public IntPtr AffinityMask;
        public IntPtr BasePriority;
        public IntPtr UniqueProcessId;
        public IntPtr InheritedFromUniqueProcessId;
    }

    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr process, int infoClass, ref ProcessBasicInformation info, int size, out int returned);

    /// <summary>
    /// Waits for a free slot and claims it; returns the slot folder, or null when none is needed (WSBX_HEAVY_SLOT names an
    /// existing folder: an outer process holds one) or none came free in time. `cancelled` is true when Ctrl+C came first.
    /// </summary>
    public static string Take(string label, string cwd, out bool cancelled)
    {
        cancelled = false;
        string held = Environment.GetEnvironmentVariable("WSBX_HEAVY_SLOT");
        if (!string.IsNullOrEmpty(held) && Directory.Exists(held))
        {
            return null;
        }
        string[] slots = Slots();
        int waitMs = WaitMs();
        DateTime begin = DateTime.UtcNow;
        DateTime lastNote = DateTime.MinValue;
        while (true)
        {
            string got = Claim(slots, label, cwd);
            if (got != null)
            {
                Environment.SetEnvironmentVariable("WSBX_HEAVY_SLOT", got);
                return got;
            }
            if (Interrupted)
            {
                cancelled = true;
                return null;
            }
            if (HeldByAncestor(slots))
            {
                return null; // an agent took the slot by hand and ran us from its own shell: it is ours to use
            }
            double waited = (DateTime.UtcNow - begin).TotalMilliseconds;
            if (waited >= waitMs)
            {
                Console.Error.WriteLine(label.Split(' ')[0] + ": no slot after " + Span(waitMs) + "; running without one.");
                return null;
            }
            if ((DateTime.UtcNow - lastNote).TotalMilliseconds >= NoteMs)
            {
                lastNote = DateTime.UtcNow;
                Console.Error.WriteLine(label.Split(' ')[0] + ": waiting for a heavy-I/O slot (" + Holder(slots[0]) + "); going ahead anyway at " + DateTime.Now.AddMilliseconds(waitMs - waited).ToString("HH:mm") + ".");
            }
            System.Threading.Thread.Sleep((int)Math.Max(10, Math.Min(PollMs, waitMs - waited)));
        }
    }

    /// <summary>
    /// Gives the slot back, but only while owner.json still names this process and the start time Create wrote: a slot
    /// someone else took over in the meantime is left alone. Anything that fails is left for the stale rule.
    /// </summary>
    public static void Release(string dir)
    {
        if (string.IsNullOrEmpty(dir) || ownStarted == null)
        {
            return;
        }
        try
        {
            Dictionary<string, object> owner = ReadOwner(dir);
            object pid;
            if (owner == null || !owner.TryGetValue("pid", out pid) || !(pid is int) || (int)pid != CurrentPid() || Text(owner, "started") != ownStarted)
            {
                return;
            }
            File.Delete(Path.Combine(dir, "owner.json"));
            Directory.Delete(dir);
        }
        catch (Exception)
        {
            // in use or already gone: the pid rule frees it
        }
    }

    static int CurrentPid()
    {
        return Process.GetCurrentProcess().Id;
    }

    /// <summary>Whether a slot's owner.json names a process this one descends from (at most 16 parent levels).</summary>
    static bool HeldByAncestor(string[] slots)
    {
        List<int> owners = new List<int>();
        foreach (string dir in slots)
        {
            Dictionary<string, object> owner = ReadOwner(dir);
            object pid;
            if (owner != null && owner.TryGetValue("pid", out pid) && pid is int)
            {
                owners.Add((int)pid);
            }
        }
        int current = CurrentPid();
        for (int level = 0; level < 16 && owners.Count > 0; level++)
        {
            current = ParentOf(current);
            if (current <= 0)
            {
                return false;
            }
            if (owners.Contains(current))
            {
                return true;
            }
        }
        return false;
    }

    static int ParentOf(int pid)
    {
        try
        {
            using (Process p = Process.GetProcessById(pid))
            {
                ProcessBasicInformation info = new ProcessBasicInformation();
                int returned;
                if (NtQueryInformationProcess(p.Handle, 0, ref info, Marshal.SizeOf(typeof(ProcessBasicInformation)), out returned) != 0)
                {
                    return 0;
                }
                return info.InheritedFromUniqueProcessId.ToInt32();
            }
        }
        catch (Exception)
        {
            return 0; // gone, or no access: stop walking
        }
    }

    static string[] Slots()
    {
        string temp = Path.GetTempPath();
        return new string[] { Path.Combine(temp, "wsbx-heavy-1.lock"), Path.Combine(temp, "wsbx-heavy-2.lock") };
    }

    static int WaitMs()
    {
        int ms;
        string text = Environment.GetEnvironmentVariable("AGENT_HEAVY_WAIT_MS");
        return !string.IsNullOrEmpty(text) && int.TryParse(text, out ms) && ms >= 0 ? ms : DefaultWaitMs;
    }

    static string Span(int ms)
    {
        return ms >= 60000 ? (ms / 60000) + " min" : (ms / 1000.0).ToString("0.#") + " s";
    }

    /// <summary>One pass: a free slot, else a stale one taken over. Null when every slot is held.</summary>
    static string Claim(string[] slots, string label, string cwd)
    {
        SweepStale(slots);
        foreach (string dir in slots)
        {
            if (Create(dir, label, cwd))
            {
                return dir;
            }
        }
        foreach (string dir in slots)
        {
            if (!IsStale(dir))
            {
                continue;
            }
            // Take over by an atomic rename: of several processes that see the slot stale only one move succeeds.
            string moved = dir + ".stale-" + CurrentPid() + "-" + DateTime.UtcNow.Ticks;
            try
            {
                Directory.Move(dir, moved);
            }
            catch (Exception)
            {
                continue; // someone else won (or it is in use): keep waiting
            }
            if (!IsStale(moved))
            {
                // A fresh claim slipped in between the check and the move: put it back.
                try
                {
                    Directory.Move(moved, dir);
                }
                catch (Exception)
                {
                    // the slot was claimed again meanwhile; the moved folder is left for the stale rule's folder name to be ignored
                }
                continue;
            }
            try
            {
                Directory.Delete(moved, true);
            }
            catch (Exception)
            {
                // a leftover folder named .stale-... is harmless
            }
            if (Create(dir, label, cwd))
            {
                return dir;
            }
        }
        return null;
    }

    static bool Create(string dir, string label, string cwd)
    {
        if (!CreateDirectoryW(dir, IntPtr.Zero))
        {
            return false;
        }
        Dictionary<string, object> owner = new Dictionary<string, object>();
        owner["pid"] = CurrentPid();
        string started = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
        owner["started"] = started;
        owner["cwd"] = cwd;
        owner["tool"] = label;
        try
        {
            File.WriteAllText(Path.Combine(dir, "owner.json"), new JavaScriptSerializer().Serialize(owner));
            ownStarted = started;
        }
        catch (Exception)
        {
            // No owner record: nobody could tell the slot is ours (and release would leave it), so do not keep it.
            try
            {
                Directory.Delete(dir, true);
            }
            catch (Exception)
            {
                // left for the stale rule
            }
            return false;
        }
        return true;
    }

    /// <summary>Best effort: leftovers of takeovers (`wsbx-heavy-N.lock.stale-...`) older than 60 minutes are removed.</summary>
    static void SweepStale(string[] slots)
    {
        foreach (string slot in slots)
        {
            try
            {
                string parent = Path.GetDirectoryName(slot);
                foreach (string old in Directory.GetDirectories(parent, Path.GetFileName(slot) + ".stale-*"))
                {
                    if ((DateTime.UtcNow - Directory.GetLastWriteTimeUtc(old)).TotalMinutes > HandMadeStaleMinutes)
                    {
                        Directory.Delete(old, true);
                    }
                }
            }
            catch (Exception)
            {
                // in use or gone: the next claim tries again
            }
        }
    }

    /// <summary>The same rule as scripts/test.mjs stale(): hand-made over 60 minutes, owned when its pid is gone or over 45 minutes.</summary>
    static bool IsStale(string dir)
    {
        if (!Directory.Exists(dir))
        {
            return false;
        }
        double age = (DateTime.UtcNow - Directory.GetLastWriteTimeUtc(dir)).TotalMinutes;
        Dictionary<string, object> owner = ReadOwner(dir);
        object pid;
        if (owner == null || !owner.TryGetValue("pid", out pid) || !(pid is int))
        {
            return age > HandMadeStaleMinutes;
        }
        return !Running((int)pid) || age > OwnedStaleMinutes;
    }

    static bool Running(int pid)
    {
        try
        {
            Process.GetProcessById(pid);
            return true;
        }
        catch (ArgumentException)
        {
            return false; // no such process
        }
        catch (Exception)
        {
            return true; // cannot say: treat as running
        }
    }

    static Dictionary<string, object> ReadOwner(string dir)
    {
        try
        {
            FileInfo file = new FileInfo(Path.Combine(dir, "owner.json"));
            if (!file.Exists || file.Length > MaxOwnerBytes)
            {
                return null;
            }
            return new JavaScriptSerializer().DeserializeObject(File.ReadAllText(file.FullName)) as Dictionary<string, object>;
        }
        catch (Exception)
        {
            return null; // not JSON we can read: a hand-made lock
        }
    }

    /// <summary>Who holds the slot, for the waiting line: owner.json text through a printable-only filter.</summary>
    static string Holder(string dir)
    {
        Dictionary<string, object> owner = ReadOwner(dir);
        if (owner == null)
        {
            return "taken by hand";
        }
        string started = Text(owner, "started");
        return "pid " + Printable(Text(owner, "pid")) + ", " + Printable(Text(owner, "tool")) + " in " + Printable(Text(owner, "cwd")) + ", since " + Printable(started.Length >= 16 ? started.Substring(11, 5) : "?");
    }

    static string Text(Dictionary<string, object> owner, string key)
    {
        object value;
        return owner.TryGetValue(key, out value) && value != null ? value.ToString() : "?";
    }

    static string Printable(string text)
    {
        StringBuilder sb = new StringBuilder();
        foreach (char c in text)
        {
            if (sb.Length >= 200)
            {
                break;
            }
            sb.Append(c >= 32 && c < 127 ? c : '?');
        }
        return sb.ToString();
    }
}
