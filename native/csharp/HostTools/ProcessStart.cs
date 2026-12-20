// When a process started, without PowerShell: the watcher's pid file records it to tell its own process from a reused pid.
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
    }
}
