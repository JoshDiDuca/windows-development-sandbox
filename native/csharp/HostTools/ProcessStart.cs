// When a process started, without PowerShell: the background helpers record it to tell their own process from a reused
// pid. Ending one compares it on the same handle, so another program that got the pid can never be hit.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;

namespace AgentSandbox
{
    static class ProcessStart
    {
        /// <summary>The process's start as UTC ticks (invariant digits), or an empty string when it is gone or unreadable.</summary>
        public static string Ticks(int pid)
        {
            try
            {
                using (Process process = Process.GetProcessById(pid))
                {
                    return process.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture);
                }
            }
            catch (ArgumentException)
            {
                return "";
            }
            catch (InvalidOperationException)
            {
                return "";
            }
            catch (Win32Exception)
            {
                return "";
            }
        }

        /// <summary>Ends the process only when it started at exactly `ticks`. 0: it has ended; 3: not that process, or not allowed.</summary>
        public static int End(int pid, string ticks)
        {
            try
            {
                using (Process process = Process.GetProcessById(pid))
                {
                    // Opens the handle that StartTime and Kill then use: while it is open the pid cannot be reused.
                    if (process.Handle == IntPtr.Zero)
                    {
                        return 3;
                    }
                    string started = process.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture);
                    if (!string.Equals(started, ticks, StringComparison.Ordinal))
                    {
                        return 3;
                    }
                    process.Kill();
                    return process.WaitForExit(10000) ? 0 : 3;
                }
            }
            catch (ArgumentException)
            {
                return 3;
            }
            catch (InvalidOperationException)
            {
                return 3;
            }
            catch (Win32Exception)
            {
                return 3;
            }
        }
    }
}
