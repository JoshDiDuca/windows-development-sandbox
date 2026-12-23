// openssl.exe stand-in on the sandbox's PATH (tools\shims), running the copy Git for Windows ships in
// its ucrt64\bin (mingw64\bin in older releases). A real .exe, so CreateProcess callers (Rust's Command::new("openssl"), Node's spawn) find it,
// which a .cmd would not be; and that folder itself stays off PATH, where it would shadow the MinGW gcc.
// It finds Git in AGENT_GIT_ROOT (the copy on the sandbox's disk), else relative to itself (<tools>\shims\openssl.exe
// -> <tools>\git\...), and sets OPENSSL_CONF for the child
// only when the caller has none. C# 5 (compiled in the sandbox by the .NET Framework csc).
using System;
using System.Diagnostics;
using System.IO;

static class OpenSsl
{
    static int Main()
    {
        string here = Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location);
        string platform = PlatformFolder(Environment.GetEnvironmentVariable("AGENT_GIT_ROOT")) ??
            PlatformFolder(Path.GetFullPath(Path.Combine(here, "..\\git")));
        if (platform == null)
        {
            Console.Error.WriteLine("openssl is not available: Git for Windows is not installed in this sandbox.");
            return 127;
        }
        string exe = Path.Combine(platform, "bin\\openssl.exe");
        ProcessStartInfo start = new ProcessStartInfo(exe, ArgumentsOf(Environment.CommandLine));
        start.UseShellExecute = false;
        string conf = Path.Combine(platform, "etc\\ssl\\openssl.cnf");
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("OPENSSL_CONF")) && File.Exists(conf))
        {
            start.EnvironmentVariables["OPENSSL_CONF"] = conf;
        }
        using (Process p = Process.Start(start))
        {
            p.WaitForExit();
            return p.ExitCode;
        }
    }

    // The folder of this Git that has bin\openssl.exe, or null.
    static string PlatformFolder(string git)
    {
        if (string.IsNullOrEmpty(git))
        {
            return null;
        }
        foreach (string name in new[] { "ucrt64", "mingw64", "clangarm64", "mingw32" })
        {
            string folder = Path.Combine(git, name);
            if (File.Exists(Path.Combine(folder, "bin\\openssl.exe")))
            {
                return folder;
            }
        }
        return null;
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
