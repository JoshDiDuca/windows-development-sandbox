// SandboxTools.exe: what logon.cmd runs before the boot (sandbox.cpuLimit, sandbox.pageFileMb) and the flight recorder
// that runs for the sandbox's whole life. Compiled once per boot by logon.cmd (csc, /target:winexe: no window). C# 5.
// Never stops the boot: every subcommand exits 0 and writes what happened to C:\AgentData\logs\logon-hit.txt.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text.RegularExpressions;

static class Program
{
    private const string SessionFile = @"C:\AgentLaunch\session.json";
    private const string LogFolder = @"C:\AgentData\logs";
    private const string LogonLog = @"C:\AgentData\logs\logon-hit.txt";

    static int Main(string[] args)
    {
        string command = args.Length > 0 ? args[0] : "";
        Dictionary<string, string> options = Options(args);
        try
        {
            switch (command)
            {
                case "cpu-cap":
                    CpuCapCommand(options);
                    break;
                case "page-file":
                    PageFileCommand(options);
                    break;
                case "page-file-grow":
                    return PageFileGrowCommand(args.Length > 1 ? args[1] : "");
                case "memory-log":
                    Environment.CurrentDirectory = Path.GetTempPath();
                    new Recorder(RecorderSession.Read(Option(options, "session", SessionFile), Option(options, "dir", LogFolder))).Run(options.ContainsKey("once"));
                    break;
                default:
                    Log("SandboxTools: unknown command '" + command + "' (cpu-cap, page-file, page-file-grow, memory-log).");
                    break;
            }
        }
        catch (Exception e)
        {
            Log("SandboxTools " + command + ": " + e.Message);
        }
        return 0;
    }

    /// <summary>sandbox.cpuLimit: the caller (logon.cmd's cmd.exe) and everything it starts get a hard CPU cap.</summary>
    static void CpuCapCommand(Dictionary<string, string> options)
    {
        try
        {
            int percent = IntOption(options, "percent", 0);
            if (percent == 0)
            {
                percent = SessionNumber("cpuLimitPercent");
            }
            if (percent < 1 || percent >= 100)
            {
                return;
            }
            int pid = IntOption(options, "pid", 0);
            if (pid == 0)
            {
                pid = SandboxCpuCap.ParentProcessId();
            }
            SandboxCpuCap.Apply(pid, percent);
            Log("CPU capped at " + percent + "% of the PC (sandbox.cpuLimit): programs see " + SandboxCpuCap.UsableProcessors(Environment.ProcessorCount, percent) + " of " + Environment.ProcessorCount + " processors.");
        }
        catch (Exception e)
        {
            Log("CPU cap not applied (the sandbox runs uncapped): " + e.Message);
        }
    }

    /// <summary>
    /// page-file-grow &lt;mb&gt;: the governor asks for a larger paging file (only when free commit runs low). Grows to mb or
    /// less (capped at guest RAM; C: keeps 10 GB free), never smaller. Prints the new size; exit 0, or 1 with the reason.
    /// </summary>
    static int PageFileGrowCommand(string requested)
    {
        try
        {
            int wantedMb;
            if (!int.TryParse(requested, NumberStyles.Integer, CultureInfo.InvariantCulture, out wantedMb) || wantedMb < 1)
            {
                Console.Out.WriteLine("not a size in MB");
                return 1;
            }
            DriveInfo drive = new DriveInfo("C");
            int sizeMb = SandboxPageFile.GrowSizeMb(wantedMb, SandboxPageFile.TotalMemoryMb(), drive.AvailableFreeSpace, SandboxPageFile.ExistingBytes());
            if (sizeMb == 0)
            {
                Console.Out.WriteLine("no room to grow (C: keeps 10 GB free, the file never passes the RAM size)");
                return 1;
            }
            SandboxPageFile.Set(sizeMb);
            Console.Out.WriteLine(sizeMb.ToString(CultureInfo.InvariantCulture));
            return 0;
        }
        catch (Exception e)
        {
            Console.Out.WriteLine(e.Message);
            return 1;
        }
    }

