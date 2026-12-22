// Stand-in for the real npm and for BuildDisk.exe in the node-bind test: appends "<exe name>|<cwd>|<arguments>" to the
// file in FAKE_PM_LOG. FAKE_PM_EXIT is its exit code.
using System;
using System.IO;

static class FakePm
{
    static int Main()
    {
        string line = Environment.CommandLine;
        string args = line.Substring(line.IndexOf(".exe", StringComparison.OrdinalIgnoreCase) + 4).TrimStart('"', ' ');
        string me = Path.GetFileName(Environment.GetCommandLineArgs()[0]);
        File.AppendAllText(Environment.GetEnvironmentVariable("FAKE_PM_LOG"), me + "|" + Environment.CurrentDirectory + "|" + args + "\n");
        string watch = Environment.GetEnvironmentVariable("FAKE_PM_WATCH"); // a file whose text is logged while this tool runs
        if (!string.IsNullOrEmpty(watch))
        {
            File.AppendAllText(Environment.GetEnvironmentVariable("FAKE_PM_LOG"), "watch|" + (File.Exists(watch) ? File.ReadAllText(watch) : "none") + "\n");
        }
        string hold = Environment.GetEnvironmentVariable("FAKE_PM_HOLD"); // keep running until this file exists (at most 30 s)
        for (int i = 0; !string.IsNullOrEmpty(hold) && !File.Exists(hold) && i < 300; i++)
        {
            System.Threading.Thread.Sleep(100);
        }
        return int.Parse(Environment.GetEnvironmentVariable("FAKE_PM_EXIT") ?? "0");
    }
}
