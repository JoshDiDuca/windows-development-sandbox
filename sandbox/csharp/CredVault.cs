// CredVault.exe: the Perplexity desktop app's sign-in in THIS sandbox's Credential Manager (the app's sidecar reads it
// there when it starts). Compiled inside the sandbox with the .NET Framework csc.exe (C# 5). Secrets travel only by
// standard input and output, never on the command line or in a file.
//   CredVault.exe write   standard input: one entry per line, "target<TAB>user<TAB>base64 blob"; CredWriteW each
//   CredVault.exe read    standard output: {"entries":[{"target":..,"user":..,"blob":"<base64>","lastWritten":ms}]}
// Only the allow-listed targets (the three fixed names and auth/account/<uuid>, all ending ".perplexity-windows") are
// written or read, at most 32 entries of at most 2560 bytes: the same list as HostTools PerplexityVault.cs and
// src/shared/accounts/kinds/perplexityapp.ts (the self-test compares them). Exit 0 ok, 2 refused, 1 failed.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

static class CredVault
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
    private const int MaxInputChars = 262144;
    private const uint CredTypeGeneric = 1;
    // Local machine, not enterprise: nothing roams (this is a disposable VM), and the keyring crate reads either.
    private const uint CredPersistLocalMachine = 2;
    private const int ErrorNotFound = 1168;
    private const long FileTimeToUnixMs = 11644473600000L;
    private const string KeyringComment = "keyring v3.6.3";

    private static class NativeMethods
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct CredentialIn
        {
            public uint Flags;
            public uint Type;
            public string TargetName;
            public string Comment;
            public long LastWritten;
            public uint CredentialBlobSize;
            public IntPtr CredentialBlob;
            public uint Persist;
            public uint AttributeCount;
            public IntPtr Attributes;
            public string TargetAlias;
            public string UserName;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct CredentialOut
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
        public static extern bool CredWriteW(ref CredentialIn credential, uint flags);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credential);

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CredEnumerateW(string filter, uint flags, out uint count, out IntPtr credentials);

        [DllImport("advapi32.dll", SetLastError = false)]
        public static extern void CredFree(IntPtr buffer);
    }

    static int Main(string[] args)
    {
        try
        {
            if (args.Length == 1 && args[0] == "write")
            {
                return Write();
            }
            if (args.Length == 1 && args[0] == "read")
            {
                return Read();
            }
            Console.Error.WriteLine("usage: CredVault.exe write|read");
            return 1;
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

    static bool Allowed(string target)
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

    static int Write()
    {
        string text;
        using (Stream input = Console.OpenStandardInput())
        using (StreamReader reader = new StreamReader(input, Encoding.ASCII))
        {
            text = reader.ReadToEnd();
        }
        if (text.Length > MaxInputChars)
        {
            throw new InvalidOperationException("input too big");
        }
        string[] lines = text.Split(new char[] { '\n' }, StringSplitOptions.RemoveEmptyEntries);
        if (lines.Length == 0 || lines.Length > MaxEntries)
        {
            throw new InvalidOperationException("wrong number of entries");
        }
        List<string[]> parsed = new List<string[]>();
        foreach (string raw in lines)
        {
            string[] parts = raw.TrimEnd('\r').Split('\t');
            if (parts.Length != 3 || !Allowed(parts[0]) || parts[1].Length > 256)
            {
                throw new InvalidOperationException("an entry is not allowed");
            }
            parsed.Add(parts);
        }
        foreach (string[] parts in parsed)
        {
            byte[] blob = Convert.FromBase64String(parts[2]);
            if (blob.Length > MaxBlobBytes)
            {
                throw new InvalidOperationException("an entry is too big");
            }
            WriteOne(parts[0], parts[1], blob);
        }
        return 0;
    }

    static void WriteOne(string target, string user, byte[] blob)
    {
        IntPtr memory = Marshal.AllocHGlobal(Math.Max(blob.Length, 1));
        try
        {
            Marshal.Copy(blob, 0, memory, blob.Length);
            NativeMethods.CredentialIn c = new NativeMethods.CredentialIn();
            c.Type = CredTypeGeneric;
            c.TargetName = target;
            c.Comment = KeyringComment;
            c.CredentialBlobSize = (uint)blob.Length;
            c.CredentialBlob = memory;
            c.Persist = CredPersistLocalMachine;
            c.UserName = user;
            if (!NativeMethods.CredWriteW(ref c, 0))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
        }
        finally
        {
            Marshal.FreeHGlobal(memory);
        }
    }

    static int Read()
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
            throw new InvalidOperationException("too many entries");
        }
        Console.Out.Write("{\"entries\":[" + string.Join(",", found.ToArray()) + "]}");
        return 0;
    }

    static void ReadOne(string target, List<string> found, List<string> seen)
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

    static void EnumerateAccounts(List<string> found, List<string> seen)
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
                Add(Marshal.ReadIntPtr(list, i * IntPtr.Size), found, seen);
            }
        }
        finally
        {
            NativeMethods.CredFree(list);
        }
    }

    static void Add(IntPtr item, List<string> found, List<string> seen)
    {
        NativeMethods.CredentialOut c = (NativeMethods.CredentialOut)Marshal.PtrToStructure(item, typeof(NativeMethods.CredentialOut));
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
        found.Add("{\"target\":\"" + target + "\",\"user\":\"" + PrintableOrEmpty(user) + "\",\"blob\":\""
            + Convert.ToBase64String(blob) + "\",\"lastWritten\":" + ms.ToString() + "}");
    }

    static string PrintableOrEmpty(string text)
    {
        foreach (char ch in text)
        {
            if (ch < ' ' || ch > '~' || ch == '"' || ch == '\\')
            {
                return "";
            }
        }
        return text;
    }
}