    /// <summary>sandbox.pageFileMb: the paging file's first size now (auto: up to 8 GB, C: keeps 12 GB free); the governor grows it later.</summary>
    static void PageFileCommand(Dictionary<string, string> options)
    {
        try
        {
            string requested = Option(options, "size-mb", "");
            if (requested.Length == 0)
            {
                requested = SessionString("pageFileMb");
            }
            if (requested == "auto")
            {
                long totalMb = SandboxPageFile.TotalMemoryMb();
                DriveInfo drive = new DriveInfo("C");
                int autoMb = SandboxPageFile.AutoSizeMb(totalMb, drive.AvailableFreeSpace, SandboxPageFile.ExistingBytes());
                string disk = "C: is " + (drive.TotalSize / 1048576L) + " MB, " + (drive.AvailableFreeSpace / 1048576L) + " MB free, " + (SandboxPageFile.ExistingBytes() / 1048576L) + " MB of it the current paging file counted as free";
                if (autoMb < 1024)
                {
                    Log("Auto paging file left Windows' default: less than 1 GB available after keeping 12 GB free on C: (" + disk + ").");
                    return;
                }
                SandboxPageFile.Set(autoMb);
                Log("Paging file set to " + autoMb + " MB (sandbox.pageFileMb auto: at most 8 GB at first, capped at guest RAM and disk space; " + disk + "; 12 GB of C: stays free). The governor grows it when free commit runs low.");
                return;
            }
            int sizeMb;
            if (!int.TryParse(requested, NumberStyles.Integer, CultureInfo.InvariantCulture, out sizeMb)) return;
            if (sizeMb <= 0)
            {
                return;
            }
            sizeMb = SandboxPageFile.FitToDisk(sizeMb);
            SandboxPageFile.Set(sizeMb);
            Log("Paging file set to " + sizeMb + " MB, fixed (sandbox.pageFileMb: a number never grows).");
        }
        catch (Exception e)
        {
            Log("Paging file left as it is: " + e.Message);
        }
    }

    /// <summary>--name value pairs and --flag switches after the command.</summary>
    static Dictionary<string, string> Options(string[] args)
    {
        Dictionary<string, string> options = new Dictionary<string, string>();
        for (int i = 1; i < args.Length; i++)
        {
            if (!args[i].StartsWith("--"))
            {
                continue;
            }
            string name = args[i].Substring(2);
            bool hasValue = i + 1 < args.Length && !args[i + 1].StartsWith("--");
            options[name] = hasValue ? args[++i] : "";
        }
        return options;
    }

    static string Option(Dictionary<string, string> options, string name, string fallback)
    {
        string value;
        return options.TryGetValue(name, out value) && value.Length > 0 ? value : fallback;
    }

    static int IntOption(Dictionary<string, string> options, string name, int fallback)
    {
        int value;
        return int.TryParse(Option(options, name, ""), NumberStyles.Integer, CultureInfo.InvariantCulture, out value)
            ? value
            : fallback;
    }

    /// <summary>A top-level number in session.json (written by the host); 0 when it is missing or null.</summary>
    static int SessionNumber(string key)
    {
        string json = File.ReadAllText(SessionFile);
        Match m = Regex.Match(json, "\"" + Regex.Escape(key) + "\"\\s*:\\s*(-?\\d+)");
        int value;
        return m.Success && int.TryParse(m.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out value)
            ? value
            : 0;
    }

    static string SessionString(string key)
    {
        string json = File.ReadAllText(SessionFile);
        Match m = Regex.Match(json, "\\\"" + Regex.Escape(key) + "\\\"\\s*:\\s*(?:\\\"([^\\\"]*)\\\"|(-?\\d+))");
        return m.Success ? (m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value) : "";
    }

    static void Log(string line)
    {
        try
        {
            File.AppendAllText(LogonLog, line + Environment.NewLine);
        }
        catch (IOException)
        {
            // Logging is best effort: the boot goes on.
        }
        catch (UnauthorizedAccessException)
        {
            // Same.
        }
    }
}
