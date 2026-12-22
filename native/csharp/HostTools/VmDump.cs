// HostTools vm-dump (elevated): for `sandbox freeze-report`, two small dumps of the program that runs the sandbox's VM
// (vmwp.exe), so a debugger can show what each of its threads waits for. Read-only towards the VM: its threads stand
// still only while one dump is written, and go on whatever happens to it. C# 5.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

namespace AgentSandbox
{
    /// <summary>One running vmwp.exe and the id of the VM it runs (null when Windows did not say).</summary>
    public sealed class VmWorker
    {
        public int Pid;
        public string Vm;
    }

    /// <summary>Which vmwp.exe runs the sandbox (pure): other VMs (WSL, Docker, Hyper-V) have one of their own.</summary>
    public static class VmChoice
    {
        private const int MaxTaken = 4;

        /// <summary>vmwp.exe runs as NT VIRTUAL MACHINE\id: S-1-5-83-1 and the VM's GUID as four numbers. Else null.</summary>
        public static string VmOf(string sid)
        {
            string[] parts = (sid ?? "").Split('-');
            if (parts.Length != 9 || !sid.StartsWith("S-1-5-83-1-", StringComparison.Ordinal))
            {
                return null;
            }
            byte[] id = new byte[16];
            for (int i = 0; i < 4; i++)
            {
                uint number;
                if (!uint.TryParse(parts[5 + i], NumberStyles.None, CultureInfo.InvariantCulture, out number))
                {
                    return null;
                }
                BitConverter.GetBytes(number).CopyTo(id, i * 4);
            }
            return new Guid(id).ToString();
        }

        /// <summary>The workers to look at, and in `how` why these. `systems`: HcsEnumerateComputeSystems' JSON, or "".</summary>
        public static List<VmWorker> Choose(IList<VmWorker> workers, string systems, out string how)
        {
            Dictionary<string, string> owners = Owners(systems);
            List<VmWorker> sandbox = new List<VmWorker>();
            List<VmWorker> rest = new List<VmWorker>();
            foreach (VmWorker worker in workers)
            {
                string owner;
                if (worker.Vm == null || !owners.TryGetValue(worker.Vm, out owner))
                {
                    owner = "";
                }
                // "Madrid" is Windows Sandbox's own name for itself.
                if (owner == "Madrid" || owner.IndexOf("sandbox", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    sandbox.Add(worker);
                }
                else if (!owner.Equals("WSL", StringComparison.OrdinalIgnoreCase))
                {
                    rest.Add(worker);
                }
            }
            List<VmWorker> taken = sandbox.Count > 0 ? sandbox : rest;
            how = sandbox.Count == 1 ? "Windows names it as the sandbox's"
                : taken.Count == 1 ? "the only one that can be the sandbox's"
                : taken.Count == 0 ? "no program of a sandbox's VM was found"
                : "the sandbox's could not be told from the other VMs', so each was taken";
            if (taken.Count > MaxTaken)
            {
                how += " (the first " + MaxTaken + " of " + taken.Count + ")";
                taken = taken.GetRange(0, MaxTaken);
            }
            return taken;
        }

        /// <summary>VM id to owner. vmwp.exe knows a VM by its RuntimeId, which can differ from its Id.</summary>
        private static Dictionary<string, string> Owners(string systems)
        {
            Dictionary<string, string> owners = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            object[] list = null;
            try
            {
                list = new JavaScriptSerializer().DeserializeObject(systems ?? "") as object[];
            }
            catch (ArgumentException)
            {
                // Not JSON: nobody's owner is known.
            }
            catch (InvalidOperationException)
            {
                // Same.
            }
            foreach (object item in list ?? new object[0])
            {
                Dictionary<string, object> system = item as Dictionary<string, object>;
                object owner;
                if (system == null || !system.TryGetValue("Owner", out owner) || !(owner is string))
                {
                    continue;
                }
                foreach (string key in new[] { "Id", "RuntimeId" })
                {
                    object id;
                    if (system.TryGetValue(key, out id) && id is string)
                    {
                        owners[(string)id] = (string)owner;
                    }
                }
            }
            return owners;
        }
    }

