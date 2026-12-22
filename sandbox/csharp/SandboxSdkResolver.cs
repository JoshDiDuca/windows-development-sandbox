// An MSBuild SDK resolver for Visual Studio's own MSBuild.exe, which has no .NET SDK resolver of its own (it stops with
// MSB4276 on every SDK-style project). It sends "Microsoft.NET.Sdk..." to the newest installed .NET SDK that works with
// the running MSBuild, honouring global.json (see SdkChoice.cs), and sends the two workload locator SDKs to an empty
// stub. Everything else is not ours: it returns null and MSBuild asks the next resolver (NuGet, ...).
// Loaded through its own manifest folder under MSBuild\Current\Bin\SdkResolvers; compiled against the Visual Studio it
// serves (Microsoft.Build.Framework.dll). C# 5 only.
using System;
using System.Collections.Generic;
using System.IO;
using Microsoft.Build.Framework;

namespace SandboxSdk
{
    public sealed class SandboxSdkResolver : SdkResolver
    {
        const string RootOverride = "AGENT_SDK_RESOLVER_ROOT";

        // MSBuild nodes are reused for a long time: an answer is kept only a few seconds, so an edited global.json or a newly
        // installed SDK is seen by the next build in the same node.
        const int CacheSeconds = 3;
        static readonly Dictionary<string, KeyValuePair<DateTime, Choice>> cache =
            new Dictionary<string, KeyValuePair<DateTime, Choice>>(StringComparer.OrdinalIgnoreCase);
        static readonly object gate = new object();

        public override string Name { get { return "SandboxDotnetSdkResolver"; } }

        // Before the NuGet resolver (6000) and the default one (10000).
        public override int Priority { get { return 5000; } }

        static string HereDir()
        {
            return Path.GetDirectoryName(typeof(SandboxSdkResolver).Assembly.Location);
        }

        /// <summary>The dotnet root: the override, or root.txt next to this dll (written by the sandbox).</summary>
        static string DotnetRoot()
        {
            string over = Environment.GetEnvironmentVariable(RootOverride);
            if (!string.IsNullOrEmpty(over)) return over;
            try { return File.ReadAllText(Path.Combine(HereDir(), "root.txt")).Trim(); }
            catch (Exception) { return null; } // not installed by the sandbox
        }

        static bool IsWorkloadLocator(string name)
        {
            return string.Equals(name, "Microsoft.NET.SDK.WorkloadAutoImportPropsLocator", StringComparison.OrdinalIgnoreCase)
                || string.Equals(name, "Microsoft.NET.SDK.WorkloadManifestTargetsLocator", StringComparison.OrdinalIgnoreCase);
        }

        public override SdkResult Resolve(SdkReference sdkReference, SdkResolverContext resolverContext, SdkResultFactory factory)
        {
            try
            {
                string root = DotnetRoot();
                if (string.IsNullOrEmpty(root)) return null;
                string name = sdkReference.Name;

                if (IsWorkloadLocator(name))
                {
                    string stub = Path.Combine(HereDir(), "empty", "Sdk");
                    if (!Directory.Exists(stub)) return null;
                    return factory.IndicateSuccess(stub, "1.0.0");
                }
                if (!name.StartsWith("Microsoft.NET.Sdk", StringComparison.OrdinalIgnoreCase)) return null;

                string project = resolverContext.ProjectFilePath;
                if (string.IsNullOrEmpty(project)) project = resolverContext.SolutionFilePath;
                string dir = string.IsNullOrEmpty(project) ? Directory.GetCurrentDirectory() : Path.GetDirectoryName(project);
                Version msbuild = resolverContext.MSBuildVersion;

                Choice choice;
                string key = root + "|" + dir + "|" + msbuild;
                lock (gate)
                {
                    KeyValuePair<DateTime, Choice> hit;
                    if (cache.TryGetValue(key, out hit) && (DateTime.UtcNow - hit.Key).TotalSeconds < CacheSeconds)
                        choice = hit.Value;
                    else
                    {
                        choice = SdkChoice.Choose(root, dir, msbuild);
                        cache[key] = new KeyValuePair<DateTime, Choice>(DateTime.UtcNow, choice);
                    }
                }
                if (choice.Version == null) return factory.IndicateFailure(new string[] { choice.Failure });
                string path = SdkChoice.SdkPath(root, choice.Version, name);
                if (path == null) return null;
                if (!Directory.Exists(path)) return null;
                return factory.IndicateSuccess(path, choice.Version);
            }
            catch (Exception e)
            {
                return factory.IndicateFailure(new string[] { "SandboxDotnetSdkResolver failed: " + e.Message });
            }
        }
    }
}
