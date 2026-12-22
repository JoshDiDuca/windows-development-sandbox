// Hygiene.exe, part 4: the disk watchdog. It reads how much of C: is free, names the folders that grow, tells the
// agents, and below the clean threshold removes only a short list of known-safe leftovers (old temp files, crash
// dumps, download caches). It never touches a project, a mapped folder, a link, or a build folder (BuildTrim owns
// those). docs/design/agent-hygiene-2026-12.md sections 2.3-2.4. C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;

/// <summary>One folder's size from a sample.</summary>
sealed class Sized
{
    public string Path;
    public long Bytes;
    /// <summary>False when the time budget ended inside it: the size is only what was counted.</summary>
    public bool Complete;
}

/// <summary>What a walk found in a tree.</summary>
sealed class Measured
{
    public long Bytes;
    public long Newest;
    public bool Complete = true;
    public bool HasSource;
}

static class TreeWalk
{
    private const int FindExInfoBasic = 1;
    private const int FindExSearchNameMatch = 0;
    private const int FindFirstExLargeFetch = 2;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct FindData
    {
        public uint Attributes;
        public uint CreationLow;
        public uint CreationHigh;
        public uint AccessLow;
        public uint AccessHigh;
        public uint WriteLow;
        public uint WriteHigh;
        public uint SizeHigh;
        public uint SizeLow;
        public uint Reserved0;
        public uint Reserved1;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
        public string AlternateName;
    }

    private static class NativeMethods
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr FindFirstFileExW(string name, int infoLevel, out FindData data, int searchOp, IntPtr filter, int flags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool FindNextFileW(IntPtr find, out FindData data);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool FindClose(IntPtr find);
    }

    /// <summary>One directory entry: name, directory?, link?, size, last write (FILETIME ticks).</summary>
    public sealed class Item
    {
        public string Name;
        public bool IsDirectory;
        public bool IsLink;
        public long Size;
        public long Written;
    }

    /// <summary>The entries of a directory (not "." and ".."); null when it cannot be read.</summary>
    public static List<Item> List(string directory)
    {
        FindData data;
        IntPtr find = NativeMethods.FindFirstFileExW(Path.Combine(directory, "*"), FindExInfoBasic, out data, FindExSearchNameMatch, IntPtr.Zero, FindFirstExLargeFetch);
        if (find == (IntPtr)(-1))
        {
            return null;
        }
        try
        {
            List<Item> items = new List<Item>();
            do
            {
                if (data.Name == "." || data.Name == "..")
                {
                    continue;
                }
                Item item = new Item();
                item.Name = data.Name;
                item.IsDirectory = (data.Attributes & Os.FileAttributeDirectory) != 0;
                item.IsLink = (data.Attributes & Os.FileAttributeReparsePoint) != 0;
                item.Size = ((long)data.SizeHigh << 32) | data.SizeLow;
                item.Written = ((long)data.WriteHigh << 32) | data.WriteLow;
                items.Add(item);
            }
            while (NativeMethods.FindNextFileW(find, out data));
            return items;
        }
        finally
        {
            NativeMethods.FindClose(find);
        }
    }

