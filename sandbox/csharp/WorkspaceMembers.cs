// The bounded walk of a workspace's member globs, shared by BunShim.cs and NodePmShim.cs (compiled into both exes:
// csc.ts and the tests list it next to them). Patterns are package.json "workspaces" or pnpm-workspace.yaml "packages"
// entries ("packages/*", "apps/**", "tools/cli"); a member is a folder with a package.json. At most 500 members and 3 levels
// deep; node_modules and dot folders are never entered.
// Compiled inside the sandbox with csc.exe (C# 5).
using System;
using System.Collections.Generic;
using System.IO;

static class WorkspaceMembers
{
    const int MaxMembers = 500;
    const int MaxDepth = 3;

    /// <summary>
    /// The segments of a workspace pattern, or null when the pattern could leave the workspace: one that starts with / or \,
    /// holds a drive colon, or has an empty, "." or ".." segment.
    /// </summary>
    public static string[] Segments(string pattern)
    {
        if (pattern == null)
        {
            return null;
        }
        string p = pattern.Replace('\\', '/');
        if (p.Length == 0 || p.StartsWith("/") || p.IndexOf(':') >= 0)
        {
            return null;
        }
        string[] segments = p.TrimEnd('/').Split('/');
        foreach (string s in segments)
        {
            if (s.Length == 0 || s == "." || s == "..")
            {
                return null;
            }
        }
        return segments;
    }

    /// <summary>Whether `path` is inside `root` (full paths, case-insensitive; the root itself is not inside).</summary>
    public static bool Under(string root, string path)
    {
        string full = Path.GetFullPath(path);
        string prefix = Path.GetFullPath(root).TrimEnd('\\') + "\\";
        return full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    public static void Expand(string root, string rel, string[] segments, int index, int depth, List<string> found)
    {
        if (found.Count >= MaxMembers || depth > MaxDepth)
        {
            return;
        }
        if (index == segments.Length)
        {
            if (rel.Length > 0 && !found.Contains(rel) && Under(root, Path.Combine(root, rel)) && File.Exists(Path.Combine(root, rel, "package.json")))
            {
                found.Add(rel);
            }
            return;
        }
        string segment = segments[index];
        if (segment == "**")
        {
            Expand(root, rel, segments, index + 1, depth, found);
        }
        string folder = Path.Combine(root, rel);
        if (!Directory.Exists(folder) || depth >= MaxDepth)
        {
            return;
        }
        if (segment.IndexOf('*') < 0)
        {
            Expand(root, Path.Combine(rel, segment), segments, index + 1, depth + 1, found);
            return;
        }
        foreach (string dir in Directory.GetDirectories(folder))
        {
            string name = Path.GetFileName(dir);
            if (name == "node_modules" || name.StartsWith("."))
            {
                continue;
            }
            if (segment == "**")
            {
                Expand(root, Path.Combine(rel, name), segments, index, depth + 1, found);
            }
            else if (WildMatch(segment, name))
            {
                Expand(root, Path.Combine(rel, name), segments, index + 1, depth + 1, found);
            }
        }
    }

    public static bool WildMatch(string pattern, string name)
    {
        string[] parts = pattern.Split('*');
        int at = 0;
        for (int i = 0; i < parts.Length; i++)
        {
            if (i == 0)
            {
                if (!name.StartsWith(parts[0], StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }
                at = parts[0].Length;
                continue;
            }
            int found = parts[i].Length == 0 ? name.Length : name.IndexOf(parts[i], at, StringComparison.OrdinalIgnoreCase);
            if (found < 0)
            {
                return false;
            }
            if (i == parts.Length - 1 && parts[i].Length > 0 && !name.EndsWith(parts[i], StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            at = found + parts[i].Length;
        }
        return true;
    }
}
