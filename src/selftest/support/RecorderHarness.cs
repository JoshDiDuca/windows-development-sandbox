// The flight recorder with temp folders, loopback only, and two things a test can make stop answering while the file
// <root>\stall exists: the "project" heartbeat and the writer of the data folder's copy. Command lines are made
// up: "long-command.exe wait" (a copy of this program) has 26,600 characters, reading "hang-command.exe" hangs. C# 5.
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

static class RecorderHarness
{
    static int Main(string[] args)
    {
        // "form <in> <out>": what the records keep of each command line in <in>.
        if (args.Length == 3 && args[0] == "form")
        {
            File.WriteAllLines(args[2], Array.ConvertAll(File.ReadAllLines(args[1]), CommandForm.Of));
            return 0;
        }
        if (args.Length == 2 && args[0] == "reader")
        {
            File.WriteAllLines(args[1], HangingReads());
            return 0;
        }
        if (args.Length == 2 && args[0] == "forks")
        {
            File.WriteAllLines(args[1], Forks());
            return 0;
        }

        if (args.Length == 2 && args[0] == "answer")
        {
            File.WriteAllText(args[1], WorstAnswer());
            return 0;
        }
        if (args.Length == 2 && args[0] == "bad-answer")
        {
            File.WriteAllLines(args[1], AfterBadAnswer());
            return 0;
        }
        if (args.Length == 2 && args[0] == "mirror")
        {
            FullQueue(args[1]);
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
        setup.BootOverFile = Path.Combine(root, "boot-over");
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

    private static ProgramEntry Named(string name)
    {
        ProgramEntry entry = new ProgramEntry();
        entry.Name = name;
        return entry;
    }

    /// <summary>
    /// Reads of six kinds of program hang, three of them of one kind: what is read while they hang, and once they return.
    /// </summary>
    private static string[] HangingReads()
    {
        ManualResetEvent release = new ManualResetEvent(false);
        object gate = new object();
        CommandReader reader = new CommandReader(gate, e =>
        {
            if (e.Name != "long")
            {
                release.WaitOne();
            }
            return new string('x', 26600);
        }, 30);
        List<ProgramEntry> all = new List<ProgramEntry>();
        foreach (string name in new[] { "a", "b", "c", "d", "e", "same", "same", "same", "long" })
        {
            all.Add(Named(name));
            reader.Add(all[all.Count - 1]);
        }
        Func<string> read = () =>
        {
            lock (gate)
            {
                return string.Join(" ", all.FindAll(e => e.Characters == 26600).ConvertAll(e => e.Name).ToArray());
            }
        };
        Action<string> until = wanted =>
        {
            for (int i = 0; i < 1000 && read() != wanted; i++)
            {
                reader.Look();
                Thread.Sleep(10);
            }
        };
        until("long");
        string during = read();
        release.Set();
        until("a b c d e same same same long");
        return new[] { during, read() };
    }

    /// <summary>A bash with a long line, its fork, the fork of that, and another program with a line of that length.</summary>
    private static string[] Forks()
    {
        ProgramEntry bash = Named("bash.exe");
        ProgramEntry fork = Named("bash.exe");
        ProgramEntry second = Named("bash.exe");
        ProgramEntry other = Named("node.exe");
        fork.Starter = other.Starter = bash;
        second.Starter = fork;
        bash.Read(26600, "-c ...");
        foreach (ProgramEntry entry in new[] { fork, second, other })
        {
            entry.Read(8190, "-c ...");
        }
        return new[] { bash.Command(), fork.Command(), second.Command(), other.Command() };
    }

    /// <summary>Every list as long as it can be, of characters that take six bytes each in JSON.</summary>
    private static string WorstAnswer()
    {
        string wide = new string('\u0001', 260);
        Dictionary<string, object> head = new Dictionary<string, object> { { "v", 1 } };
        List<KeyValuePair<long, object>> lines = new List<KeyValuePair<long, object>>();
        List<string> snapshot = new List<string>();
        for (int i = 300; i > 0; i--)
        {
            lines.Add(new KeyValuePair<long, object>(i, new Dictionary<string, object> { { "n", i }, { "text", wide } }));
        }
        for (int i = 0; i < 700; i++)
        {
            snapshot.Add(i + wide);
        }
        return AnswerText.Json(head, lines, lines, 1, snapshot);
    }

    /// <summary>The first answers fail; what the asker gets then, and what it gets after.</summary>
    private static string[] AfterBadAnswer()
    {
        bool bad = true;
        Outside outside = new Outside(IPAddress.Loopback, false, "1-abc", type =>
        {
            if (bad)
            {
                throw new InvalidOperationException("too long");
            }
            return "fine";
        }, line => { });
        string published = null;
        for (int i = 0; i < 1000 && published == null; i++)
        {
            Thread.Sleep(10);
            published = outside.Published();
        }
        Dictionary<string, object> file = (Dictionary<string, object>)new JavaScriptSerializer().DeserializeObject(published);
        string first = Ask((int)file["port"], (string)file["token"]);
        bad = false;
        return new[] { first, Ask((int)file["port"], (string)file["token"]) };
    }

    private static string Ask(int port, string token)
    {
        using (TcpClient client = new TcpClient())
        {
            client.Connect(IPAddress.Loopback, port);
            byte[] ask = Encoding.ASCII.GetBytes("1 status " + token + "\n");
            client.GetStream().Write(ask, 0, ask.Length);
            using (StreamReader reader = new StreamReader(client.GetStream()))
            {
                return reader.ReadToEnd();
            }
        }
    }

    /// <summary>10,000 lines while the folder hangs with the first one, then it answers again.</summary>
    private static void FullQueue(string folder)
    {
        ManualResetEvent writing = new ManualResetEvent(false);
        ManualResetEvent release = new ManualResetEvent(false);
        Mirror mirror = new Mirror(folder, "header", () =>
        {
            writing.Set();
            release.WaitOne();
        });
        mirror.Append("memory-1.log", "line 0");
        writing.WaitOne(5000);
        for (int i = 1; i <= 10000; i++)
        {
            mirror.Append("memory-1.log", "line " + i);
        }
        release.Set();
        mirror.Flush(10000);
    }

    private static string Folder(IntPtr process)
    {
        string path = ProcessLook.ImagePath(process);
        return path == null ? null : path.Substring(0, path.LastIndexOf('\\') + 1);
    }

    // The recorder sees every program in Windows, another test run's copies of these names included: only the
    // copies beside this harness are its own.
    private static string MadeUpCommand(int id)
    {
        IntPtr process = ProcessLook.Open(id);
        string name = ProcessLook.Name(process);
        bool own = Folder(process) == Folder(System.Diagnostics.Process.GetCurrentProcess().Handle);
        ProcessLook.CloseHandle(process);
        if (!own)
        {
            return name;
        }
        if (name == "hang-command.exe")
        {
            Thread.Sleep(Timeout.Infinite);
        }
        return name == "long-command.exe" ? "bash.exe --token made-up-secret -c ".PadRight(26600, 'x') : name;
    }
}
