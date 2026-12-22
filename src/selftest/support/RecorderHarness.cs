// The flight recorder with temp folders, loopback only, and two things a test can make stop answering while the file
// <root>\stall exists: the "project" heartbeat and the writer of the data folder's copy. Command lines are made
// up: "long-command.exe wait" (a copy of this program) has 26,600 characters, reading "hang-command.exe" hangs. C# 5.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Threading;

static class RecorderHarness
{
    static int Main(string[] args)
    {
        // "redact <in> <out>": each line of <in> with its credentials blanked, for comparing with the audit's rule.
        if (args.Length == 3 && args[0] == "redact")
        {
            File.WriteAllLines(args[2], Array.ConvertAll(File.ReadAllLines(args[1]), Redact.CommandLine));
            return 0;
        }
        // "pace <file>": the seconds at which a state that changes only at second 100 gets a line, over two hours.
        if (args.Length == 2 && args[0] == "pace")
        {
            Pace pace = new Pace();
            List<string> told = new List<string>();
            for (int second = 0; second < 7200; second++)
            {
                if (pace.Due(second < 100 ? "in create" : "in delete", second * 1000L))
                {
                    told.Add(second.ToString());
                }
            }
            File.WriteAllLines(args[1], told.ToArray());
            return 0;
        }
        if (args[0] == "wait")
        {
            Thread.Sleep(120000);
            return 0;
        }
        string root = args[0];
        string stall = Path.Combine(root, "stall");
        Action hang = () =>
        {
            while (File.Exists(stall))
            {
                Thread.Sleep(50);
            }
        };
        RecorderSetup setup = new RecorderSetup();
        setup.LocalFolder = Path.Combine(root, "local");
        setup.DataFolder = Path.Combine(root, "data");
        setup.PublishFile = Path.Combine(root, "recorder.json");
        setup.ViewerFile = Path.Combine(root, "viewers.log");
        setup.LaunchId = "1-abc";
        setup.Bind = IPAddress.Loopback;
        setup.BeforeDataWrite = hang;
        setup.ReadCommand = MadeUpCommand;
        Action<Action<string>> project = Beat.File(Path.Combine(root, "project"));
        setup.Beats.Add(new KeyValuePair<string, Action<Action<string>>>("folder project", step =>
        {
            project(step);
            step("rename");
            hang();
        }));
        setup.Beats.Add(new KeyValuePair<string, Action<Action<string>>>("new process", Beat.NewProcess()));
        setup.Beats.Add(new KeyValuePair<string, Action<Action<string>>>("Windows files", Beat.SystemFile()));
        // Hangs before it names a step, after a round that ended in "delete".
        setup.Beats.Add(new KeyValuePair<string, Action<Action<string>>>("folder second", step =>
        {
            hang();
            step("delete");
        }));
        new Recorder(setup).Run(false);
        return 0;
    }

    private static string MadeUpCommand(int id)
    {
        IntPtr process = ProcessLook.Open(id);
        string name = ProcessLook.Name(process);
        ProcessLook.CloseHandle(process);
        if (name == "hang-command.exe")
        {
            Thread.Sleep(Timeout.Infinite);
        }
        return name == "long-command.exe" ? "bash.exe --token made-up-secret -c ".PadRight(26600, 'x') : name;
    }
}
