// Which drivers are loaded in this sandbox, where in memory, and their versions, for the PC to keep: after a blue screen
// the addresses in the stop code can then be named without a dump (host/life/guest-crash.ts). A list from Windows' own
// memory, looked at rarely; each driver's file is opened once, one at a time with a pause, because C:\Windows comes from
// the PC. Nothing is looked at before the sandbox's start-up is over: a crash before that has no list. On a thread of
// its own: the recorder never waits for a file. C# 5.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

sealed class Drivers
{
    private const int LookMs = 60 * 1000;
    private const int BootLookMs = 2000;
    private const int BetweenFilesMs = 100;
    private const int MaxDrivers = 600;

    private const int ModuleInformation = 11;
    private const int LengthMismatch = unchecked((int)0xC0000004);
    // RTL_PROCESS_MODULES (x64): a count, then entries with the address, the size, where the name starts, and the path.
    private const int FirstEntry = 8;
    private const int EntryBytes = 0x128;
    private const int BaseAt = 0x10;
    private const int SizeAt = 0x18;
    private const int NameStartAt = 0x26;
    private const int PathAt = 0x28;
    private const int PathBytes = 256;

    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(int infoClass, IntPtr buffer, int length, out int returned);

    private sealed class Loaded
    {
        public string Name;
        public string Path;
        public ulong Base;
        public uint Size;
    }

    private readonly string launchId;
    private readonly Dictionary<string, string> versions = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    private readonly Pace failedPace = new Pace();
    private volatile string json;
    private volatile int number;

    /// <param name="bootOverFile">On the sandbox's own disk; there once its start-up is over.</param>
    public Drivers(string launchId, string bootOverFile, Action<string> say)
    {
        this.launchId = launchId;
        Thread thread = new Thread(() =>
        {
            while (!File.Exists(bootOverFile))
            {
                Thread.Sleep(BootLookMs);
            }
            Run(say);
        });
        thread.IsBackground = true;
        thread.Priority = ThreadPriority.BelowNormal;
        thread.Start();
    }

    /// <summary>Goes up with each new list; 0 while there is none.</summary>
    public int Number
    {
        get { return number; }
    }

    /// <summary>The newest list for the PC, or null.</summary>
    public string Json
    {
        get { return json; }
    }

    private void Run(Action<string> say)
    {
        while (true)
        {
            try
            {
                List<Loaded> loaded = Read();
                Offer(loaded);
                if (ReadVersions(loaded))
                {
                    Offer(loaded);
                }
            }
            catch (Exception e)
            {
                if (failedPace.Due(e.Message, Recorder.Clock.ElapsedMilliseconds))
                {
                    say("the loaded drivers could not be read: " + e.Message);
                }
            }
            Thread.Sleep(LookMs);
        }
    }

    private void Offer(List<Loaded> loaded)
    {
        Dictionary<string, object> answer = new Dictionary<string, object>();
        answer["v"] = 1;
        answer["type"] = "drivers";
        answer["launchId"] = launchId;
        answer["drivers"] = loaded.Select(d =>
        {
            Dictionary<string, object> one = new Dictionary<string, object>();
            one["name"] = d.Name;
            one["base"] = d.Base.ToString("x", CultureInfo.InvariantCulture);
            one["size"] = d.Size;
            string version;
            if (versions.TryGetValue(d.Path, out version) && version != null)
            {
                one["version"] = version;
            }
            return one;
        }).ToArray();
        string text = new JavaScriptSerializer().Serialize(answer);
        if (text != json)
        {
            json = text;
            number++;
        }
    }

    /// <summary>The versions not read yet. Whether there were any.</summary>
    private bool ReadVersions(List<Loaded> loaded)
    {
        bool any = false;
        foreach (Loaded driver in loaded.Where(d => !versions.ContainsKey(d.Path)))
        {
            any = true;
            versions[driver.Path] = Version(driver.Path);
            Thread.Sleep(BetweenFilesMs);
        }
        return any;
    }

    /// <summary>The file version, or null for what has no file (the copies Windows keeps to write a dump with).</summary>
    private static string Version(string native)
    {
        string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        const string Root = @"\SystemRoot\";
        string file = native.StartsWith(Root, StringComparison.OrdinalIgnoreCase) ? Path.Combine(windows, native.Substring(Root.Length))
            : native.StartsWith(@"\??\", StringComparison.Ordinal) ? native.Substring(4)
            : null;
        try
        {
            if (file == null || !File.Exists(file))
            {
                return null;
            }
            FileVersionInfo info = FileVersionInfo.GetVersionInfo(file);
            return info.FileMajorPart + "." + info.FileMinorPart + "." + info.FileBuildPart + "." + info.FilePrivatePart;
        }
        catch (IOException)
        {
            return null;
        }
    }

    private static List<Loaded> Read()
    {
        List<Loaded> loaded = Query();
        if (loaded.All(d => d.Base == 0))
        {
            // Newer Windows gives the addresses only to a program that may debug others.
            Process.EnterDebugMode();
            try
            {
                loaded = Query();
            }
            finally
            {
                Process.LeaveDebugMode();
            }
        }
        return loaded.Where(d => d.Base != 0 && d.Size != 0).Take(MaxDrivers).ToList();
    }

    private static List<Loaded> Query()
    {
        int size = 256 * 1024;
        while (true)
        {
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                int needed;
                int status = NtQuerySystemInformation(ModuleInformation, buffer, size, out needed);
                if (status == LengthMismatch)
                {
                    size = Math.Max(size * 2, needed);
                    continue;
                }
                if (status != 0)
                {
                    throw new InvalidOperationException("Windows says 0x" + status.ToString("x8", CultureInfo.InvariantCulture));
                }
                List<Loaded> loaded = new List<Loaded>();
                int count = Marshal.ReadInt32(buffer);
                for (int i = 0; i < count; i++)
                {
                    loaded.Add(One(buffer, FirstEntry + i * EntryBytes));
                }
                return loaded;
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }
    }

    private static Loaded One(IntPtr buffer, int at)
    {
        byte[] path = new byte[PathBytes];
        Marshal.Copy(IntPtr.Add(buffer, at + PathAt), path, 0, PathBytes);
        int end = Array.IndexOf(path, (byte)0);
        Loaded one = new Loaded();
        one.Path = Encoding.ASCII.GetString(path, 0, end < 0 ? PathBytes : end);
        int name = Math.Min((int)(ushort)Marshal.ReadInt16(buffer, at + NameStartAt), one.Path.Length);
        one.Name = one.Path.Substring(name);
        one.Base = (ulong)Marshal.ReadInt64(buffer, at + BaseAt);
        one.Size = (uint)Marshal.ReadInt32(buffer, at + SizeAt);
        return one;
    }
}