    public static class VmDump
    {
        /// <summary>
        /// MINIDUMP_TYPE: MiniDumpNormal (thread stacks, thread names, modules) WithHandleData, WithUnloadedModules,
        /// WithThreadInfo and WithoutAuxiliaryState (nothing a runtime in the program would add). None of the flags that
        /// add memory of the program; what the stacks hold besides addresses goes in DumpFilter.
        /// </summary>
        private const uint DumpType = 0x4 | 0x20 | 0x1000 | 0x4000;
        private const int MaxDumpBytes = 64 * 1024 * 1024;
        private const int DumpMs = 6000;
        /// <summary>A dump that did not even notice it was cancelled: its target is let go this much later.</summary>
        private const int StuckMs = 3000;
        private const int ListMs = 4000;
        private const int CancelCallback = 6;
        private const int IoStartCallback = 11;
        private const int IoWriteAllCallback = 12;
        private const int IoFinishCallback = 13;
        private const int False = 1;
        private const int Fail = unchecked((int)0x80004005);
        /// <summary>A dump still hangs in DbgHelp, which takes one call at a time: no more dumps.</summary>
        private static bool stuck;

        private static class NativeMethods
        {
            [UnmanagedFunctionPointer(CallingConvention.Winapi)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public delegate bool Callback(IntPtr param, IntPtr input, IntPtr output);

            [StructLayout(LayoutKind.Sequential, Pack = 4)]
            public struct CallbackInformation
            {
                public Callback Routine;
                public IntPtr Param;
            }

            [DllImport("dbghelp.dll", SetLastError = true)]
            [DefaultDllImportSearchPaths(DllImportSearchPath.System32)]
            [return: MarshalAs(UnmanagedType.Bool)]
            public static extern bool MiniDumpWriteDump(SafeProcessHandle process, int pid, IntPtr file, uint type, IntPtr exception, IntPtr streams, ref CallbackInformation callback);

            [DllImport("kernel32.dll", SetLastError = true)]
            public static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);

            [DllImport("kernel32.dll", SetLastError = true)]
            public static extern IntPtr OpenThread(uint access, bool inherit, int tid);

            [DllImport("ntdll.dll")]
            public static extern int NtQueryInformationThread(IntPtr thread, int what, out int value, int length, IntPtr needed);

            [DllImport("kernel32.dll")]
            public static extern uint ResumeThread(IntPtr thread);

            [DllImport("kernel32.dll")]
            public static extern bool CloseHandle(IntPtr handle);

            [DllImport("advapi32.dll", SetLastError = true)]
            public static extern bool OpenProcessToken(SafeProcessHandle process, uint access, out IntPtr token);

            [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            public static extern bool LookupPrivilegeValue(string system, string name, out long luid);

            [StructLayout(LayoutKind.Sequential, Pack = 4)]
            public struct Privilege
            {
                public int Count;
                public long Luid;
                public uint Attributes;
            }

            [DllImport("advapi32.dll", SetLastError = true)]
            public static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref Privilege state, int length, IntPtr previous, IntPtr needed);

            [DllImport("kernel32.dll")]
            public static extern IntPtr GetCurrentProcess();
        }

        private const uint QueryInformation = 0x400;
        private const uint QueryLimited = 0x1000;
        private const uint ReadMemory = 0x10;
        private const uint DuplicateHandle = 0x40;
        private const uint SuspendResume = 0x2;
        private const uint QueryThread = 0x40;
        private const int ThreadSuspendCount = 35;

        /// <summary>
        /// Two dumps, `seconds` apart, of the sandbox's vmwp.exe into `folder`, and vm-dump.json about them. Does
        /// nothing after `untilUtc`: the permission came after the report was finished without it.
        /// </summary>
        public static int Run(string folder, DateTime untilUtc, int seconds)
        {
            if (DateTime.UtcNow > untilUtc)
            {
                return 4;
            }
            string how;
            List<object> dumps = new List<object>();
            AllowDebug();
            List<VmWorker> taken = VmChoice.Choose(Workers(), Systems(), out how);
            Stopwatch clock = Stopwatch.StartNew();
            for (int round = 1; round <= 2 && taken.Count > 0 && !stuck; round++)
            {
                if (round == 2)
                {
                    Thread.Sleep((int)Math.Max(0, seconds * 1000L - clock.ElapsedMilliseconds));
                }
                foreach (VmWorker worker in taken.TakeWhile(w => !stuck))
                {
                    dumps.Add(One(worker.Pid, Path.Combine(folder, "vmwp-" + worker.Pid + "-" + round + ".dmp")));
                }
            }
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["how"] = how;
            result["dumps"] = dumps;
            string file = Path.Combine(folder, "vm-dump.json");
            using (StreamWriter writer = new StreamWriter(new FileStream(file, FileMode.CreateNew, FileAccess.Write)))
            {
                writer.Write(new JavaScriptSerializer().Serialize(result));
            }
            return 0;
        }

