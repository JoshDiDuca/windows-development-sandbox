// Runs SdkChoice on a fake dotnet root, for the self-test: SdkChoiceTool.exe <dotnetRoot> <projectDir> <msbuildVersion>
// Prints "OK <sdk version>" or "FAIL <message>". C# 5 only.
using System;

namespace SandboxSdk
{
    public static class SdkChoiceTool
    {
        public static int Main(string[] args)
        {
            if (args.Length == 4 && args[0] == "path")
            {
                string p = SdkChoice.SdkPath(args[1], args[2], args[3]);
                Console.WriteLine(p == null ? "NONE" : p);
                return p == null ? 1 : 0;
            }
            Version msbuild;
            if (args.Length != 3 || !Version.TryParse(args[2], out msbuild))
            {
                Console.Error.WriteLine("usage: SdkChoiceTool <dotnetRoot> <projectDir> <msbuildVersion>");
                return 2;
            }
            Choice c = SdkChoice.Choose(args[0], args[1], msbuild);
            Console.WriteLine(c.Version != null ? "OK " + c.Version : "FAIL " + c.Failure);
            return c.Version != null ? 0 : 1;
        }
    }
}
