// Builds the sandbox's small C# helpers (sandbox\csharp: PtyHost.cs, GitShim.cs, VsWhere.cs, ...) with the .NET
// Framework compiler that ships with Windows.
//
// The helpers are compiled onto the sandbox's own disk (wiped on close) on every boot, never cached in persistent
// storage: a tampered ptyhost.exe there would survive the wipe and see every keystroke typed from this PC.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { exists, mkdirp } from './fs.js';
import { launchDir } from './paths.js';
import { timedSync } from './blocking.js';
import { onceEach } from '../../shared/concurrency/once-each.js';

const CSC = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

/** Each helper's source in sandbox\csharp. */
const SOURCES = {
  ptyhost: ['PtyHost.cs'],
  gitshim: ['GitShim.cs'],
  credvault: ['CredVault.cs'],
  vswhere: ['VsWhere.cs'],
  openssl: ['OpenSsl.cs'],
  cargoshim: ['CargoShim.cs'],
  bunshim: ['BunShim.cs', 'WorkspaceMembers.cs'],
  nodepmshim: ['NodePmShim.cs', 'NodeLauncher.cs', 'WorkspaceMembers.cs', 'HeavySlot.cs'],
  linkgate: ['LinkGate.cs'],
  // The working folder of every process, for the worktree tidy.
  proccwd: ['ProcCwd.cs'],
  linkshim: ['LinkShim.cs'],
  pathsync: ['PathSync.cs'],
  memgov: ['MemGov.cs'],
  bindmount: ['BindMount.cs'],
  builddisk: ['BuildDisk.cs'],
  jobrun: ['JobRun.cs', 'NodeLauncher.cs'],
  // The SDK choice of the Visual Studio MSBuild resolver, as an exe the self-test runs on a fake dotnet root.
  sdkchoice: ['SdkChoice.cs', 'SdkChoiceTool.cs'],
  // Compiled as a library into tools\shims\msbuild-sdk-resolver by compileLibrary (never as an exe).
  sdkresolver: ['SandboxSdkResolver.cs', 'SdkChoice.cs'],
  hygiene: ['Hygiene.cs', 'HygieneOs.cs', 'HygieneRules.cs', 'HygieneDisk.cs'],
  agentnotice: ['AgentNotice.cs'],
  eventwatch: ['EventWatch.cs'],
  clipboardbridge: [
    'ClipboardBridge.cs',
    'ClipboardText.cs',
    'ClipboardWatch.cs',
    'ClipboardEvents.cs',
    'ClipboardLink.cs',
    'ClipboardOffer.cs',
  ],
} as const satisfies Record<string, readonly string[]>;

export type Helper = keyof typeof SOURCES;

/** Helpers that must be 64-bit programs from their headers on, not AnyCPU (LinkShim.cs says why). */
const X64_ONLY: readonly Helper[] = ['linkshim'];

/** Set by the daemon (null in the boot process, which exits): every helper that is ready gets a native image. */
let nativeImages: { enqueue(exe: string): void } | null = null;
export function useNativeImages(queue: { enqueue(exe: string): void } | null): void {
  nativeImages = queue;
}

function sourceOf(name: Helper): string[] {
  return SOURCES[name].map((file) => path.join(launchDir, 'sandbox', 'csharp', file));
}

function sourceHash(name: Helper): string {
  const hash = crypto.createHash('sha256');
  for (const file of sourceOf(name)) hash.update(fs.readFileSync(file));
  if (X64_ONLY.includes(name)) hash.update('x64');
  return hash.digest('hex').slice(0, 12);
}

function exePath(name: Helper): string {
  return path.join(os.tmpdir(), 'agent-sandbox', name + '-' + sourceHash(name) + '.exe');
}

function compileArgs(name: Helper, out: string, target = 'exe', references: readonly string[] = []): string[] {
  return [
    '/nologo',
    '/optimize',
    '/target:' + target,
    ...(X64_ONLY.includes(name) ? ['/platform:x64'] : []),
    '/out:' + out,
    ...references.map((r) => '/r:' + r),
    ...sourceOf(name),
  ];
}

/** The source hash a library built from a helper's files was made from (to know when to rebuild it). */
export function helperSourceHash(name: Helper): string {
  return sourceHash(name);
}

