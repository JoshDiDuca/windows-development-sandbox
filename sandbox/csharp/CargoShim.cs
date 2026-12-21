// cargo.exe stand-in for toolchains.rust.targetDir = "separate" and "local": every checkout builds into ITS OWN folder
// (target\sandbox in the checkout, or with AGENT_CARGO_LOCAL_BASE a folder named <checkout>-<hash> under that base on
// the sandbox's own disk).
// One CARGO_TARGET_DIR for the whole sandbox made agents working in different git worktrees overwrite each other's
// builds (and the Claude Code Bash tool does not keep a per-call variable). The checkout is the nearest folder with a
// .git (a folder, or the file a worktree has); without one, the nearest folder with a Cargo.toml. A CARGO_TARGET_DIR
// you set yourself always wins. Compiled inside the sandbox with the .NET Framework csc.exe (C# 5).
using System;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;

static class CargoShim
{
    static int Main()
    {
        string real = Environment.GetEnvironmentVariable("AGENT_REAL_CARGO");
        if (string.IsNullOrEmpty(real) || !File.Exists(real))
        {
            Console.Error.WriteLine("error: the real cargo was not found (AGENT_REAL_CARGO).");
            return 101;
        }
        ProcessStartInfo start = new ProcessStartInfo(real, ArgumentsOf(Environment.CommandLine));
        start.UseShellExecute = false;
        if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("CARGO_TARGET_DIR")))
        {
            string root = CheckoutOf(Environment.CurrentDirectory);
            if (root != null)
            {
                start.EnvironmentVariables["CARGO_TARGET_DIR"] = ChooseTarget(root);
            }
        }
        // Ctrl+C reaches cargo too (same console); the shim only waits for it to finish.
        Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) { e.Cancel = true; };
        using (Process p = Process.Start(start))
        {
            p.WaitForExit();
            return p.ExitCode;
        }
    }

    /// <summary>
    /// With a build disk, AGENT_CARGO_LOCAL_BASE is the disk's folder and AGENT_CARGO_FALLBACK_BASE the sandbox disk's.
    /// Chosen on EVERY run (the disk is attached in the background and may become ready after the first cargo call):
    /// one stat of the ready marker plus this launch's status file. Without a build disk there is only the local base.
    /// </summary>
    static string ChooseTarget(string root)
    {
        string local = Environment.GetEnvironmentVariable("AGENT_CARGO_LOCAL_BASE");
        string fallback = Environment.GetEnvironmentVariable("AGENT_CARGO_FALLBACK_BASE");
        if (string.IsNullOrEmpty(fallback))
        {
            return TargetOf(root, local);
        }
        bool ready = DiskReady(Environment.GetEnvironmentVariable("AGENT_BUILD_DISK_READY"),
            Environment.GetEnvironmentVariable("AGENT_BUILD_DISK_STATUS"), Environment.GetEnvironmentVariable("AGENT_LAUNCH_ID"));
        string onDisk = TargetOf(root, local);
        string onLocal = TargetOf(root, fallback);
        string chosen = PickTarget(ready, onDisk, onLocal);
        if (chosen == onDisk && !Directory.Exists(onDisk) && Directory.Exists(onLocal))
        {
            Console.Error.WriteLine("note: the build disk is ready: this checkout's Rust build starts fresh on it (once).");
        }
        return chosen;
    }

    /// <summary>The disk when it is ready for this launch, else the sandbox disk. A target already on the disk stays there.</summary>
    public static string PickTarget(bool diskReady, string onDisk, string onLocal)
    {
        return diskReady ? onDisk : onLocal;
    }

    /// <summary>The ready marker exists and this launch's status says ready and not paused (a missing or older file: not ready).</summary>
    static bool DiskReady(string readyFile, string statusFile, string launchId)
    {
        try
        {
            if (string.IsNullOrEmpty(readyFile) || !File.Exists(readyFile) || string.IsNullOrEmpty(statusFile) || string.IsNullOrEmpty(launchId))
            {
                return false;
            }
            return StatusUsable(File.ReadAllText(statusFile), launchId);
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    public static bool StatusUsable(string json, string launchId)
    {
        return Regex.IsMatch(json, "\"launchId\"\\s*:\\s*\"" + Regex.Escape(launchId) + "\"")
            && Regex.IsMatch(json, "\"state\"\\s*:\\s*\"ready\"")
            && !Regex.IsMatch(json, "\"paused\"\\s*:\\s*true");
    }

    /// <summary>The build folder of a checkout: target\sandbox inside it, or under localBase a short stable name from its path.</summary>
    public static string TargetOf(string root, string localBase)
    {
        if (string.IsNullOrEmpty(localBase))
        {
            return Path.Combine(root, "target", "sandbox");
        }
        string full = Path.GetFullPath(root).TrimEnd('\\').ToLowerInvariant();
        uint hash = 2166136261;
        foreach (char c in full)
        {
            hash = (hash ^ c) * 16777619;
        }
        string name = Path.GetFileName(full);
        return Path.Combine(localBase, name + "-" + hash.ToString("x8"));
    }

    static string CheckoutOf(string dir)
    {
        string cargoRoot = null;
        for (DirectoryInfo d = new DirectoryInfo(dir); d != null; d = d.Parent)
        {
            string git = Path.Combine(d.FullName, ".git");
            if (Directory.Exists(git) || File.Exists(git))
            {
                return d.FullName;
            }
            if (cargoRoot == null && File.Exists(Path.Combine(d.FullName, "Cargo.toml")))
            {
                cargoRoot = d.FullName;
            }
        }
        return cargoRoot;
    }

    // Everything after the program name, untouched, so quoting survives exactly as the caller wrote it.
    static string ArgumentsOf(string commandLine)
    {
        string s = commandLine.TrimStart();
        int end;
        if (s.StartsWith("\""))
        {
            end = s.IndexOf('"', 1);
            end = end < 0 ? s.Length : end + 1;
        }
        else
        {
            end = s.IndexOf(' ');
            if (end < 0)
            {
                end = s.Length;
            }
        }
        return s.Substring(end).TrimStart();
    }
}