    /// <summary>
    /// Size and newest write of a tree. Links are never entered or counted. A directory within `checkDepth` levels whose
    /// volume differs from `volumeTotal` (a mapped folder shows the PC's disk) is skipped. Stops at the deadline.
    /// </summary>
    public static Measured Measure(string root, Stopwatch clock, long deadlineMs, int checkDepth, ulong volumeTotal)
    {
        Measured result = new Measured();
        Stack<KeyValuePair<string, int>> pending = new Stack<KeyValuePair<string, int>>();
        pending.Push(new KeyValuePair<string, int>(root, 0));
        while (pending.Count > 0)
        {
            if (clock.ElapsedMilliseconds > deadlineMs)
            {
                result.Complete = false;
                return result;
            }
            KeyValuePair<string, int> next = pending.Pop();
            if (next.Value > 0 && next.Value <= checkDepth && volumeTotal != 0 && Os.VolumeTotal(next.Key) != volumeTotal)
            {
                continue;
            }
            List<Item> items = List(next.Key);
            if (items == null)
            {
                continue;
            }
            foreach (Item item in items)
            {
                if (item.IsLink)
                {
                    continue;
                }
                if (item.Written > result.Newest)
                {
                    result.Newest = item.Written;
                }
                // A .git folder, or the .git file of a worktree or submodule, at any depth: a working copy.
                if (item.Name == ".git")
                {
                    result.HasSource = true;
                }
                if (item.IsDirectory)
                {
                    pending.Push(new KeyValuePair<string, int>(Path.Combine(next.Key, item.Name), next.Value + 1));
                }
                else
                {
                    result.Bytes += item.Size;
                }
            }
        }
        return result;
    }

    public static DateTime ToDate(long fileTime)
    {
        return fileTime <= 0 ? DateTime.MinValue : DateTime.FromFileTimeUtc(fileTime);
    }

    /// <summary>
    /// Deletes a tree. A link inside it is removed itself (never what it points at); a file or folder that cannot be
    /// deleted stays. True when the root is gone.
    /// </summary>
    public static bool DeleteTree(string path)
    {
        List<Item> items = List(path);
        if (items != null)
        {
            foreach (Item item in items)
            {
                string full = Path.Combine(path, item.Name);
                if (item.IsLink)
                {
                    if (item.IsDirectory)
                    {
                        Os.RemoveDirectory(full);
                    }
                    else
                    {
                        Os.DeleteFile(full);
                    }
                }
                else if (item.IsDirectory)
                {
                    DeleteTree(full);
                }
                else
                {
                    Os.DeleteFile(full);
                }
            }
        }
        return Os.RemoveDirectory(path);
    }
}

/// <summary>What the cleaner removed: a path, its size and when.</summary>
sealed class Cleaned
{
    public string Path;
    public long Bytes;
    public DateTime At;
}

/// <summary>The known-safe list. Everything else is left alone.</summary>
sealed class Cleaner
{
    private const long TempAgeHours = 12;
    private const long CrashAgeHours = 1;
    private const long CacheAgeHours = 1;
    private const long WalkBudgetMs = 15000;
    private static readonly string[] KeepInTemp = { "claude", "agent-sandbox", "codex", "opencode" };
    // Helpers, heavy-I/O locks (wsbx-*) and the test runner's folders: other sessions may be using them right now.
    private static readonly string[] KeepPrefixes = { "wsbx-", "agent-sandbox-test-" };
    // Folders that are never touched, whatever else says they are fine: projects, mapped folders, the sandbox's own.
    private static readonly string[] Protected =
    {
        "C:\\Projects", "C:\\Workspace", "C:\\AgentData", "C:\\AgentLaunch", "C:\\HostTools", "C:\\Mirror", "C:\\PcInstalls",
        "C:\\Steam", "C:\\nvm", "C:\\Windows\\System32", "C:\\Program Files", "C:\\Program Files (x86)",
    };

    private readonly Log log;
    private readonly ulong volumeTotal;

    public Cleaner(Log log, ulong volumeTotal)
    {
        this.log = log;
        this.volumeTotal = volumeTotal;
    }