        /// <summary>One dump and what came of it.</summary>
        public static Dictionary<string, object> One(int pid, string path)
        {
            Dictionary<string, object> said = new Dictionary<string, object>();
            said["pid"] = pid;
            said["file"] = Path.GetFileName(path);
            said["at"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            Stopwatch clock = Stopwatch.StartNew();
            string problem;
            try
            {
                byte[] dump = Take(pid, out problem);
                said["ms"] = clock.ElapsedMilliseconds;
                if (problem == null)
                {
                    using (FileStream file = new FileStream(path, FileMode.CreateNew, FileAccess.Write))
                    {
                        file.Write(dump, 0, dump.Length);
                    }
                    said["bytes"] = dump.Length;
                }
            }
            catch (Exception e)
            {
                problem = e.Message;
            }
            if (problem != null)
            {
                said["problem"] = problem;
            }
            return said;
        }

        /// <summary>The filtered dump, or null and why not. The target's threads run again when this returns.</summary>
        private static byte[] Take(int pid, out string problem)
        {
            Dictionary<int, int> before = Suspensions(pid);
            byte[] dump = null;
            string said = "it did not finish";
            // A thread of its own: a call that hangs is given up, and its target let go.
            Thread writer = new Thread(() => said = Call(pid, out dump));
            writer.IsBackground = true;
            writer.Start();
            if (!writer.Join(DumpMs + StuckMs))
            {
                stuck = true;
                Release(pid, before);
                problem = "Windows did not finish it in time; the VM's threads were let go";
                return null;
            }
            problem = said;
            return dump;
        }

        /// <summary>
        /// Collects the dump in this program's memory: the target's threads stand still meanwhile and must not wait for
        /// a disk, and nothing unfiltered ever reaches one.
        /// </summary>
        private static string Call(int pid, out byte[] dump)
        {
            dump = null;
            try
            {
                using (SafeProcessHandle process = NativeMethods.OpenProcess(QueryInformation | ReadMemory | DuplicateHandle, false, pid))
                {
                    if (process.IsInvalid)
                    {
                        return "the program could not be opened: " + new Win32Exception().Message;
                    }
                    MemoryStream collected = new MemoryStream();
                    Stopwatch clock = Stopwatch.StartNew();
                    NativeMethods.CallbackInformation callback = new NativeMethods.CallbackInformation();
                    callback.Routine = (param, input, output) => Answer(input, output, collected, clock);
                    bool written = NativeMethods.MiniDumpWriteDump(process, pid, IntPtr.Zero, DumpType, IntPtr.Zero, IntPtr.Zero, ref callback);
                    int error = Marshal.GetLastWin32Error();
                    GC.KeepAlive(callback.Routine);
                    if (!written)
                    {
                        return "Windows could not make it (0x" + error.ToString("x8", CultureInfo.InvariantCulture) + ")";
                    }
                    DumpFilter.Apply(collected.GetBuffer(), (int)collected.Length);
                    dump = collected.ToArray();
                    return null;
                }
            }
            catch (Exception e)
            {
                return e.Message;
            }
        }

        /// <summary>
        /// DbgHelp's questions while it works. MINIDUMP_CALLBACK_INPUT is packed to 4: process id, process handle, the
        /// type at 12, and that type's part at 16 (for a write: file handle, offset, buffer, size).
        /// </summary>
        private static bool Answer(IntPtr input, IntPtr output, MemoryStream collected, Stopwatch clock)
        {
            switch (Marshal.ReadInt32(input, 12))
            {
                case CancelCallback:
                    // Asked again and again: past the time DbgHelp stops and lets the threads go.
                    Marshal.WriteInt32(output, 0, 1);
                    Marshal.WriteInt32(output, 4, clock.ElapsedMilliseconds > DumpMs ? 1 : 0);
                    break;
                case IoStartCallback:
                    // S_FALSE: the writes come here instead of going to a file.
                    Marshal.WriteInt32(output, 0, False);
                    break;
                case IoWriteAllCallback:
                    long offset = Marshal.ReadInt64(input, 24);
                    int size = Marshal.ReadInt32(input, 40);
                    if (offset < 0 || size < 0 || offset + size > MaxDumpBytes)
                    {
                        Marshal.WriteInt32(output, 0, Fail);
                        break;
                    }
                    byte[] part = new byte[size];
                    Marshal.Copy(Marshal.ReadIntPtr(input, 32), part, 0, size);
                    collected.Position = offset;
                    collected.Write(part, 0, size);
                    Marshal.WriteInt32(output, 0, 0);
                    break;
                case IoFinishCallback:
                    Marshal.WriteInt32(output, 0, 0);
                    break;
            }
            return true;
        }

        /// <summary>
        /// How often each thread is suspended now. The count, not the wait reason: a thread that is suspended inside a
        /// blocking read shows the read as its reason, and would stand still for good once the read ends.
        /// </summary>
        public static Dictionary<int, int> Suspensions(int pid)
        {
            Dictionary<int, int> counts = new Dictionary<int, int>();
            using (Process process = Process.GetProcessById(pid))
            {
                foreach (ProcessThread thread in process.Threads)
                {
                    IntPtr handle = NativeMethods.OpenThread(QueryThread, false, thread.Id);
                    if (handle == IntPtr.Zero)
                    {
                        continue;
                    }
                    int count;
                    if (NativeMethods.NtQueryInformationThread(handle, ThreadSuspendCount, out count, 4, IntPtr.Zero) == 0)
                    {
                        counts[thread.Id] = count;
                    }
                    NativeMethods.CloseHandle(handle);
                }
            }
            return counts;
        }

        /// <summary>Gives every thread back the suspend count it had `before` (none for a newer thread).</summary>
        public static void Release(int pid, Dictionary<int, int> before)
        {
            foreach (KeyValuePair<int, int> now in Suspensions(pid))
            {
                int had;
                before.TryGetValue(now.Key, out had);
                if (now.Value <= had)
                {
                    continue;
                }
                IntPtr thread = NativeMethods.OpenThread(SuspendResume, false, now.Key);
                if (thread == IntPtr.Zero)
                {
                    continue;
                }
                for (int extra = now.Value - had; extra > 0; extra--)
                {
                    NativeMethods.ResumeThread(thread);
                }
                NativeMethods.CloseHandle(thread);
            }
        }

        private static List<VmWorker> Workers()
        {
            List<VmWorker> workers = new List<VmWorker>();
            foreach (Process process in Process.GetProcessesByName("vmwp"))
            {
                using (process)
                {
                    VmWorker worker = new VmWorker();
                    worker.Pid = process.Id;
                    worker.Vm = VmChoice.VmOf(UserSid(process.Id));
                    workers.Add(worker);
                }
            }
            return workers;
        }

        /// <summary>The account a program runs as, or null.</summary>
        public static string UserSid(int pid)
        {
            using (SafeProcessHandle process = NativeMethods.OpenProcess(QueryLimited, false, pid))
            {
                IntPtr token;
                if (process.IsInvalid || !NativeMethods.OpenProcessToken(process, 0x8, out token))
                {
                    return null;
                }
                try
                {
                    using (WindowsIdentity identity = new WindowsIdentity(token))
                    {
                        return identity.User == null ? null : identity.User.Value;
                    }
                }
                catch (Exception)
                {
                    // Not readable: the choice then goes without it.
                    return null;
                }
                finally
                {
                    NativeMethods.CloseHandle(token);
                }
            }
        }

        /// <summary>The VMs and their owners, or "" when the service that knows them does not answer.</summary>
        private static string Systems()
        {
            string json = "";
            Thread asker = new Thread(() =>
            {
                try
                {
                    HcsHost.HcsReply reply = HcsHost.Hcs.Enumerate(null);
                    json = reply.Ok ? reply.Json : "";
                }
                catch (Exception)
                {
                    // No such service on this PC.
                }
            });
            asker.IsBackground = true;
            asker.Start();
            return asker.Join(ListMs) ? json : "";
        }

        /// <summary>vmwp.exe belongs to another account: an administrator needs SeDebugPrivilege to look at it.</summary>
        private static void AllowDebug()
        {
            IntPtr token;
            using (SafeProcessHandle self = new SafeProcessHandle(NativeMethods.GetCurrentProcess(), false))
            {
                if (!NativeMethods.OpenProcessToken(self, 0x28, out token))
                {
                    return;
                }
            }
            NativeMethods.Privilege debug = new NativeMethods.Privilege();
            debug.Count = 1;
            debug.Attributes = 2;
            if (NativeMethods.LookupPrivilegeValue(null, "SeDebugPrivilege", out debug.Luid))
            {
                NativeMethods.AdjustTokenPrivileges(token, false, ref debug, 0, IntPtr.Zero, IntPtr.Zero);
            }
            NativeMethods.CloseHandle(token);
        }
    }
}