/**
 * Compiles a helper into a library at `out` (written through a temp file and renamed). Unlike the exes, a library is
 * built for one place and one set of references, so the caller decides when it is stale.
 */
export async function compileLibrary(name: Helper, out: string, references: readonly string[]): Promise<void> {
  checkCompiler();
  mkdirp(path.dirname(out));
  const tmp = tmpName(out);
  await new Promise<void>((resolve, reject) => {
    let text = '';
    const child = spawn(CSC, compileArgs(name, tmp, 'library', references), { windowsHide: true });
    child.stdout.setEncoding('utf8').on('data', (c: string) => (text += c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => (text += c));
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(failure(name, text))));
  }).catch((e: unknown) => {
    fs.rmSync(tmp, { force: true });
    throw e;
  });
  fs.rmSync(out, { force: true });
  fs.renameSync(tmp, out);
}

/**
 * Compiles to <exe>.<pid>.tmp and renames it into place: the boot and the daemon are two processes sharing this
 * folder. When the rename fails and the exe exists, the other process won: ours is dropped.
 */
function place(tmp: string, exe: string): void {
  try {
    fs.renameSync(tmp, exe);
  } catch (e) {
    if (!exists(exe)) throw e;
    fs.rmSync(tmp, { force: true });
  }
}

let tmpCount = 0;
/** <exe>.<pid>.<n>.tmp: the sync and the async compile of one helper in this process never share a file. */
function tmpName(exe: string): string {
  return exe + '.' + process.pid + '.' + tmpCount++ + '.tmp';
}

function failure(name: Helper, output: string): Error {
  return new Error('Compiling ' + name + ' failed: ' + output.trim().slice(0, 1500));
}

function checkCompiler(): void {
  if (!exists(CSC))
    throw new Error('The .NET Framework C# compiler was not found at ' + CSC + ' (it ships with Windows 10/11).');
}

/** %TEMP%\agent-sandbox\<name>-<hash>.exe, compiled from this launch's source the first time it is needed. */
export function ensureCompiled(name: Helper): string {
  const exe = exePath(name);
  if (exists(exe)) {
    nativeImages?.enqueue(exe);
    return exe;
  }
  checkCompiler();
  mkdirp(path.dirname(exe));
  const tmp = tmpName(exe);
  const result = timedSync('csc ' + name, () =>
    spawnSync(CSC, compileArgs(name, tmp), { encoding: 'utf8', windowsHide: true }),
  );
  if (result.status !== 0) {
    fs.rmSync(tmp, { force: true });
    throw failure(name, (result.stdout ?? '') + (result.stderr ?? ''));
  }
  place(tmp, exe);
  nativeImages?.enqueue(exe);
  return exe;
}

const compiling = onceEach(
  (name: Helper): Promise<string> =>
    new Promise((resolve, reject) => {
      try {
        const exe = exePath(name);
        if (exists(exe)) {
          nativeImages?.enqueue(exe);
          return resolve(exe);
        }
        checkCompiler();
        mkdirp(path.dirname(exe));
        const tmp = tmpName(exe);
        let output = '';
        const child = spawn(CSC, compileArgs(name, tmp), { windowsHide: true });
        child.stdout.setEncoding('utf8').on('data', (c: string) => (output += c));
        child.stderr.setEncoding('utf8').on('data', (c: string) => (output += c));
        child.once('error', (e) => reject(e));
        child.once('close', (code) => {
          try {
            if (code !== 0) {
              fs.rmSync(tmp, { force: true });
              return reject(failure(name, output));
            }
            place(tmp, exe);
            nativeImages?.enqueue(exe);
            resolve(exe);
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        });
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    }),
);

/** ensureCompiled without blocking; one compile per helper per process (callers share the promise). */
export function ensureCompiledAsync(name: Helper): Promise<string> {
  return compiling(name);
}

/**
 * Starts compiling these helpers now, one after another, in the background (errors ignored: the caller compiles again
 * and reports). Never takes a pool: a toolchain step may await a helper while it holds a slot.
 */
export function warmHelpers(names: readonly Helper[]): void {
  void (async () => {
    for (const name of names) {
      try {
        await ensureCompiledAsync(name);
      } catch {
        // The first real use compiles again and reports the error.
      }
    }
  })();
}
