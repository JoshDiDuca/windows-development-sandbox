// Stand-in for link.real.exe in the link-shim test: records its arguments (response files expanded), writes every
// output file it is told about (and the .ilk beside /OUT, the .exp beside /IMPLIB), and exits with FAKE_LINK_EXIT.
// FAKE_LINK_ZEROS=1 writes /OUT as zeros.
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

static class FakeLink
{
    static int Main(string[] args)
    {
        List<string> all = new List<string>();
        foreach (string a in args)
        {
            if (a.StartsWith("@"))
            {
                byte[] bytes = File.ReadAllBytes(a.Substring(1).Trim('"'));
                Encoding enc = bytes.Length > 1 && bytes[0] == 0xFF ? Encoding.Unicode : Encoding.UTF8;
                foreach (string line in enc.GetString(bytes).Replace("\uFEFF", "").Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    all.Add(line.Trim().Trim('"'));
                }
            }
            else
            {
                all.Add(a);
            }
        }
        File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "args.txt"), string.Join("\n", all.ToArray()) + "\n--raw--\n" + Environment.CommandLine);
        int code = int.Parse(Environment.GetEnvironmentVariable("FAKE_LINK_EXIT") ?? "0");
        foreach (string a in all)
        {
            int colon = a.IndexOf(':');
            if (a.Length < 3 || colon < 0 || a[0] != '/')
            {
                continue;
            }
            string name = a.Substring(1, colon - 1).ToUpperInvariant();
            string file = a.Substring(colon + 1);
            if (name == "OUT" || name == "PDB" || name == "IMPLIB")
            {
                bool zeros = name == "OUT" && Environment.GetEnvironmentVariable("FAKE_LINK_ZEROS") == "1";
                File.WriteAllText(file, zeros ? new string('\0', 5000) : "linked " + name);
            }
            if (name == "IMPLIB")
            {
                File.WriteAllText(Path.ChangeExtension(file, ".exp"), "exp");
            }
            if (name == "OUT")
            {
                File.WriteAllText(Path.ChangeExtension(file, ".ilk"), "ilk");
            }
        }
        Console.Out.WriteLine("fake link ran");
        Console.Error.WriteLine("fake link warning");
        return code;
    }
}
