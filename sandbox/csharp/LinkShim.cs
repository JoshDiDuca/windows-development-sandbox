// link.exe and lib.exe stand-in for the sandbox's own MSVC copies (link-shim.ts renames the real ones to link.real.exe
// and lib.real.exe next to it). link.exe writing onto a mapped folder (the workspace share) leaves files full of
// zeros, so when an output (/OUT, /PDB, /ILK, /IMPLIB, /MANIFESTFILE, /MAP, /PGD, /WINMDFILE, or the .lib/.exp/.pdb/.ilk
// next to /OUT) is on a mapped root, the real tool links into a folder under C:\nvm\link-shim and the results are
// copied back afterwards. Otherwise the real tool runs with the arguments untouched. Response files (@file, UTF-16
// or UTF-8) are read, and a rewritten copy is made in the local folder; the original is never changed.
// AGENT_LINK_SHIM=0 turns it into pure pass-through. AGENT_MAPPED_ROOTS (semicolon list) adds mapped roots;
// AGENT_LINK_SHIM_BASE moves the local folder (tests). Compiled inside the sandbox with csc.exe (C# 5).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

static class LinkShim
{
    static readonly string[] BuiltinRoots = { @"C:\Projects\", @"C:\AgentData\", @"C:\PcInstalls\", @"C:\Mirror\", @"F:\" };
    // Options whose value is an output path.
    static readonly string[] OutputOptions = { "OUT", "PDB", "ILK", "IMPLIB", "MANIFESTFILE", "MAP", "PGD", "WINMDFILE" };
    // Files the linker puts beside /OUT when it is not told where.
    static readonly string[] Siblings = { ".pdb", ".ilk", ".lib", ".exp", ".map", ".manifest" };

    static int Main()
    {
        string self = Assembly.GetExecutingAssembly().Location;
        string real = Path.Combine(Path.GetDirectoryName(self), Path.GetFileNameWithoutExtension(self) + ".real.exe");
        string rawArgs = ArgumentsOf(Environment.CommandLine);
        if (!File.Exists(real))
        {
            Console.Error.WriteLine("link shim: the real tool was not found: " + real);
            return 1;
        }
        Plan plan = null;
        if (Environment.GetEnvironmentVariable("AGENT_LINK_SHIM") != "0")
        {
            try
            {
                string[] roots = Roots();
                if (MayBeMapped(rawArgs, roots) && !CalledByUnrealBuildTool())
                {
                    plan = MakePlan(Tokenize(rawArgs, false), roots);
                }
            }
            catch (Exception e)
            {
                // A shim fault must never break a link that would work: run the real tool as it is.
                Console.Error.WriteLine("link shim: not used (" + e.Message + ")");
            }
        }
        if (plan == null)
        {
            return Run(real, rawArgs);
        }
        if (Environment.GetEnvironmentVariable("AGENT_LINK_SHIM_DEBUG") == "1")
        {
            Console.Error.WriteLine("link shim: " + plan.Args);
        }
        DateTime started = DateTime.UtcNow.AddSeconds(-2);
        int code = Run(real, plan.Args);
        if (code != 0)
        {
            return code;
        }
        return CopyBack(plan, started) ? 0 : 1;
    }

    // ---- planning ----

    sealed class Plan
    {
        public string Args;
        // Local path -> real path, in the order they are copied back.
        public List<string[]> Outputs = new List<string[]>();
    }

    static string[] Roots()
    {
        List<string> roots = new List<string>(BuiltinRoots);
        string more = Environment.GetEnvironmentVariable("AGENT_MAPPED_ROOTS");
        if (!string.IsNullOrEmpty(more))
        {
            foreach (string r in more.Split(';'))
            {
                if (r.Trim().Length > 0)
                {
                    roots.Add(r.Trim().TrimEnd('\\') + "\\");
                }
            }
        }
        return roots.ToArray();
    }

    public static bool IsMapped(string full, string[] roots)
    {
        foreach (string root in roots)
        {
            if (full.StartsWith(root, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    /// <summary>The value of an output option ("OUT" for /OUT:x), or null when the token is not one.</summary>
    static string OutputOf(string token, out string option)
    {
        option = null;
        if (token.Length < 3 || (token[0] != '/' && token[0] != '-'))
        {
            return null;
        }
        int colon = token.IndexOf(':');
        if (colon < 0)
        {
            return null;
        }
        string name = token.Substring(1, colon - 1);
        foreach (string o in OutputOptions)
        {
            if (string.Equals(name, o, StringComparison.OrdinalIgnoreCase))
            {
                option = o;
                return token.Substring(colon + 1);
            }
        }
        return null;
    }

    /// <summary>Null when nothing is on a mapped root (pass through); otherwise the rewritten arguments.</summary>
    static Plan MakePlan(List<string> args, string[] roots)
    {
        string cwd = Environment.CurrentDirectory;
        // Expand response files first (a token starting with @ is a file of more arguments).
        List<string> flat = new List<string>();
        List<ResponseFile> responses = new List<ResponseFile>();
        foreach (string a in args)
        {
            if (a.Length > 1 && a[0] == '@')
            {
                string file = Path.GetFullPath(Path.Combine(cwd, a.Substring(1)));
                if (File.Exists(file))
                {
                    ResponseFile rf = ReadResponse(file, flat.Count);
                    responses.Add(rf);
                    flat.AddRange(rf.Tokens);
                    continue;
                }
            }
            flat.Add(a);
        }
        string outPath = null;
        bool hasAltPath = false;
        bool anyMapped = false;
        List<string[]> found = new List<string[]>(); // { token index, option, full path }
        for (int i = 0; i < flat.Count; i++)
        {
            string option;
            string value = OutputOf(flat[i], out option);
            if (value == null)
            {
                if (flat[i].StartsWith("/PDBALTPATH:", StringComparison.OrdinalIgnoreCase) || flat[i].StartsWith("-PDBALTPATH:", StringComparison.OrdinalIgnoreCase))
                {
                    hasAltPath = true;
                }
                continue;
            }
            if (value.Length == 0)
            {
                continue;
            }
            string full = Path.GetFullPath(Path.Combine(cwd, value));
            if (option == "OUT" && outPath == null)
            {
                outPath = full;
            }
            if (IsMapped(full, roots))
            {
                anyMapped = true;
            }
            found.Add(new string[] { i.ToString(), option, full });
        }
        if (!anyMapped)
        {
            return null;
        }
        string baseDir = Environment.GetEnvironmentVariable("AGENT_LINK_SHIM_BASE");
        if (string.IsNullOrEmpty(baseDir))
        {
            baseDir = @"C:\nvm\link-shim";
        }
        string key = (outPath ?? found[0][2]).ToLowerInvariant();
        string work = Path.Combine(baseDir, Hash(key));
        Directory.CreateDirectory(work);
        Plan plan = new Plan();
        Dictionary<string, string> local = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        string pdbReal = null;
        foreach (string[] f in found)
        {
            string full = f[2];
            if (!IsMapped(full, roots))
            {
                continue;
            }
            string target;
            if (!local.TryGetValue(full, out target))
            {
                string sub = f[1] == "OUT" ? "out" : "o" + local.Count;
                target = Path.Combine(Path.Combine(work, sub), Path.GetFileName(full));
                Directory.CreateDirectory(Path.GetDirectoryName(target));
                local[full] = target;
                plan.Outputs.Add(new string[] { target, full });
            }
            int index = int.Parse(f[0]);
            flat[index] = "/" + f[1] + ":" + target;
            if (f[1] == "PDB")
            {
                pdbReal = full;
            }
        }
        // The files the linker names after /OUT when it is not told: copy them back too.
        if (outPath != null && local.ContainsKey(outPath))
        {
            string localOut = local[outPath];
            foreach (string suffix in Siblings)
            {
                string name = suffix == ".manifest" ? outPath + suffix : Path.ChangeExtension(outPath, suffix);
                string localName = suffix == ".manifest" ? localOut + suffix : Path.ChangeExtension(localOut, suffix);
                if (!local.ContainsKey(name))
                {
                    plan.Outputs.Add(new string[] { localName, name });
                }
            }
            if (pdbReal == null)
            {
                pdbReal = Path.ChangeExtension(outPath, ".pdb");
            }
        }
        // The program records where its .pdb is: keep that the real place, not the local folder.
        if (pdbReal != null && !hasAltPath && Path.GetFileNameWithoutExtension(Assembly.GetExecutingAssembly().Location).Equals("link", StringComparison.OrdinalIgnoreCase))
        {
            flat.Add("/PDBALTPATH:" + pdbReal);
        }
        // Rewrite the response files to local copies, and the arguments that came from them become one @file each.
        plan.Args = Rebuild(args, flat, responses, work);
        return plan;
    }

    sealed class ResponseFile
    {
        public int Start;
        public List<string> Tokens;
        public Encoding Encoding;
        public bool Bom;
        public byte[] Preamble;
    }

    static ResponseFile ReadResponse(string file, int start)
    {
        byte[] bytes = File.ReadAllBytes(file);
        ResponseFile rf = new ResponseFile();
        rf.Start = start;
        int skip = 0;
        if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
        {
            rf.Encoding = new UnicodeEncoding(false, false);
            rf.Bom = true;
            rf.Preamble = new byte[] { 0xFF, 0xFE };
            skip = 2;
        }
        else if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF)
        {
            rf.Encoding = new UnicodeEncoding(true, false);
            rf.Bom = true;
            rf.Preamble = new byte[] { 0xFE, 0xFF };
            skip = 2;
        }
        else if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
        {
            rf.Encoding = new UTF8Encoding(false);
            rf.Bom = true;
            rf.Preamble = new byte[] { 0xEF, 0xBB, 0xBF };
            skip = 3;
        }
        else
        {
            rf.Encoding = new UTF8Encoding(false, true);
        }
        string text;
        try
        {
            text = rf.Encoding.GetString(bytes, skip, bytes.Length - skip);
        }
        catch (ArgumentException)
        {
            rf.Encoding = Encoding.Default; // not valid UTF-8: an ANSI file
            text = rf.Encoding.GetString(bytes, skip, bytes.Length - skip);
        }
        rf.Tokens = Tokenize(text, true);
        return rf;
    }

    static string Rebuild(List<string> original, List<string> flat, List<ResponseFile> responses, string work)
    {
        StringBuilder sb = new StringBuilder();
        int next = 0; // index into flat of the next token
        int ri = 0;
        int count = 0;
        foreach (string a in original)
        {
            if (ri < responses.Count && responses[ri].Start == next && a.Length > 1 && a[0] == '@')
            {
                ResponseFile rf = responses[ri++];
                string rsp = Path.Combine(work, "rsp" + (count++) + ".rsp");
                StringBuilder body = new StringBuilder();
                for (int i = 0; i < rf.Tokens.Count; i++)
                {
                    body.Append(Quote(flat[rf.Start + i])).Append("\r\n");
                }
                byte[] preamble = rf.Bom ? rf.Preamble : new byte[0];
                byte[] data = rf.Encoding.GetBytes(body.ToString());
                using (FileStream fs = new FileStream(rsp, FileMode.Create, FileAccess.Write))
                {
                    fs.Write(preamble, 0, preamble.Length);
                    fs.Write(data, 0, data.Length);
                }
                next += rf.Tokens.Count;
                sb.Append(sb.Length > 0 ? " " : "").Append(Quote("@" + rsp));
            }
            else
            {
                sb.Append(sb.Length > 0 ? " " : "").Append(Quote(flat[next]));
                next++;
            }
        }
        for (; next < flat.Count; next++)
        {
            sb.Append(sb.Length > 0 ? " " : "").Append(Quote(flat[next]));
        }
        return sb.ToString();
    }

    // ---- running and copying back ----

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo
    {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref StartupInfo si, out ProcessInfo pi);
    [DllImport("kernel32.dll")]
    static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")]
    static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr h);

    // Runs the tool with the caller's own console handles; CreateProcess directly, because System.Diagnostics.Process
    // costs about 30 ms of start-up on every one of the many links a build makes.
    static int Run(string exe, string args)
    {
        Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; };
        StartupInfo si = new StartupInfo();
        si.cb = Marshal.SizeOf(typeof(StartupInfo));
        ProcessInfo pi;
        StringBuilder cmd = new StringBuilder("\"" + exe + "\" " + args);
        if (!CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, null, ref si, out pi))
        {
            Console.Error.WriteLine("link shim: could not start " + exe + " (error " + Marshal.GetLastWin32Error() + ")");
            return 1;
        }
        WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
        uint code;
        GetExitCodeProcess(pi.hProcess, out code);
        CloseHandle(pi.hProcess);
        CloseHandle(pi.hThread);
        return unchecked((int)code);
    }

    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr h, int cls, ref ProcessBasic info, int size, out int returned);
    [DllImport("kernel32.dll")]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageNameW(IntPtr h, int flags, StringBuilder name, ref int size);

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessBasic
    {
        public IntPtr ExitStatus, PebBase, AffinityMask, BasePriority, UniqueProcessId, InheritedFromUniqueProcessId;
    }

