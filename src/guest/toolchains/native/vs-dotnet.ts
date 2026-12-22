// Visual Studio's own MSBuild.exe cannot open SDK-style projects (net48 exes, for example): it stops with MSB4276,
// because it has no .NET SDK resolver. The resolver component does not help either (its .NET Framework build ships
// only in a VS component, and the newest SDK needs MSBuild 18 where Visual Studio 2022 has 17.14).
//
// So the sandbox adds its own MSBuild SDK resolver, SandboxSdkResolver.dll (sandbox\csharp\SandboxSdkResolver.cs): it
// picks an installed .NET SDK that works with the running MSBuild, honouring global.json, and gives a clear error when
// none does. MSBuild finds it through a manifest in its own SdkResolvers folder, a new folder: no file of Visual
// Studio changes. No environment variable is involved, so `dotnet build` and Unreal's build scripts never see it.
//   <VS>\MSBuild\Current\Bin\SdkResolvers\SandboxDotnetSdkResolver\SandboxDotnetSdkResolver.xml -> the dll
//   tools\shims\msbuild-sdk-resolver\{SandboxSdkResolver.dll, root.txt, empty\Sdk\...}
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** The folder under MSBuild\Current\Bin\SdkResolvers with the manifest (MSBuild wants both named alike). */
export const RESOLVER_FOLDER = 'SandboxDotnetSdkResolver';
/** The script an earlier version wrote into vsdevcmd\ext; removed on every boot. */
const LEGACY_HOOK = path.join('Common7', 'Tools', 'vsdevcmd', 'ext', 'sandbox-dotnet-sdk.bat');
/** The two SDKs the workload resolver props ask for; they resolve to an empty stub (no workloads in this MSBuild). */
const STUB_FILES: readonly string[] = ['AutoImport.props', 'WorkloadManifest.targets', 'Sdk.props', 'Sdk.targets'];
const STUB_TEXT =
  "<Project>\n  <!-- Written by the sandbox: stands in for the .NET workload resolver, which Visual Studio's MSBuild lacks. -->\n</Project>\n";

export type VsDotnetResult = 'installed' | 'same' | 'removed' | 'none';

/** True when the dotnet root holds at least one SDK (a sdk\<version>\Sdks folder). */
export function hasSdk(dotnetRoot: string): boolean {
  try {
    return fs
      .readdirSync(path.join(dotnetRoot, 'sdk'))
      .some((n) => fs.existsSync(path.join(dotnetRoot, 'sdk', n, 'Sdks')));
  } catch {
    return false; // no SDK folder yet
  }
}

function xmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The manifest MSBuild reads to load the resolver dll; the path is ours (a folder under tools), XML-escaped. */
export function manifestText(dllPath: string): string {
  return '<SdkResolver>\r\n  <Path>' + xmlText(dllPath) + '</Path>\r\n</SdkResolver>\r\n';
}

/** Writes a file only when its content differs; returns whether it wrote. */
function writeIfChanged(file: string, text: string): boolean {
  try {
    if (fs.readFileSync(file, 'utf8') === text) return false;
  } catch {
    // not there yet: written below
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return true;
}

/** What the dll was built from: the Visual Studio's Microsoft.Build.Framework.dll and the sources. */
function stampOf(frameworkDll: string, sourceStamp: string): string {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(frameworkDll)).digest('hex').slice(0, 16);
  return hash + '-' + sourceStamp;
}

/**
 * Brings one Visual Studio folder in line with `dotnetRoot`: with an SDK there, the resolver is built (once per
 * Visual Studio build) into `shimsDir` and its manifest is written; with none, the manifest folder goes. Idempotent.
 * Always removes the script an earlier version wrote.
 */
/** How the dll is built: the stamp of its sources, and a compile of them against the given references into a file. */
export interface ResolverBuild {
  readonly sourceStamp: string;
  readonly compile: (out: string, references: readonly string[]) => Promise<void>;
}

export async function applyVsDotnet(
  vsPath: string,
  dotnetRoot: string,
  shimsDir: string,
  build: ResolverBuild,
): Promise<VsDotnetResult> {
  fs.rmSync(path.join(vsPath, LEGACY_HOOK), { force: true });
  const bin = path.join(vsPath, 'MSBuild', 'Current', 'Bin');
  const framework = path.join(bin, 'Microsoft.Build.Framework.dll');
  if (!fs.existsSync(framework)) return 'none'; // not a Visual Studio with MSBuild
  const manifestDir = path.join(bin, 'SdkResolvers', RESOLVER_FOLDER);
  if (!hasSdk(dotnetRoot)) {
    if (!fs.existsSync(manifestDir)) return 'none';
    fs.rmSync(manifestDir, { recursive: true, force: true });
    return 'removed';
  }
  const dll = path.join(shimsDir, 'SandboxSdkResolver.dll');
  const stampFile = path.join(shimsDir, 'built-from.txt');
  const stamp = stampOf(framework, build.sourceStamp);
  let changed = false;
  let current = '';
  try {
    current = fs.readFileSync(stampFile, 'utf8');
  } catch {
    // never built
  }
  if (current !== stamp || !fs.existsSync(dll)) {
    try {
      await build.compile(dll, [framework, 'System.Web.Extensions.dll']);
    } catch (e) {
      fs.rmSync(manifestDir, { recursive: true, force: true }); // no half-working resolver
      throw e;
    }
    fs.writeFileSync(stampFile, stamp, 'utf8');
    changed = true;
  }
  changed = writeIfChanged(path.join(shimsDir, 'root.txt'), dotnetRoot) || changed;
  for (const f of STUB_FILES) changed = writeIfChanged(path.join(shimsDir, 'empty', 'Sdk', f), STUB_TEXT) || changed;
  changed = writeIfChanged(path.join(manifestDir, RESOLVER_FOLDER + '.xml'), manifestText(dll)) || changed;
  return changed ? 'installed' : 'same';
}
