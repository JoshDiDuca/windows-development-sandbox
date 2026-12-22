// Which installed .NET SDK a Visual Studio MSBuild.exe should use. Pure logic (no MSBuild types): SandboxSdkResolver.dll
// calls it, and the self-test runs it through SdkChoiceTool.exe on a fake dotnet root. C# 5 only.
//
// Rules, as the dotnet docs define them (global.json "sdk": version, rollForward, allowPrerelease):
//  - only SDKs whose minimumMSBuildVersion file is no higher than the running MSBuild are used (no file: compatible);
//  - no global.json version: the newest compatible release;
//  - a version with rollForward (default latestPatch): disable, patch, feature, minor, major, latestPatch,
//    latestFeature, latestMinor, latestMajor;
//  - nothing fits: a message that says why (the pinned SDK is not installed / needs a newer MSBuild / none fits).
using System;
using System.Collections.Generic;
using System.IO;
using System.Web.Script.Serialization;

namespace SandboxSdk
{
    public sealed class SdkVersion : IComparable<SdkVersion>
    {
        public readonly int Major;
        public readonly int Minor;
        public readonly int Patch;
        public readonly string Pre;
        public readonly string Text;

        SdkVersion(int major, int minor, int patch, string pre, string text)
        {
            Major = major; Minor = minor; Patch = patch; Pre = pre; Text = text;
        }

        /// <summary>The feature band: 9.0.321 is band 3 (patch 21 of it).</summary>
        public int Band { get { return Patch / 100; } }

        public static SdkVersion Parse(string text)
        {
            if (text == null) return null;
            string main = text.Trim();
            string pre = null;
            int dash = main.IndexOf('-');
            if (dash >= 0) { pre = main.Substring(dash + 1); main = main.Substring(0, dash); }
            string[] parts = main.Split('.');
            if (parts.Length != 3) return null;
            int a, b, c;
            if (!int.TryParse(parts[0], out a) || !int.TryParse(parts[1], out b) || !int.TryParse(parts[2], out c)) return null;
            if (a < 0 || b < 0 || c < 0) return null;
            return new SdkVersion(a, b, c, pre, text.Trim());
        }

        public int CompareTo(SdkVersion o)
        {
            if (Major != o.Major) return Major.CompareTo(o.Major);
            if (Minor != o.Minor) return Minor.CompareTo(o.Minor);
            if (Patch != o.Patch) return Patch.CompareTo(o.Patch);
            if (Pre == null && o.Pre == null) return 0;
            if (Pre == null) return 1; // a release is above its previews
            if (o.Pre == null) return -1;
            return string.CompareOrdinal(Pre, o.Pre);
        }

        public override string ToString() { return Text; }
    }

    public sealed class Choice
    {
        /// <summary>The chosen sdk\&lt;version&gt; folder name, or null with Failure set.</summary>
        public string Version;
        public string Failure;
    }

    public static class SdkChoice
    {
        const long MaxGlobalJsonBytes = 64 * 1024;
        const int MaxLevels = 32;

        sealed class Entry
        {
            public SdkVersion V;
            public Version Min; // null: compatible with every MSBuild
        }

        sealed class Pin
        {
            public string File;
            public string Version;
            public string RollForward;
            public bool? AllowPrerelease;
        }

        /// <summary>The Sdk folder of an SDK name inside a chosen SDK version, or null when the name is not a plain
        /// folder name or the result would leave the SDK's Sdks folder (the name comes from a project file).</summary>
        public static string SdkPath(string root, string version, string name)
        {
            if (string.IsNullOrEmpty(name) || name.IndexOfAny(new char[] { (char)92, (char)47, (char)58 }) >= 0 || name.Contains("..")) return null;
            string sdks = Path.GetFullPath(Path.Combine(root, "sdk", version, "Sdks")) + Path.DirectorySeparatorChar;
            string full = Path.GetFullPath(Path.Combine(sdks, name, "Sdk"));
            return full.StartsWith(sdks, StringComparison.OrdinalIgnoreCase) ? full : null;
        }

