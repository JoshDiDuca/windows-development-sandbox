// Windows' own process and thread list (NtQuerySystemInformation), which any user may read without opening a process:
// the VM's programs belong to another account. 64-bit only. C# 5.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace AgentSandbox
{
    public sealed class ThreadTimes
    {
        public long Id;
        public long CpuMs;
        public long Switches;
        /// <summary>KTHREAD_STATE: 2 = running, 5 = waiting.</summary>
        public int State;
        /// <summary>KWAIT_REASON, when waiting.</summary>
        public int Wait;
    }

    public sealed class ProcessTimes
    {
        public string Name;
        public long Pid;
        public long CpuMs;
        public List<ThreadTimes> Threads = new List<ThreadTimes>();
    }

    public static class ProcessTable
    {
        private const int SystemProcessInformation = 5;
        private const int InfoLengthMismatch = unchecked((int)0xC0000004);
        private const int MaxProcesses = 16;
        private const int MaxThreads = 1024;

        // SYSTEM_PROCESS_INFORMATION, then one SYSTEM_THREAD_INFORMATION per thread.
        private const int ProcessBytes = 256;
        private const int ThreadBytes = 80;

        [DllImport("ntdll.dll")]
        private static extern int NtQuerySystemInformation(int infoClass, IntPtr buffer, int length, out int needed);

        /// <summary>The VM's programs (vmmem*, vmwp) with their CPU time; empty when the list cannot be read.</summary>
        public static List<ProcessTimes> VmPrograms(bool threads)
        {
            int length = 1 << 19;
            for (int attempt = 0; attempt < 4 && IntPtr.Size == 8; attempt++)
            {
                IntPtr buffer = Marshal.AllocHGlobal(length);
                try
                {
                    int needed;
                    int status = NtQuerySystemInformation(SystemProcessInformation, buffer, length, out needed);
                    if (status == InfoLengthMismatch)
                    {
                        length = needed + (1 << 16);
                        continue;
                    }
                    return status == 0 ? Select(buffer, threads) : new List<ProcessTimes>();
                }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
            }
            return new List<ProcessTimes>();
        }

        private static List<ProcessTimes> Select(IntPtr first, bool threads)
        {
            List<ProcessTimes> found = new List<ProcessTimes>();
            IntPtr record = first;
            while (true)
            {
                int bytes = Marshal.ReadInt16(record, 56);
                IntPtr text = Marshal.ReadIntPtr(record, 64);
                string name = text == IntPtr.Zero ? "" : Marshal.PtrToStringUni(text, bytes / 2);
                if (found.Count < MaxProcesses && IsVmProgram(name))
                {
                    ProcessTimes process = new ProcessTimes();
                    process.Name = name;
                    process.Pid = Marshal.ReadIntPtr(record, 80).ToInt64();
                    process.CpuMs = CpuMs(record, 40, 48);
                    if (threads)
                    {
                        ReadThreads(record, process.Threads);
                    }
                    found.Add(process);
                }
                int next = Marshal.ReadInt32(record, 0);
                if (next == 0)
                {
                    return found;
                }
                record = IntPtr.Add(record, next);
            }
        }

        private static bool IsVmProgram(string name)
        {
            return name.StartsWith("vmmem", StringComparison.OrdinalIgnoreCase) || name.StartsWith("vmwp", StringComparison.OrdinalIgnoreCase);
        }

        private static void ReadThreads(IntPtr record, List<ThreadTimes> threads)
        {
            int count = Math.Min(Marshal.ReadInt32(record, 4), MaxThreads);
            for (int i = 0; i < count; i++)
            {
                IntPtr entry = IntPtr.Add(record, ProcessBytes + i * ThreadBytes);
                ThreadTimes thread = new ThreadTimes();
                thread.CpuMs = CpuMs(entry, 0, 8);
                thread.Id = Marshal.ReadIntPtr(entry, 48).ToInt64();
                thread.Switches = (uint)Marshal.ReadInt32(entry, 64);
                thread.State = Marshal.ReadInt32(entry, 68);
                thread.Wait = Marshal.ReadInt32(entry, 72);
                threads.Add(thread);
            }
        }

        private static long CpuMs(IntPtr record, int kernel, int user)
        {
            return (Marshal.ReadInt64(record, kernel) + Marshal.ReadInt64(record, user)) / TimeSpan.TicksPerMillisecond;
        }
    }
}
