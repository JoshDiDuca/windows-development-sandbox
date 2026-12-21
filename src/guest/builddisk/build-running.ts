// Whether a build is running (UnrealBuildTool, a compiler or linker, MSBuild, cargo ...) and what that means for the
// build disk: nothing is moved under a running build, and Binaries are copied back only when no build runs. One shared
// detector. Pure (the caller passes the process list): the self-test imports it.

/** Program images (lower case, no `.exe`) whose presence means "a build is running". */
const BUILD_IMAGES = new Set([
  'unrealbuildtool',
  'shadercompileworker',
  'unrealeditor-cmd',
  'ue4editor-cmd',
  'unrealpak',
  'msbuild',
  'cl',
  'link',
  'lld-link',
  'lld',
  'ld',
  'ld.lld',
  'clang',
  'clang++',
  'clang-cl',
  'cc1',
  'cc1plus',
  'gcc',
  'g++',
  'rustc',
  'cargo',
  'ninja',
  'cmake',
]);

/** The build programs in `tasklist /NH /FO CSV` output, lower case and without `.exe`, each once. */
export function buildProcesses(tasklistCsv: string): string[] {
  const found = new Set<string>();
  for (const line of tasklistCsv.split(/\r?\n/)) {
    const m = /^"([^"]+)"/.exec(line.trim());
    if (!m) continue;
    const name = m[1].toLowerCase().replace(/\.exe$/, '');
    if (BUILD_IMAGES.has(name)) found.add(name);
  }
  return [...found].sort();
}

/** Whether `tasklist /NH /FO CSV` output lists a dotnet.exe (then its command lines are worth reading). */
export function hasDotnet(tasklistCsv: string): boolean {
  return /^"dotnet\.exe"/im.test(tasklistCsv);
}

/**
 * Whether one dotnet.exe command line is a build. UE 5.x runs `dotnet UnrealBuildTool.dll` (Build.bat), and tasklist
 * shows only `dotnet`, so the command line decides: UnrealBuildTool, MSBuild (not an idle `/nodemode` worker that the
 * main process left behind: a real build has its main process too) or the verbs build, test and publish. Language
 * servers, `dotnet build-server`, `dotnet tool` and the like are no build.
 */
export function dotnetCommandIsBuild(commandLine: string): boolean {
  const line = commandLine.trim().toLowerCase();
  if (line.includes('unrealbuildtool')) return true;
  const tokens = (line.match(/"[^"]*"|\S+/g) ?? []).map((t) => t.replace(/"/g, ''));
  const args = tokens.slice(1); // the first token is dotnet.exe itself
  if (args.some((a) => /^[-/]+nodemode/.test(a))) return false;
  if (args.some((a) => /(^|[\\/])msbuild(\.dll|\.exe)?$/.test(a))) return true;
  const verb = args.find((a) => !a.startsWith('-') && !a.startsWith('/'));
  return verb === 'build' || verb === 'test' || verb === 'publish' || verb === 'msbuild';
}

/** The build-like dotnet command lines among the lines the script printed. */
export function dotnetBuilds(commandLines: string): string[] {
  return commandLines
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '' && dotnetCommandIsBuild(l))
    .map(() => 'dotnet');
}

/** A file or folder written less than this long ago may belong to a build in a gap between two programs. */
export const RECENT_WRITE_MS = 60_000;

/** The newest modification time (ms) of the given entries; 0 when there are none. */
export function newestMtimeMs(stats: readonly { readonly mtimeMs: number }[]): number {
  let newest = 0;
  for (const s of stats) if (s.mtimeMs > newest) newest = s.mtimeMs;
  return newest;
}

/** Whether something was written within `windowMs` before `now` (a clock set back counts as recent: fail closed). */
export function writtenRecently(newestMs: number, now: number, windowMs: number = RECENT_WRITE_MS): boolean {
  return newestMs > 0 && now - newestMs < windowMs;
}

/**
 * When the next copy-back pass for a folder may run: 0 = now; otherwise wait this many ms and look again. A pass needs
 * the folder to be quiet for `quietMs` AND no build process running (a link in a gap between two DLLs is not the end of
 * a build: the manifest is written last).
 */
export function copyBackDelayMs(o: {
  readonly quietMs: number;
  readonly sinceWriteMs: number;
  readonly building: boolean;
  readonly recheckMs: number;
}): number {
  if (o.building) return o.recheckMs;
  return Math.max(0, o.quietMs - o.sinceWriteMs);
}