        public static Choice Choose(string root, string startDir, Version msbuild)
        {
            List<Entry> all = Installed(root);
            Pin pin = FindPin(startDir);
            Choice c = new Choice();
            if (pin == null || pin.Version == null)
            {
                bool pre = pin != null && pin.AllowPrerelease == true;
                Entry best = Newest(all, delegate(Entry e) { return Compatible(e, msbuild) && (pre || e.V.Pre == null); });
                if (best != null) { c.Version = best.V.Text; return c; }
                c.Failure = all.Count == 0
                    ? "no .NET SDK is installed in " + Path.Combine(root, "sdk")
                    : "none of the installed .NET SDKs works with MSBuild " + Short(msbuild) + " (" + Describe(all) + "): use dotnet build, or install an SDK that does";
                return c;
            }
            SdkVersion req = SdkVersion.Parse(pin.Version);
            if (req == null)
            {
                c.Failure = pin.File + " has an sdk version that is not a full version (like 9.0.300): " + pin.Version;
                return c;
            }
            string rollText = pin.RollForward ?? "latestPatch";
            string roll = rollText.ToLowerInvariant();
            bool allowPre = pin.AllowPrerelease ?? (req.Pre != null);
            List<Entry> pool = all.FindAll(delegate(Entry e) { return allowPre || e.V.Pre == null; });
            if (!KnownRoll(roll))
            {
                c.Failure = pin.File + " has an unknown rollForward value: " + pin.RollForward;
                return c;
            }
            Entry fits = Pick(pool.FindAll(delegate(Entry e) { return Compatible(e, msbuild); }), req, roll);
            if (fits != null) { c.Version = fits.V.Text; return c; }
            Entry any = Pick(pool, req, roll);
            if (any != null)
            {
                c.Failure = pin.File + " pins .NET SDK " + req.Text + " (rollForward " + rollText + ")" + (any.V.Text == req.Text ? "" : ", which means SDK " + any.V.Text)
                    + ": it needs MSBuild " + (any.Min == null ? "?" : Short(any.Min)) + " and this is MSBuild " + Short(msbuild)
                    + ": use dotnet build, or pin an SDK that works with this MSBuild (installed: " + Describe(all) + ")";
                return c;
            }
            c.Failure = pin.File + " pins .NET SDK " + req.Text + " (rollForward " + rollText + "), which is not installed"
                + (all.Count == 0 ? "" : " (installed: " + Describe(all) + ")");
            return c;
        }

        static string Short(Version v)
        {
            return v.Major + "." + v.Minor;
        }

        static string Describe(List<Entry> all)
        {
            List<string> names = new List<string>();
            foreach (Entry e in all)
                names.Add(e.V.Text + (e.Min == null ? "" : " needs MSBuild " + Short(e.Min)));
            return string.Join(", ", names.ToArray());
        }

        static bool Compatible(Entry e, Version msbuild)
        {
            return e.Min == null || e.Min.CompareTo(msbuild) <= 0;
        }

        static bool KnownRoll(string roll)
        {
            switch (roll)
            {
                case "disable": case "patch": case "feature": case "minor": case "major":
                case "latestpatch": case "latestfeature": case "latestminor": case "latestmajor":
                    return true;
            }
            return false;
        }

        static List<Entry> Installed(string root)
        {
            List<Entry> list = new List<Entry>();
            string sdk = Path.Combine(root, "sdk");
            string[] dirs;
            try { dirs = Directory.GetDirectories(sdk); }
            catch (Exception) { return list; } // no SDK folder: nothing installed
            foreach (string dir in dirs)
            {
                SdkVersion v = SdkVersion.Parse(Path.GetFileName(dir));
                if (v == null || !Directory.Exists(Path.Combine(dir, "Sdks"))) continue;
                Entry e = new Entry();
                e.V = v;
                try
                {
                    string text = File.ReadAllText(Path.Combine(dir, "minimumMSBuildVersion")).Trim();
                    Version min;
                    if (Version.TryParse(text, out min)) e.Min = min;
                }
                catch (Exception) { } // no such file: compatible with every MSBuild
                list.Add(e);
            }
            return list;
        }

        static Entry Newest(List<Entry> list, Predicate<Entry> keep)
        {
            Entry best = null;
            foreach (Entry e in list)
                if (keep(e) && (best == null || e.V.CompareTo(best.V) > 0)) best = e;
            return best;
        }

