// Stand-in for Git Bash in the bash-launcher test: prints the command line it really got (GetCommandLineW), the MSYS
// variable, and the text and rights of the file named in @"...". With FAKE_BASH_WAIT it then stays until it is ended.
using System;
using System.IO;
using System.Security.AccessControl;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

static class FakeBash
{
    static int Main()
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        string line = Environment.CommandLine;
        Console.WriteLine("LINE " + line);
        Console.WriteLine("MSYS " + Environment.GetEnvironmentVariable("MSYS"));
        Console.WriteLine("PID " + System.Diagnostics.Process.GetCurrentProcess().Id);
        Match at = Regex.Match(line, "@\"([^\"]+)\"");
        if (at.Success)
        {
            string file = at.Groups[1].Value;
            FileSecurity rights = File.GetAccessControl(file, AccessControlSections.Access);
            int rules = rights.GetAccessRules(true, true, typeof(System.Security.Principal.SecurityIdentifier)).Count;
            string sid = System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
            bool own = rights.GetSecurityDescriptorSddlForm(AccessControlSections.Access) == "D:P(A;;FA;;;" + sid + ")";
            Console.WriteLine("RIGHTS " + (rules == 1 && (own || rights.AreAccessRulesProtected) ? "only this user" : "others"));
            using (FileStream stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (StreamReader reader = new StreamReader(stream))
            {
                Console.WriteLine("TEXT " + reader.ReadToEnd());
            }
        }
        Console.Out.Flush();
        if (Environment.GetEnvironmentVariable("FAKE_BASH_WAIT") == "1") Thread.Sleep(60000);
        return 5;
    }
}
