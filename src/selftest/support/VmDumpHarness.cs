// What a test needs of HostTools' VmDump.cs without a VM (freeze-report.test.ts). C# 5.
//   choose <workers.json> <systems.json>   VmChoice.Choose over recorded data: [{ "pid": .., "sid": ".." }]
//   target                                 a program with a named thread and a secret on its stack, until stdin closes
//   dump <pid> <file>                      VmDump.One
//   release <pid>                          suspends the program's threads as a dump does, then VmDump.Release
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using AgentSandbox;

static class VmDumpHarness
{
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentThread();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int SetThreadDescription(IntPtr thread, string name);

    [DllImport("ntdll.dll")]
    private static extern int NtSuspendProcess(IntPtr process);

    static int Main(string[] args)
    {
        JavaScriptSerializer json = new JavaScriptSerializer();
        switch (args[0])
        {
            case "choose":
                List<VmWorker> workers = new List<VmWorker>();
                foreach (Dictionary<string, object> item in json.Deserialize<List<Dictionary<string, object>>>(File.ReadAllText(args[1])))
                {
                    VmWorker worker = new VmWorker();
                    worker.Pid = (int)item["pid"];
                    worker.Vm = VmChoice.VmOf((string)item["sid"]);
                    workers.Add(worker);
                }
                string how;
                List<VmWorker> taken = VmChoice.Choose(workers, File.ReadAllText(args[2]), out how);
                Console.Out.Write(json.Serialize(new { pids = taken.Select(w => w.Pid), how = how }));
                return 0;
            case "target":
                Thread waiting = new Thread(Wait);
                waiting.IsBackground = true;
                waiting.Start();
                while (Console.In.ReadLine() != null)
                {
                }
                return 0;
            case "dump":
                Console.Out.Write(json.Serialize(VmDump.One(int.Parse(args[1]), args[2])));
                return 0;
            case "release":
                int pid = int.Parse(args[1]);
                Dictionary<int, int> before = VmDump.Suspensions(pid);
                using (Process process = Process.GetProcessById(pid))
                {
                    NtSuspendProcess(process.Handle);
                }
                int held = VmDump.Suspensions(pid).Values.Sum();
                VmDump.Release(pid, before);
                Console.Out.Write(json.Serialize(new { before = before.Values.Sum(), held = held, after = VmDump.Suspensions(pid).Values.Sum() }));
                return 0;
            default:
                return 2;
        }
    }

    private static unsafe void Wait()
    {
        SetThreadDescription(GetCurrentThread(), "freeze-test-thread");
        char* secret = stackalloc char[64];
        // Put together here, so the text itself is only on this stack.
        for (int i = 0; i < 63; i++)
        {
            secret[i] = (char)('A' + i % 7);
        }
        Console.Out.WriteLine("ready");
        Console.Out.Flush();
        Thread.Sleep(Timeout.Infinite);
        GC.KeepAlive((int)secret[0]);
    }
}
