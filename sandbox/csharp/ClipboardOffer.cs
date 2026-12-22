// The sandbox's clipboard as a promise: text formats without data (delayed rendering), so a program that pastes makes Windows ask this helper at that moment (WM_RENDERFORMAT), and the helper asks the PC what the newest copy is. Old text can therefore not be pasted: it is not on the clipboard. user32/kernel32 only. C# 5.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

/// <summary>A copy made in the sandbox: its text and the bytes of every format it had.</summary>
public sealed class SbxOwnCopy
{
    public string Text;
    public readonly Dictionary<uint, byte[]> Formats = new Dictionary<uint, byte[]>();
}

public static class SbxClipboardOffer
{
    private const uint CfText = 1;
    private const uint CfOemText = 7;
    private const uint CfUnicodeText = 13;
    private const uint CfLocale = 16;
    private const uint FirstRegistered = 0xC000;
    private const int NameChars = 256;
    private const int MaxFormatBytes = 8388608;

    /// <summary>Clipboard managers that respect these do not read the promise, so they do not ask the PC for its text.</summary>
    private static readonly string[] NotForManagers = new string[]
    {
        "ExcludeClipboardContentFromMonitorProcessing", "CanIncludeInClipboardHistory", "CanUploadToCloudClipboard"
    };

    private static class NativeMethods
    {
        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool OpenClipboard(IntPtr owner);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool CloseClipboard();

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool EmptyClipboard();

        [DllImport("user32.dll")]
        public static extern IntPtr GetClipboardOwner();

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint EnumClipboardFormats(uint format);

        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern int GetClipboardFormatNameW(uint format, StringBuilder name, int length);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetClipboardData(uint format, IntPtr memory);
    }

    /// <summary>True when what is on the clipboard now is this window's promise.</summary>
    public static bool IsOurs(IntPtr window)
    {
        return NativeMethods.GetClipboardOwner() == window;
    }

    /// <summary>
    /// Replaces the clipboard with the promise; own = the sandbox copy it stands for (null: the PC's text). False when
    /// another program has the clipboard open (try again). onlyOver: only when the clipboard is still this window's.
    /// </summary>
    public static bool TryPromise(IntPtr window, SbxOwnCopy own, bool marked, bool onlyOver)
    {
        if (!NativeMethods.OpenClipboard(window))
        {
            return false;
        }
        try
        {
            if (!onlyOver || IsOurs(window))
            {
                Promise(own, marked);
            }
            return true;
        }
        finally
        {
            NativeMethods.CloseClipboard();
        }
    }

    private static void Promise(SbxOwnCopy own, bool marked)
    {
        NativeMethods.EmptyClipboard();
        if (marked)
        {
            SbxClipboardText.Put(SbxClipboardText.MarkerFormat(), new byte[1], 1);
        }
        foreach (string name in NotForManagers)
        {
            SbxClipboardText.Put(SbxClipboardText.Register(name), new byte[4], 4);
        }
        if (own != null)
        {
            foreach (uint format in own.Formats.Keys)
            {
                NativeMethods.SetClipboardData(format, IntPtr.Zero);
            }
        }
        NativeMethods.SetClipboardData(CfUnicodeText, IntPtr.Zero);
    }

    /// <summary>
    /// A copy just made in the sandbox: when it is only text (plain, HTML, RTF, a browser's or editor's notes about it)
    /// it is remembered and replaced by the promise in one step, and returned. Anything else (an image, files, a
    /// spreadsheet's own formats) stays as it is: null. locked: the clipboard could not be opened.
    /// </summary>
    public static SbxOwnCopy TakeOver(IntPtr window, int maxBytes, out bool locked)
    {
        locked = !NativeMethods.OpenClipboard(window);
        if (locked)
        {
            return null;
        }
        try
        {
            SbxOwnCopy own = new SbxOwnCopy();
            for (uint format = NativeMethods.EnumClipboardFormats(0); format != 0; format = NativeMethods.EnumClipboardFormats(format))
            {
                if (format == CfText || format == CfOemText || format == CfLocale || format == CfUnicodeText)
                {
                    continue;
                }
                if (!IsAboutText(format))
                {
                    return null;
                }
                byte[] bytes = SbxClipboardText.BytesOf(format, MaxFormatBytes);
                if (bytes == null)
                {
                    return null;
                }
                own.Formats[format] = bytes;
            }
            bool tooBig;
            own.Text = SbxClipboardText.ReadOpen(maxBytes, out tooBig);
            if (own.Text == null)
            {
                return null;
            }
            Promise(own, false);
            return own;
        }
        finally
        {
            NativeMethods.CloseClipboard();
        }
    }

    private static bool IsAboutText(uint format)
    {
        if (format < FirstRegistered)
        {
            return false;
        }
        StringBuilder name = new StringBuilder(NameChars);
        if (NativeMethods.GetClipboardFormatNameW(format, name, NameChars) == 0)
        {
            return false;
        }
        string text = name.ToString();
        return text == "HTML Format" || text == "Rich Text Format" || text.StartsWith("Chromium ", StringComparison.Ordinal);
    }

    /// <summary>Hands a program the format it is waiting for (only inside WM_RENDERFORMAT: the clipboard is open there).</summary>
    public static bool Render(uint format, string text, SbxOwnCopy own)
    {
        byte[] bytes;
        if (format == CfUnicodeText)
        {
            bytes = Encoding.Unicode.GetBytes(text + "\0");
        }
        else if (own == null || !own.Formats.TryGetValue(format, out bytes))
        {
            return false;
        }
        SbxClipboardText.Put(format, bytes, bytes.Length);
        return true;
    }
}
