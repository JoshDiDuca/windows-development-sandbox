// What a command line looks like, without anything it says: "-c ...; 412 lines; heredoc". The records on the PC and the
// memory log get only this. A secret can look like anything, so no pattern finds them all; here only options from a
// fixed list ever get through. C# 5.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

static class CommandForm
{
    private const int MaxOptions = 6;

    // How shells and interpreters are told to run a text or a file: that is what makes a command line long.
    private static readonly HashSet<string> Options = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "-c", "-lc", "-l", "-i", "-e", "-p", "-m", "--login", "--noprofile", "--norc", "--eval", "--print",
        "-Command", "-File", "-EncodedCommand", "-NoProfile", "-NonInteractive", "-NoLogo", "-ExecutionPolicy",
        "/c", "/k", "/d", "/s", "/q"
    };

    public static string Of(string command)
    {
        // The program itself: up to its closing quote, or to the first space.
        int at = command.StartsWith("\"", StringComparison.Ordinal) ? command.IndexOf('"', 1) + 1 : command.IndexOf(' ');
        string rest = at <= 0 ? "" : command.Substring(at).TrimStart();
        List<string> parts = new List<string>();
        while (rest.Length > 0 && parts.Count < MaxOptions)
        {
            int end = rest.IndexOfAny(new[] { ' ', '\t', '\r', '\n' });
            string option = end < 0 ? rest : rest.Substring(0, end);
            if (!Options.Contains(option))
            {
                break;
            }
            parts.Add(option);
            rest = end < 0 ? "" : rest.Substring(end).TrimStart();
        }
        string form = string.Join(" ", parts) + (rest.Length > 0 ? (parts.Count > 0 ? " ..." : "...") : "");
        int lines = command.Count(c => c == '\n') + 1;
        return form + (lines > 1 ? "; " + lines.ToString(CultureInfo.InvariantCulture) + " lines" : "")
            + (command.Contains("<<") ? "; heredoc" : "");
    }
}
