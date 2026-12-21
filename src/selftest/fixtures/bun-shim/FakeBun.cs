// Stand-in for the real bun in the bun-shim test: appends "<cwd>|<arguments>" to the file in FAKE_BUN_LOG, and with
// --lockfile-only writes bun.lock and changes package.json (adds a "fake" dependency) the way the real one does.
// FAKE_BUN_EXIT is its exit code.
using System;
using System.IO;

static class FakeBun
{
    static int Main()
    {
        string line = Environment.CommandLine;
        string args = line.Substring(line.IndexOf(".exe", StringComparison.OrdinalIgnoreCase) + 4).TrimStart('"', ' ');
        File.AppendAllText(Environment.GetEnvironmentVariable("FAKE_BUN_LOG"), Environment.CurrentDirectory + "|" + args + "\n");
        int code = int.Parse(Environment.GetEnvironmentVariable("FAKE_BUN_EXIT") ?? "0");
        if (code == 0 && args.Contains("--lockfile-only"))
        {
            File.WriteAllText("bun.lock", "locked\n");
            File.WriteAllText("package.json", File.ReadAllText("package.json").Replace("\"name\"", "\"fake\":1,\"name\""));
        }
        return code;
    }
}