        /// <summary>The highest patch of the lowest group (by key) among the entries; null when there are none.</summary>
        static Entry NextGroup(List<Entry> set, Converter<Entry, long> key)
        {
            if (set.Count == 0) return null;
            long low = long.MaxValue;
            foreach (Entry e in set) low = Math.Min(low, key(e));
            return Newest(set, delegate(Entry e) { return key(e) == low; });
        }

        static Entry Pick(List<Entry> list, SdkVersion r, string roll)
        {
            List<Entry> ge = list.FindAll(delegate(Entry e) { return e.V.CompareTo(r) >= 0; });
            List<Entry> band = ge.FindAll(delegate(Entry e) { return e.V.Major == r.Major && e.V.Minor == r.Minor && e.V.Band == r.Band; });
            Entry exact = list.Find(delegate(Entry e) { return e.V.CompareTo(r) == 0; });
            switch (roll)
            {
                case "disable": return exact;
                case "latestpatch": return Newest(band, delegate(Entry e) { return true; });
                case "patch": return exact ?? Newest(band, delegate(Entry e) { return true; });
                case "latestfeature":
                    return Newest(ge, delegate(Entry e) { return e.V.Major == r.Major && e.V.Minor == r.Minor; });
                case "latestminor":
                    return Newest(ge, delegate(Entry e) { return e.V.Major == r.Major; });
                case "latestmajor":
                    return Newest(ge, delegate(Entry e) { return true; });
                case "feature":
                    return exact ?? Newest(band, delegate(Entry e) { return true; }) ?? NextGroup(
                        ge.FindAll(delegate(Entry e) { return e.V.Major == r.Major && e.V.Minor == r.Minor; }),
                        delegate(Entry e) { return e.V.Band; });
                case "minor":
                    return exact ?? Newest(band, delegate(Entry e) { return true; }) ?? NextGroup(
                        ge.FindAll(delegate(Entry e) { return e.V.Major == r.Major; }),
                        delegate(Entry e) { return (long)e.V.Minor * 1000 + e.V.Band; });
                case "major":
                    return exact ?? Newest(band, delegate(Entry e) { return true; }) ?? NextGroup(
                        ge,
                        delegate(Entry e) { return ((long)e.V.Major * 1000 + e.V.Minor) * 1000 + e.V.Band; });
            }
            return null;
        }

        /// <summary>The nearest global.json above startDir (at most 32 levels) that is readable and under 64 KB.</summary>
        static Pin FindPin(string startDir)
        {
            string dir = startDir;
            for (int i = 0; i < MaxLevels && !string.IsNullOrEmpty(dir); i++)
            {
                string file = Path.Combine(dir, "global.json");
                Pin pin = ReadPin(file);
                if (pin != null) return pin;
                dir = Path.GetDirectoryName(dir);
            }
            return null;
        }

        static object Get(Dictionary<string, object> d, string name)
        {
            foreach (KeyValuePair<string, object> kv in d)
                if (string.Equals(kv.Key, name, StringComparison.OrdinalIgnoreCase)) return kv.Value;
            return null;
        }

        static Pin ReadPin(string file)
        {
            try
            {
                FileInfo info = new FileInfo(file);
                if (!info.Exists || info.Length > MaxGlobalJsonBytes) return null;
                JavaScriptSerializer json = new JavaScriptSerializer();
                json.MaxJsonLength = (int)MaxGlobalJsonBytes;
                Dictionary<string, object> root = json.DeserializeObject(File.ReadAllText(file)) as Dictionary<string, object>;
                if (root == null) return null;
                Pin pin = new Pin();
                pin.File = file;
                Dictionary<string, object> sdk = Get(root, "sdk") as Dictionary<string, object>;
                if (sdk != null)
                {
                    pin.Version = Get(sdk, "version") as string;
                    pin.RollForward = Get(sdk, "rollForward") as string;
                    object pre = Get(sdk, "allowPrerelease");
                    if (pre is bool) pin.AllowPrerelease = (bool)pre;
                }
                return pin;
            }
            catch (Exception)
            {
                return null; // unreadable or not JSON: the dotnet CLI would say so; here the search goes on
            }
        }
    }
}