    /// <summary>True when the path is inside a folder this cleaner must never touch.</summary>
    public static bool IsProtected(string path)
    {
        string full;
        try
        {
            full = Path.GetFullPath(path).TrimEnd('\\');
        }
        catch (ArgumentException)
        {
            return true;
        }
        catch (NotSupportedException)
        {
            return true;
        }
        foreach (string root in Protected)
        {
            if (full.Equals(root, StringComparison.OrdinalIgnoreCase) || full.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        string home = Environment.GetEnvironmentVariable("USERPROFILE");
        if (!string.IsNullOrEmpty(home))
        {
            foreach (string name in new string[] { ".cargo", ".rustup", ".nuget\\packages", ".claude", ".ssh" })
            {
                string root = Path.Combine(home, name);
                if (full.Equals(root, StringComparison.OrdinalIgnoreCase) || full.StartsWith(root + "\\", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
        }
        return false;
    }

    /// <summary>One run over the whole list; what it removed.</summary>
    public List<Cleaned> Run(DateTime now)
    {
        List<Cleaned> done = new List<Cleaned>();
        string temp = Environment.GetEnvironmentVariable("TEMP");
        string windir = Environment.GetEnvironmentVariable("WINDIR");
        string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        string common = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        if (!string.IsNullOrEmpty(temp))
        {
            Entries(temp, TempAgeHours, KeepInTemp, now, done);
        }
        if (!string.IsNullOrEmpty(windir))
        {
            Entries(Path.Combine(windir, "Temp"), TempAgeHours, KeepInTemp, now, done);
        }
        if (!string.IsNullOrEmpty(local))
        {
            Entries(Path.Combine(local, "CrashDumps"), CrashAgeHours, new string[0], now, done);
            foreach (string cache in new string[] { "pip\\cache", "NuGet\\v3-cache", "Yarn\\Cache", "npm-cache", "Microsoft\\Windows\\INetCache" })
            {
                Cache(Path.Combine(local, cache), now, done);
            }
        }
        if (!string.IsNullOrEmpty(common))
        {
            string wer = Path.Combine(common, "Microsoft\\Windows\\WER");
            Entries(Path.Combine(wer, "ReportArchive"), CrashAgeHours, new string[0], now, done);
            Entries(Path.Combine(wer, "ReportQueue"), CrashAgeHours, new string[0], now, done);
        }
        return done;
    }

    /// <summary>The test seam of --clean-test: the temp rule over one folder.</summary>
    public List<Cleaned> RunTemp(string root, DateTime now, List<string> kept)
    {
        List<Cleaned> done = new List<Cleaned>();
        Entries(root, TempAgeHours, KeepInTemp, now, done, kept);
        return done;
    }

    private void Entries(string root, long ageHours, string[] keepNames, DateTime now, List<Cleaned> done)
    {
        Entries(root, ageHours, keepNames, now, done, null);
    }

    /// <summary>Each top-level entry whose newest write is older than ageHours.</summary>
    private void Entries(string root, long ageHours, string[] keepNames, DateTime now, List<Cleaned> done, List<string> kept)
    {
        List<TreeWalk.Item> items = TreeWalk.List(root);
        if (items == null)
        {
            return;
        }
        foreach (TreeWalk.Item item in items)
        {
            string full = Path.Combine(root, item.Name);
            string why = Refusal(full, item, keepNames, root);
            if (why == null)
            {
                why = TryRemove(full, item, ageHours, now, done);
            }
            if (why != null && kept != null)
            {
                kept.Add(item.Name + " " + why);
            }
        }
    }

    private string Refusal(string full, TreeWalk.Item item, string[] keepNames, string root)
    {
        string lower = item.Name.ToLowerInvariant();
        if (Array.IndexOf(keepNames, lower) >= 0)
        {
            return "kept-name";
        }
        if (keepNames.Length > 0)
        {
            foreach (string prefix in KeepPrefixes)
            {
                if (lower.StartsWith(prefix, StringComparison.Ordinal))
                {
                    return "kept-name";
                }
            }
        }
        if (item.IsLink)
        {
            return "link";
        }
        if (IsProtected(full))
        {
            return "protected";
        }
        if (volumeTotal != 0 && Os.VolumeTotal(item.IsDirectory ? full : root) != volumeTotal)
        {
            return "other-volume";
        }
        return null;
    }

    private string TryRemove(string full, TreeWalk.Item item, long ageHours, DateTime now, List<Cleaned> done)
    {
        long bytes = item.Size;
        long newest = item.Written;
        if (item.IsDirectory)
        {
            Stopwatch clock = Stopwatch.StartNew();
            Measured tree = TreeWalk.Measure(full, clock, WalkBudgetMs, 0, 0);
            if (!tree.Complete)
            {
                return "unfinished";
            }
            if (tree.HasSource)
            {
                return "source";
            }
            bytes = tree.Bytes;
            newest = Math.Max(newest, tree.Newest);
        }
        DateTime written = TreeWalk.ToDate(newest);
        if (written == DateTime.MinValue || now - written < TimeSpan.FromHours(ageHours))
        {
            return "recent";
        }
        bool gone = item.IsDirectory ? RemoveWhole(full) : Os.DeleteFile(full);
        if (!gone)
        {
            return "in-use";
        }
        Cleaned entry = new Cleaned();
        entry.Path = full;
        entry.Bytes = bytes;
        entry.At = now;
        done.Add(entry);
        log.Write("cleaned " + full + " (" + Gb(bytes) + " GB, untouched " + Math.Floor((now - written).TotalHours).ToString(CultureInfo.InvariantCulture) + " h)");
        return null;
    }

    /// <summary>
    /// All or nothing: the folder is renamed first, and a rename fails while any file in it is open (a program is using
    /// it). Only the renamed folder is deleted, so a folder in use is never left half deleted.
    /// </summary>
    private bool RemoveWhole(string folder)
    {
        string renamed = folder + ".hygiene-delete-" + Guid.NewGuid().ToString("N").Substring(0, 8);
        if (!Os.Rename(folder, renamed))
        {
            return false;
        }
        // The rename only protects against files open WITHOUT share-delete. Node (libuv) opens with share-delete, so a
        // folder a Node program is using renames fine: what protects that is the "untouched for N hours" check above.
        if (!TreeWalk.DeleteTree(renamed))
        {
            log.Write("left " + renamed + " (a file was opened after the rename); a later pass removes it");
        }
        return true;
    }

    /// <summary>A download cache nobody wrote to for an hour: what is inside goes, the folder stays.</summary>
    private void Cache(string folder, DateTime now, List<Cleaned> done)
    {
        if (IsProtected(folder) || !Directory.Exists(folder))
        {
            return;
        }
        if (volumeTotal != 0 && Os.VolumeTotal(folder) != volumeTotal)
        {
            return;
        }
        Stopwatch clock = Stopwatch.StartNew();
        Measured tree = TreeWalk.Measure(folder, clock, WalkBudgetMs, 0, 0);
        if (!tree.Complete || tree.Newest == 0 || now - TreeWalk.ToDate(tree.Newest) < TimeSpan.FromHours(CacheAgeHours))
        {
            return;
        }
        List<TreeWalk.Item> items = TreeWalk.List(folder);
        if (items == null)
        {
            return;
        }
        long removed = 0;
        foreach (TreeWalk.Item item in items)
        {
            string full = Path.Combine(folder, item.Name);
            if (item.IsLink)
            {
                continue;
            }
            long size = item.Size;
            if (item.IsDirectory)
            {
                Measured part = TreeWalk.Measure(full, clock, WalkBudgetMs * 2, 0, 0);
                size = part.Bytes;
            }
            if (item.IsDirectory ? RemoveWhole(full) : Os.DeleteFile(full))
            {
                removed += size;
            }
        }
        if (removed > 0)
        {
            Cleaned entry = new Cleaned();
            entry.Path = folder;
            entry.Bytes = removed;
            entry.At = now;
            done.Add(entry);
            log.Write("cleaned " + folder + " (" + Gb(removed) + " GB, untouched " + Math.Floor((now - TreeWalk.ToDate(tree.Newest)).TotalHours).ToString(CultureInfo.InvariantCulture) + " h)");
        }
    }

    public static string Gb(long bytes)
    {
        return (bytes / 1073741824.0).ToString("0.0", CultureInfo.InvariantCulture);
    }
}

/// <summary>The watchdog over C:. One Tick per scan.</summary>
sealed class DiskWatch
{
    public const string Ok = "ok";
    public const string Warn = "warn";
    public const string Low = "low";
    private const long BudgetMs = 20000;
    private const double GrowthMinGb = 0.2;
    private const int FirstSampleDelayMinutes = 5;
    private static readonly TimeSpan OkSampleEvery = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan BusySampleEvery = TimeSpan.FromMinutes(10);
    private static readonly TimeSpan NoticeEvery = TimeSpan.FromMinutes(10);
    private static readonly TimeSpan CleanEvery = TimeSpan.FromMinutes(10);
    private static readonly TimeSpan KeepCleaned = TimeSpan.FromHours(6);
    // Build outputs (BuildTrim owns them and knows their size): hundreds of thousands of entries, never walked here.
    // "tools" is the boot's copy of Git: it does not grow.
    private static readonly string[] SkipInNvm = { "cargo-target", "msbuild", "bun-cache", "bun-tmp", "gradle-daemons", "tools" };
    private static readonly string[] SkipOnRoot =
    {
        "Windows", "Program Files", "Program Files (x86)", "ProgramData", "Users", "$Recycle.Bin", "System Volume Information",
        "Recovery", "pagefile.sys", "swapfile.sys", "hiberfil.sys",
        // The sandbox's own plumbing: mapped folders and their parents.
        "Projects", "Workspace", "Mirror", "Steam", "PcInstalls", "AgentData", "AgentLaunch", "HostTools",
    };

    private readonly Log log;
    private readonly double? warnGb;
    private readonly double? cleanGb;
    private readonly string noticeFile;
    private readonly string drive;
    private readonly DateTime started;
    private string level = Ok;
    private DateTime since;
    private DateTime lastSample = DateTime.MinValue;
    private DateTime lastNotice = DateTime.MinValue;
    private DateTime lastClean = DateTime.MinValue;
    private Dictionary<string, Sized> previous = new Dictionary<string, Sized>();
    private DateTime previousAt = DateTime.MinValue;
    private List<Dictionary<string, object>> growing = new List<Dictionary<string, object>>();
    private List<Dictionary<string, object>> largest = new List<Dictionary<string, object>>();
    private readonly List<Cleaned> cleaned = new List<Cleaned>();
    private double freeGb;
    private double totalGb;

    public DiskWatch(Log log, double? warnGb, double? cleanGb, string noticeFile, DateTime now)
    {
        this.log = log;
        this.warnGb = warnGb;
        this.cleanGb = cleanGb;
        this.noticeFile = noticeFile;
        drive = (Environment.GetEnvironmentVariable("SystemDrive") ?? "C:") + "\\";
        started = now;
        since = now;
    }

    /// <summary>ok at or above warn, warn from clean up to warn, low below clean. A threshold that is off never fires.</summary>
    public static string LevelOf(double freeGb, double? warnGb, double? cleanGb)
    {
        if (cleanGb.HasValue && freeGb < cleanGb.Value)
        {
            return Low;
        }
        if (warnGb.HasValue && freeGb < warnGb.Value)
        {
            return Warn;
        }
        return Ok;
    }

    /// <summary>Reads the disk, samples and cleans when it is time; the "disk" part of the status file.</summary>
    public Dictionary<string, object> Tick(DateTime now)
    {
        ulong available;
        ulong total;
        if (Os.FreeSpace(drive, out available, out total))
        {
            freeGb = available / 1073741824.0;
            totalGb = total / 1073741824.0;
            string next = LevelOf(freeGb, warnGb, cleanGb);
            bool entered = next != level;
            if (entered)
            {
                level = next;
                since = now;
            }
            Maintain(now, entered, total);
        }
        return Status();
    }

    private void Maintain(DateTime now, bool entered, ulong total)
    {
        TimeSpan every = level == Ok ? OkSampleEvery : BusySampleEvery;
        bool firstSettled = lastSample != DateTime.MinValue || now - started >= TimeSpan.FromMinutes(FirstSampleDelayMinutes);
        if (entered && level != Ok || (firstSettled && now - lastSample >= every))
        {
            Sample(now, total);
        }
        if (level != Ok && (entered || now - lastNotice >= NoticeEvery))
        {
            Notify(now, entered);
        }
        else if (entered)
        {
            log.Write("C: has " + freeGb.ToString("0.0", CultureInfo.InvariantCulture) + " GB free again");
        }
        if (level == Low && now - lastClean >= CleanEvery)
        {
            lastClean = now;
            Os.ThreadBackground(true);
            try
            {
                cleaned.AddRange(new Cleaner(log, total).Run(now));
            }
            finally
            {
                Os.ThreadBackground(false);
            }
        }
        cleaned.RemoveAll(delegate(Cleaned c) { return now - c.At > KeepCleaned; });
    }

    private void Notify(DateTime now, bool entered)
    {
        lastNotice = now;
        string free = freeGb.ToString("0.0", CultureInfo.InvariantCulture);
        string detail;
        if (growing.Count > 0)
        {
            Dictionary<string, object> top = growing[0];
            detail = "the fastest-growing folder is " + top["path"] + " (+" + Fmt(top["grewGb"]) + " GB in " + top["minutes"] + " min).";
        }
        else if (largest.Count > 0)
        {
            detail = "the largest folder is " + largest[0]["path"] + " (" + Fmt(largest[0]["sizeGb"]) + " GB).";
        }
        else
        {
            detail = "no folder could be measured yet.";
        }
        if (entered)
        {
            double limit = level == Low ? cleanGb.Value : warnGb.Value;
            log.Write("C: has " + free + " GB free (" + level + " below " + limit.ToString(CultureInfo.InvariantCulture) + " GB); " + detail);
        }
        try
        {
            Os.WriteAtomic(noticeFile, "C: has " + free + " GB free: " + detail);
        }
        catch (Exception e)
        {
            if (!(e is IOException) && !(e is UnauthorizedAccessException) && !(e is System.ComponentModel.Win32Exception))
            {
                throw;
            }
            // The terminal notice is a courtesy; the log has the same line.
        }
    }

    private static string Fmt(object value)
    {
        return Convert.ToDouble(value, CultureInfo.InvariantCulture).ToString("0.0", CultureInfo.InvariantCulture);
    }

    private void Sample(DateTime now, ulong total)
    {
        Os.ThreadBackground(true);
        try
        {
            Measure(now, total);
        }
        finally
        {
            Os.ThreadBackground(false);
        }
    }

    private void Measure(DateTime now, ulong total)
    {
        Stopwatch clock = Stopwatch.StartNew();
        Dictionary<string, Sized> sizes = new Dictionary<string, Sized>(StringComparer.OrdinalIgnoreCase);
        foreach (string folder in Roots())
        {
            if (clock.ElapsedMilliseconds > BudgetMs)
            {
                break;
            }
            List<TreeWalk.Item> children = TreeWalk.List(folder);
            if (children == null)
            {
                continue;
            }
            bool onRoot = folder.TrimEnd('\\').Equals(drive.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
            bool inProfile = folder.TrimEnd('\\').Equals((Environment.GetEnvironmentVariable("USERPROFILE") ?? "?").TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
            bool inNvm = folder.TrimEnd('\\').Equals("C:\\nvm", StringComparison.OrdinalIgnoreCase);
            foreach (TreeWalk.Item child in children)
            {
                string full = Path.Combine(folder, child.Name);
                if (!child.IsDirectory || child.IsLink || sizes.ContainsKey(full) || clock.ElapsedMilliseconds > BudgetMs)
                {
                    continue;
                }
                if ((onRoot && Array.IndexOf(SkipOnRoot, child.Name) >= 0) || (inProfile && child.Name == "AppData") ||
                    (inNvm && Array.IndexOf(SkipInNvm, child.Name) >= 0))
                {
                    continue;
                }
                if (Os.VolumeTotal(full) != total)
                {
                    continue;
                }
                Measured measured = TreeWalk.Measure(full, clock, BudgetMs, 3, total);
                Sized size = new Sized();
                size.Path = full;
                size.Bytes = measured.Bytes;
                size.Complete = measured.Complete;
                sizes[full] = size;
            }
        }
        double minutes = previousAt == DateTime.MinValue ? 0 : Math.Max(1, Math.Round((now - previousAt).TotalMinutes));
        List<KeyValuePair<double, Sized>> grew = new List<KeyValuePair<double, Sized>>();
        foreach (Sized now1 in sizes.Values)
        {
            Sized before;
            if (previous.TryGetValue(now1.Path, out before) && before.Complete && now1.Complete)
            {
                double delta = (now1.Bytes - before.Bytes) / 1073741824.0;
                if (delta >= GrowthMinGb)
                {
                    grew.Add(new KeyValuePair<double, Sized>(delta, now1));
                }
            }
        }
        grew.Sort(delegate(KeyValuePair<double, Sized> a, KeyValuePair<double, Sized> b) { return b.Key.CompareTo(a.Key); });
        growing = new List<Dictionary<string, object>>();
        for (int i = 0; i < grew.Count && i < 3; i++)
        {
            Dictionary<string, object> row = new Dictionary<string, object>();
            row["path"] = grew[i].Value.Path;
            row["sizeGb"] = Math.Round(grew[i].Value.Bytes / 1073741824.0, 1);
            row["grewGb"] = Math.Round(grew[i].Key, 1);
            row["minutes"] = (int)minutes;
            growing.Add(row);
        }
        List<Sized> all = new List<Sized>(sizes.Values);
        all.Sort(delegate(Sized a, Sized b) { return b.Bytes.CompareTo(a.Bytes); });
        largest = new List<Dictionary<string, object>>();
        for (int i = 0; i < all.Count && i < 3; i++)
        {
            Dictionary<string, object> row = new Dictionary<string, object>();
            row["path"] = all[i].Path;
            row["sizeGb"] = Math.Round(all[i].Bytes / 1073741824.0, 1);
            largest.Add(row);
        }
        previous = sizes;
        previousAt = now;
        lastSample = now;
    }

    /// <summary>The folders whose children are measured, most likely growers first.</summary>
    private List<string> Roots()
    {
        List<string> roots = new List<string>();
        string temp = Environment.GetEnvironmentVariable("TEMP");
        roots.Add("C:\\nvm");
        if (!string.IsNullOrEmpty(temp))
        {
            roots.Add(temp.TrimEnd('\\'));
        }
        roots.Add(Environment.GetEnvironmentVariable("LOCALAPPDATA"));
        roots.Add(Environment.GetEnvironmentVariable("APPDATA"));
        roots.Add(Environment.GetEnvironmentVariable("USERPROFILE"));
        roots.Add(drive);
        roots.Add(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData));
        roots.RemoveAll(delegate(string r) { return string.IsNullOrEmpty(r); });
        return roots;
    }

    private Dictionary<string, object> Status()
    {
        Dictionary<string, object> disk = new Dictionary<string, object>();
        disk["freeGb"] = Math.Round(freeGb, 1);
        disk["totalGb"] = Math.Round(totalGb, 1);
        disk["level"] = level;
        disk["since"] = since.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture);
        disk["growing"] = growing;
        disk["largest"] = largest;
        List<Dictionary<string, object>> done = new List<Dictionary<string, object>>();
        foreach (Cleaned c in cleaned)
        {
            Dictionary<string, object> row = new Dictionary<string, object>();
            row["path"] = c.Path;
            row["gb"] = Math.Round(c.Bytes / 1073741824.0, 1);
            row["at"] = c.At.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ", CultureInfo.InvariantCulture);
            done.Add(row);
        }
        disk["cleaned"] = done;
        return disk;
    }
}
