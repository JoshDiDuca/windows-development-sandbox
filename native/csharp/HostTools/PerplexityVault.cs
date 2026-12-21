// HostTools perplexity-vault: READ-ONLY. Prints the Perplexity desktop app's own sign-in entries of this Windows user's
// Credential Manager as JSON on standard output: {"entries":[{"target":..,"user":..,"blob":"<base64>","lastWritten":ms}]}.
// Only the allow-listed targets are read (the three fixed names and auth/account/<uuid>, all ending ".perplexity-windows"),
// never anything else, and nothing is written or deleted. The same list is in sandbox\csharp\CredVault.cs and in
// src/shared/accounts/kinds/perplexityapp.ts (the self-test compares them). Exit 0 with {"entries":[]} when the app is
// signed out; an entry over the size limit is skipped; exit 2 when there are too many (nothing is printed then).
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

namespace AgentSandbox
{
    static class PerplexityVault
    {
        private const string Service = "perplexity-windows";
        private const string SessionKey = "auth/session";
        private const string AccountsKey = "auth/accounts";
        private const string DeviceKey = "device/identity";
        private const string AccountPrefix = "auth/account/";
        private const string UuidPattern = "^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$";
        private const int MaxBlobBytes = 2560;
        private const int MaxEntries = 32;
        private const int MaxTargetChars = 256;
        private const uint CredTypeGeneric = 1;
        private const int ErrorNotFound = 1168;
        private const long FileTimeToUnixMs = 11644473600000L;

        private static class NativeMethods
        {
            [StructLayout(LayoutKind.Sequential)]
            public struct Credential
            {
                public uint Flags;
                public uint Type;
                public IntPtr TargetName;
                public IntPtr Comment;
                public long LastWritten;
                public uint CredentialBlobSize;
                public IntPtr CredentialBlob;
                public uint Persist;
                public uint AttributeCount;
                public IntPtr Attributes;
                public IntPtr TargetAlias;
                public IntPtr UserName;
            }

            [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);

            [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
            public static extern bool CredEnumerateW(string filter, uint flags, out uint count, out IntPtr credentials);

            [DllImport("advapi32.dll", SetLastError = false)]
            public static extern void CredFree(IntPtr buffer);
        }

        /// <summary>Whether a target is one of the app's sign-in entries.</summary>
        public static bool Allowed(string target)
        {
            string suffix = "." + Service;
            if (target == null || target.Length > MaxTargetChars || !target.EndsWith(suffix, StringComparison.Ordinal))
            {
                return false;
            }
            string key = target.Substring(0, target.Length - suffix.Length);
            if (key == SessionKey || key == AccountsKey || key == DeviceKey)
            {
                return true;
            }
            return key.StartsWith(AccountPrefix, StringComparison.Ordinal)
                && Regex.IsMatch(key.Substring(AccountPrefix.Length), UuidPattern);
        }

        public static int Run()
        {
            try
            {
                List<string> found = new List<string>();
                List<string> seen = new List<string>();
                foreach (string key in new string[] { SessionKey, AccountsKey, DeviceKey })
                {
                    ReadOne(key + "." + Service, found, seen);
                }
                EnumerateAccounts(found, seen);
                if (found.Count > MaxEntries)
                {
                    Console.Error.WriteLine("too many entries");
                    return 2;
                }
                Console.Out.Write("{\"entries\":[" + string.Join(",", found.ToArray()) + "]}");
                return 0;
            }
            catch (InvalidOperationException e)
            {
                Console.Error.WriteLine(e.Message);
                return 2;
            }
            catch (Exception e)
            {
                Console.Error.WriteLine(e.Message);
                return 1;
            }
        }

        private static void ReadOne(string target, List<string> found, List<string> seen)
        {
            IntPtr buffer;
            if (!NativeMethods.CredReadW(target, CredTypeGeneric, 0, out buffer))
            {
                int error = Marshal.GetLastWin32Error();
                if (error == ErrorNotFound)
                {
                    return;
                }
                throw new Win32Exception(error);
            }
            try
            {
                Add(buffer, found, seen);
            }
            finally
            {
                NativeMethods.CredFree(buffer);
            }
        }

        private static void EnumerateAccounts(List<string> found, List<string> seen)
        {
            uint count;
            IntPtr list;
            if (!NativeMethods.CredEnumerateW(AccountPrefix + "*", 0, out count, out list))
            {
                int error = Marshal.GetLastWin32Error();
                if (error == ErrorNotFound)
                {
                    return;
                }
                throw new Win32Exception(error);
            }
            try
            {
                for (int i = 0; i < count; i++)
                {
                    IntPtr item = Marshal.ReadIntPtr(list, i * IntPtr.Size);
                    Add(item, found, seen);
                }
            }
            finally
            {
                NativeMethods.CredFree(list);
            }
        }

        private static void Add(IntPtr item, List<string> found, List<string> seen)
        {
            NativeMethods.Credential c = (NativeMethods.Credential)Marshal.PtrToStructure(item, typeof(NativeMethods.Credential));
            string target = Marshal.PtrToStringUni(c.TargetName);
            if (c.Type != CredTypeGeneric || !Allowed(target) || seen.Contains(target))
            {
                return;
            }
            if (c.CredentialBlobSize > MaxBlobBytes)
            {
                return; // One oversized entry is skipped, not the whole read.
            }
            seen.Add(target);
            byte[] blob = new byte[c.CredentialBlobSize];
            if (blob.Length > 0)
            {
                Marshal.Copy(c.CredentialBlob, blob, 0, blob.Length);
            }
            string user = c.UserName == IntPtr.Zero ? "" : Marshal.PtrToStringUni(c.UserName);
            long ms = c.LastWritten / 10000L - FileTimeToUnixMs;
            if (ms < 0)
            {
                ms = 0;
            }
            found.Add("{\"target\":" + Quote(target) + ",\"user\":" + Quote(PrintableOrEmpty(user))
                + ",\"blob\":\"" + Convert.ToBase64String(blob) + "\",\"lastWritten\":" + ms.ToString() + "}");
        }

        private static string PrintableOrEmpty(string text)
        {
            foreach (char ch in text)
            {
                if (ch < ' ' || ch > '~')
                {
                    return "";
                }
            }
            return text;
        }

        private static string Quote(string text)
        {
            StringBuilder b = new StringBuilder("\"");
            foreach (char ch in text)
            {
                if (ch == '"' || ch == '\\')
                {
                    b.Append('\\');
                }
                b.Append(ch);
            }
            return b.Append('"').ToString();
        }
    }
}
