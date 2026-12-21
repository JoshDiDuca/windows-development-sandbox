// Stand-in for UnrealBuildTool.exe in the link-shim test: starts the program in argument 0 and passes on its exit code.
using System;
using System.Diagnostics;

static class FakeParent
{
    static int Main(string[] args)
    {
        string rest = Environment.CommandLine.Substring(Environment.CommandLine.IndexOf(args[0], StringComparison.Ordinal) + args[0].Length).TrimStart('"', ' ');
        ProcessStartInfo start = new ProcessStartInfo(args[0], rest);
        start.UseShellExecute = false;
        using (Process p = Process.Start(start))
        {
            p.WaitForExit();
            return p.ExitCode;
        }
    }
}