    /// <summary>UnrealBuildTool's links already come out intact on a mapped folder: its own tools call straight through.</summary>
    public static bool IsUnrealBuildToolName(string imageFile)
    {
        string name = Path.GetFileNameWithoutExtension(imageFile ?? "");
        return name.StartsWith("UnrealBuildTool", StringComparison.OrdinalIgnoreCase)
            || name.StartsWith("UbaAgent", StringComparison.OrdinalIgnoreCase)
            || name.StartsWith("UbaHost", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>UE 5.x runs UnrealBuildTool as "dotnet UnrealBuildTool.dll" (Build.bat): the parent is then dotnet.exe.</summary>
    public static bool IsDotnetHostName(string imageFile)
    {
        return string.Equals(Path.GetFileNameWithoutExtension(imageFile ?? ""), "dotnet", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Whether a dotnet.exe command line runs UnrealBuildTool.dll.</summary>
    public static bool RunsUnrealBuildToolDll(string commandLine)
    {
        return (commandLine ?? "").IndexOf("UnrealBuildTool.dll", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    [DllImport("kernel32.dll")]
    static extern bool ReadProcessMemory(IntPtr h, IntPtr address, byte[] buffer, int size, out IntPtr read);

    /// <summary>The command line of a 64-bit process from its PEB (the handle needs QUERY_INFORMATION and VM_READ); null when it cannot be read.</summary>
    static string ReadCommandLine(IntPtr process)
    {
        if (IntPtr.Size != 8)
        {
            return null;
        }
        ProcessBasic info = new ProcessBasic();
        int returned;
        if (NtQueryInformationProcess(process, 0, ref info, Marshal.SizeOf(typeof(ProcessBasic)), out returned) != 0 || info.PebBase == IntPtr.Zero)
        {
            return null;
        }
        byte[] pointer = new byte[8];
        IntPtr read;
        // PEB.ProcessParameters at +0x20; RTL_USER_PROCESS_PARAMETERS.CommandLine (a UNICODE_STRING) at +0x70.
        if (!ReadProcessMemory(process, new IntPtr(info.PebBase.ToInt64() + 0x20), pointer, 8, out read))
        {
            return null;
        }
        long parameters = BitConverter.ToInt64(pointer, 0);
        byte[] unicode = new byte[16];
        if (parameters == 0 || !ReadProcessMemory(process, new IntPtr(parameters + 0x70), unicode, 16, out read))
        {
            return null;
        }
        int length = BitConverter.ToUInt16(unicode, 0);
        long buffer = BitConverter.ToInt64(unicode, 8);
        if (length == 0 || length > 32768 || buffer == 0)
        {
            return null;
        }
        byte[] text = new byte[length];
        if (!ReadProcessMemory(process, new IntPtr(buffer), text, length, out read))
        {
            return null;
        }
        return Encoding.Unicode.GetString(text, 0, length);
    }

    static bool CalledByUnrealBuildTool()
    {
        try
        {
            ProcessBasic info = new ProcessBasic();
            int returned;
            if (NtQueryInformationProcess(Process.GetCurrentProcess().Handle, 0, ref info, Marshal.SizeOf(typeof(ProcessBasic)), out returned) != 0)
            {
                return false;
            }
            int parentId = info.InheritedFromUniqueProcessId.ToInt32();
            IntPtr parent = OpenProcess(0x1000, false, parentId); // QUERY_LIMITED_INFORMATION
            if (parent == IntPtr.Zero)
            {
                return false;
            }
            string image;
            try
            {
                StringBuilder name = new StringBuilder(1024);
                int size = name.Capacity;
                if (!QueryFullProcessImageNameW(parent, 0, name, ref size))
                {
                    return false;
                }
                image = name.ToString();
            }
            finally
            {
                CloseHandle(parent);
            }
            if (IsUnrealBuildToolName(image))
            {
                return true;
            }
            if (!IsDotnetHostName(image))
            {
                return false; // any other parent: no command line is read
            }
            IntPtr reader = OpenProcess(0x0410, false, parentId); // QUERY_INFORMATION | VM_READ
            if (reader == IntPtr.Zero)
            {
                return false;
            }
            try
            {
                return RunsUnrealBuildToolDll(ReadCommandLine(reader));
            }
            finally
            {
                CloseHandle(reader);
            }
        }
        catch (Exception)
        {
            return false; // cannot tell: use the shim
        }
    }

    /// <summary>A cheap look before any parsing: only a mapped working folder, or a mapped root in the arguments or in a response file, needs the full plan.</summary>
    static bool MayBeMapped(string raw, string[] roots)
    {
        if (IsMapped(Environment.CurrentDirectory.TrimEnd('\\') + "\\", roots))
        {
            return true;
        }
        if (Mentions(raw, roots))
        {
            return true;
        }
        foreach (string token in raw.Split(' '))
        {
            string t = token.Trim('"');
            if (t.Length > 1 && t[0] == '@')
            {
                try
                {
                    string file = Path.Combine(Environment.CurrentDirectory, t.Substring(1));
                    if (File.Exists(file) && Mentions(ReadResponse(file, 0).Encoding.GetString(File.ReadAllBytes(file)), roots))
                    {
                        return true;
                    }
                }
                catch (Exception)
                {
                    return true; // cannot tell: take the careful way
                }
            }
        }
        return false;
    }

    static bool Mentions(string text, string[] roots)
    {
        string flat = text.Replace('/', '\\');
        foreach (string root in roots)
        {
            if (flat.IndexOf(root, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return true;
            }
        }
        return false;
    }

    static bool CopyBack(Plan plan, DateTime started)
    {
        foreach (string[] pair in plan.Outputs)
        {
            string from = pair[0];
            string to = pair[1];
            FileInfo src = new FileInfo(from);
            if (!src.Exists)
            {
                continue;
            }
            FileInfo dst = new FileInfo(to);
            // Only what this link wrote, or what the real folder lacks or holds differently (a clean, or all zeros).
            if (src.LastWriteTimeUtc < started && dst.Exists && dst.Length == src.Length)
            {
                continue;
            }
            string tmp = to + ".shim" + Process.GetCurrentProcess().Id;
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(to));
                File.Copy(from, tmp, true);
                if (File.Exists(to))
                {
                    File.Delete(to);
                }
                File.Move(tmp, to);
            }
            catch (Exception e)
            {
                try { File.Delete(tmp); } catch (Exception) { /* nothing left to clean */ }
                try { File.Delete(to); } catch (Exception) { /* a half file must not stay; the error below says so */ }
                Console.Error.WriteLine("link shim: could not copy " + to + ": " + e.Message);
                return false;
            }
        }
        return true;
    }

    // ---- text ----

    static string Quote(string s)
    {
        if (s.Length > 0 && s.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0)
        {
            return s;
        }
        return "\"" + s.Replace("\"", "") + "\"";
    }

    /// <summary>
    /// Arguments as link.exe reads them: split on white space, a double quote switches grouping on and off (it is not
    /// part of the value) and a backslash means nothing special. Newlines split only response files.
    /// </summary>
    static List<string> Tokenize(string text, bool unused)
    {
        List<string> result = new List<string>();
        StringBuilder cur = new StringBuilder();
        bool inQuote = false;
        bool has = false;
        foreach (char c in text)
        {
            if (c == '"')
            {
                inQuote = !inQuote;
                has = true;
            }
            else if (!inQuote && (c == ' ' || c == '\t' || c == '\r' || c == '\n'))
            {
                if (has)
                {
                    result.Add(cur.ToString());
                    cur.Length = 0;
                    has = false;
                }
            }
            else
            {
                cur.Append(c);
                has = true;
            }
        }
        if (has)
        {
            result.Add(cur.ToString());
        }
        return result;
    }

    static string Hash(string s)
    {
        uint hash = 2166136261;
        foreach (char c in s)
        {
            hash = (hash ^ c) * 16777619;
        }
        return hash.ToString("x8");
    }

    // Everything after the program name, untouched, so quoting survives exactly as the caller wrote it.
    static string ArgumentsOf(string commandLine)
    {
        string s = commandLine.TrimStart();
        int end;
        if (s.StartsWith("\""))
        {
            end = s.IndexOf('"', 1);
            end = end < 0 ? s.Length : end + 1;
        }
        else
        {
            end = s.IndexOf(' ');
            if (end < 0)
            {
                end = s.Length;
            }
        }
        return s.Substring(end).TrimStart();
    }
}
