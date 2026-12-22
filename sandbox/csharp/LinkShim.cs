// link.exe and lib.exe stand-in for the sandbox's own MSVC copies (link-shim.ts installs it and keeps the real tools).
// The real linker writes its outputs through memory-mapped files, and on a mapped folder (the workspace share) that
// leaves files full of zeros. There are three ways to run it:
// - Under Unreal Build Accelerator (UbaDetours.dll is loaded in this process) UBA takes the outputs in memory and
//   writes them itself, whole. It picks its rules by the program's file name, so the real tool must be called link.exe
//   there: the copy in sandbox-real\ is run, which has its own DLLs beside it (link.real.exe gets no rules and leaves
//   zeros).
// - When an output (/OUT, /PDB, /ILK, /IMPLIB, /MANIFESTFILE, /MAP, /PGD, /WINMDFILE, or the .lib/.exp/.pdb/.ilk next
//   to /OUT) is on a mapped root, whoever the caller is: link.real.exe links into a folder under C:\nvm\link-shim, and
//   the results are copied back and checked. Response files (@file, UTF-16 or UTF-8) are read, and a rewritten copy is
//   made in the local folder; the original is never changed.
// - Otherwise link.real.exe runs with the arguments untouched.
// A link that cannot be planned, or whose copy is not whole, fails: it never passes with a damaged file.
// AGENT_LINK_SHIM=0 turns it into pure pass-through. AGENT_MAPPED_ROOTS (semicolon list) adds mapped roots;
// AGENT_LINK_SHIM_BASE moves the local folder (tests). Compiled inside the sandbox with csc.exe (C# 5), always with
// /platform:x64: UbaDetours reads a program's import table as 64-bit entries before it runs, and an AnyCPU program has
// 32-bit ones, so it crashed there (0xc0000005) or not by the luck of the file's layout.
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
        string folder = Path.GetDirectoryName(self);
        string tool = Path.GetFileNameWithoutExtension(self);
        string rawArgs = ArgumentsOf(Environment.CommandLine);
        bool uba = GetModuleHandleW("UbaDetours.dll") != IntPtr.Zero;
        string real = uba ? Path.Combine(folder, "sandbox-real", tool + ".exe") : Path.Combine(folder, tool + ".real.exe");
        if (!File.Exists(real))
        {
            Console.Error.WriteLine("link shim: the real tool was not found: " + real);
            return 1;
        }
        if (uba)
        {
            return Run(real, rawArgs);
        }
        Plan plan = null;
        if (Environment.GetEnvironmentVariable("AGENT_LINK_SHIM") != "0")
        {
            try
            {
                string[] roots = Roots();
                if (MayBeMapped(rawArgs, roots))
                {
                    plan = MakePlan(Tokenize(rawArgs), roots);
                }
            }
            catch (Exception e)
            {
                // Running the real tool as it is would leave files full of zeros and say it worked.
                Console.Error.WriteLine("link shim: could not prepare a local link: " + e.Message);
                return 1;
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
        AddUnasked(plan, started);
        return CopyBack(plan, started) ? 0 : 1;
    }

    // ---- planning ----

    sealed class Plan
    {
        public string Args;
        // Local path -> real path, in the order they are copied back.
        public List<string[]> Outputs = new List<string[]>();
        // Local folder -> real folder of every output, for the files the linker adds unasked (.exp by the import
        // library, .alt.* of /DYNAMICDEOPT).
        public List<string[]> Folders = new List<string[]>();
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

    /// <summary>Whether this makes a library (lib.exe, or link.exe /LIB as UnrealBuildTool calls it), which records no .pdb.</summary>
    static bool IsLibrarian(List<string> args)
    {
        if (Path.GetFileNameWithoutExtension(Assembly.GetExecutingAssembly().Location).Equals("lib", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return args.Exists(delegate(string a)
        {
            return a.Equals("/LIB", StringComparison.OrdinalIgnoreCase) || a.Equals("-LIB", StringComparison.OrdinalIgnoreCase);
        });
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
                plan.Folders.Add(new string[] { Path.GetDirectoryName(target), Path.GetDirectoryName(full) });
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
        if (pdbReal != null && !hasAltPath && !IsLibrarian(flat))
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
        rf.Tokens = Tokenize(text);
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
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr GetModuleHandleW(string name);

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

    /// <summary>Adds what this link wrote beside its outputs without being told a name for it.</summary>
    static void AddUnasked(Plan plan, DateTime started)
    {
        HashSet<string> known = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (string[] pair in plan.Outputs)
        {
            known.Add(pair[0]);
        }
        foreach (string[] folder in plan.Folders)
        {
            foreach (string file in Directory.GetFiles(folder[0]))
            {
                if (known.Add(file) && File.GetLastWriteTimeUtc(file) >= started)
                {
                    plan.Outputs.Add(new string[] { file, Path.Combine(folder[1], Path.GetFileName(file)) });
                }
            }
        }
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
            // Only what this link wrote, or what the real folder lacks or holds damaged (a clean, or zeros).
            if (src.LastWriteTimeUtc < started && dst.Exists && dst.Length == src.Length && !HoldsZeros(from, to))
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
                CheckCopy(from, to);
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

    const int Block = 65536;

    /// <summary>Throws unless the copy is as long as the original, holds data, and equals it in every sampled block.</summary>
    static void CheckCopy(string from, string to)
    {
        long length = new FileInfo(from).Length;
        if (new FileInfo(to).Length != length)
        {
            throw new IOException("the copy has another size than the linker's file");
        }
        bool data = length == 0;
        Sample(from, to, delegate(byte[] a, byte[] b, int size)
        {
            for (int i = 0; i < size; i++)
            {
                if (a[i] != b[i])
                {
                    throw new IOException("the copy differs from the linker's file");
                }
            }
            data |= !IsZero(b, size);
        });
        if (!data && AllZeros(to))
        {
            throw new IOException("the file is all zeros");
        }
    }

    /// <summary>Whether a file from an earlier build has only zeros where the linker's file has data.</summary>
    static bool HoldsZeros(string from, string to)
    {
        bool found = false;
        Sample(from, to, delegate(byte[] a, byte[] b, int size)
        {
            found |= IsZero(b, size) && !IsZero(a, size);
        });
        return found;
    }

    /// <summary>Reads the same 32 blocks, spread from the first to the last, of two files of one length.</summary>
    static void Sample(string from, string to, Action<byte[], byte[], int> each)
    {
        const int Samples = 32;
        byte[] a = new byte[Block];
        byte[] b = new byte[Block];
        using (FileStream x = OpenShared(from))
        using (FileStream y = OpenShared(to))
        {
            long blocks = (x.Length + Block - 1) / Block;
            long last = -1;
            for (int i = 0; i < Samples; i++)
            {
                long at = blocks <= Samples ? i : i * (blocks - 1) / (Samples - 1);
                if (at >= blocks || at == last)
                {
                    continue;
                }
                last = at;
                x.Position = at * Block;
                y.Position = at * Block;
                int size = Fill(x, a);
                if (Fill(y, b) != size)
                {
                    throw new IOException("the copy ends early");
                }
                each(a, b, size);
            }
        }
    }

    static FileStream OpenShared(string file)
    {
        return new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 4096);
    }

    static int Fill(Stream s, byte[] buffer)
    {
        int size = 0;
        int read;
        while (size < buffer.Length && (read = s.Read(buffer, size, buffer.Length - size)) > 0)
        {
            size += read;
        }
        return size;
    }

    static bool IsZero(byte[] buffer, int size)
    {
        for (int i = 0; i < size; i++)
        {
            if (buffer[i] != 0)
            {
                return false;
            }
        }
        return true;
    }

    static bool AllZeros(string file)
    {
        byte[] buffer = new byte[Block];
        using (FileStream s = OpenShared(file))
        {
            int size;
            while ((size = Fill(s, buffer)) > 0)
            {
                if (!IsZero(buffer, size))
                {
                    return false;
                }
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
    static List<string> Tokenize(string text)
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
