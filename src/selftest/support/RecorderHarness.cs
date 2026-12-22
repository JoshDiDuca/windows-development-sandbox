// The flight recorder with temp folders, loopback only, and two things a test can make stop answering while the file
// <root>\stall exists: the "project" heartbeat and the writer of the data folder's copy. C# 5.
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
        Action<Action<string>> project = Beat.File(Path.Combine(root, "project"));
        setup.Beats.Add(new KeyValuePair<string, Action<Action<string>>>("folder project", step =>
        {
            project(step);
            step("rename");
            hang();
        }));
        setup.Beats.Add(new KeyValuePair<string, Action<Action<string>>>("new process", Beat.NewProcess()));
        setup.Beats.Add(new KeyValuePair<string, Action<Action<string>>>("Windows files", Beat.SystemFile()));
        new Recorder(setup).Run(false);
        return 0;
    }
}
