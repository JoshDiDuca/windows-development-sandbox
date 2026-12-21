// The Visual C++ runtime (vcruntime140.dll & co.) that PHP, Unreal and other native tools need.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { JsonFile } from '../../../shared/io/index.js';
import { runInstaller } from '../../runtime/pools.js';
import { dryRun } from '../../runtime/paths.js';
import { exists } from '../../runtime/fs.js';
import { log, warn } from '../../runtime/log.js';
import { duringSession } from '../../runtime/project-context.js';
import { execOutputAsync } from '../../runtime/process.js';
import { newestRuntime, type RuntimeCandidate } from '../../../shared/native-tools.js';
import { PC_INSTALLS_GUEST } from '../../../shared/paths/index.js';
import { scriptArgs } from '../../../shared/scripts.js';
import { SYSTEM } from '../../../shared/system.js';
import { errMsg } from '../../../core/util/errors.js';
import { downloadFile } from '../install.js';
import { SIGNERS, signedByAsync } from '../installers.js';
import { tool, type ToolEnv } from '../tool-env.js';

const VC_REDIST = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';
/** 1638: a newer version is already installed; 3010: installed, a restart would finish it (not needed for the DLLs). */
const OK_EXIT_CODES: readonly number[] = [0, 1638, 3010];
const RUNTIME_KEY = 'HKLM\\SOFTWARE\\Microsoft\\VisualStudio\\14.0\\VC\\Runtimes\\x64';
/** The kept installer is downloaded again after this long, so sandboxes without Unreal move forward too. */
const KEPT_MAX_AGE_MS = 60 * 24 * 3600 * 1000;

const system32 = (): string => path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32');
const keptInstaller = (): string => tool('vcredist', 'vc_redist.x64.exe');
const dllsPresent = (): boolean =>
  exists(path.join(system32(), 'vcruntime140.dll')) && exists(path.join(system32(), 'msvcp140.dll'));

/** Downloads the installer ahead of `setupVcRuntime` (nothing when it is there and fresh, or not needed). */
export async function fetchVcRuntime(): Promise<void> {
  const installer = keptInstaller();
  const kept = await fs.promises.stat(installer).catch(() => null);
  if (kept) {
    if (Date.now() - kept.mtimeMs < KEPT_MAX_AGE_MS) return;
  } else if (dllsPresent()) return;
  try {
    await downloadFile(VC_REDIST, installer);
  } catch (e) {
    // A stale installer still works; only a missing one is a problem, and setupVcRuntime reports that.
    if (!exists(installer)) throw e;
    warn('Could not refresh the kept Visual C++ runtime installer (' + errMsg(e) + ')');
  }
}

/** The runtime's version in the registry (`14.44.35211.00`), null when it is not installed. */
async function installedVersion(): Promise<string | null> {
  if (!dllsPresent()) return null;
  const out = await execOutputAsync(SYSTEM.reg(), ['query', RUNTIME_KEY, '/v', 'Version']);
  return /Version\s+REG_SZ\s+v?(\S+)/i.exec(out)?.[1] ?? null;
}

/** Unreal engines on this PC ship a runtime installer (read only): [installer, engine folder name]. */
function engineInstallers(): [string, string][] {
  const root = path.join(PC_INSTALLS_GUEST, 'unreal');
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return []; // no Unreal folder in this sandbox
  }
  return names
    .map((n): [string, string] => [
      path.join(root, n, 'Engine', 'Extras', 'Redist', 'en-us', 'vc_redist.x64.exe'),
      n.replace(/^dir-/, ''),
    ])
    .filter(([file]) => exists(file));
}

/** An installer's ProductVersion, '' when it cannot be read (one bad installer must not stop the step). */
async function fileVersion(file: string): Promise<string> {
  return execOutputAsync(SYSTEM.powershell(), scriptArgs('get-file-version.ps1', ['-Path', file]), {
    timeout: 30000,
  }).catch((e: unknown) => {
    warn('Could not read the version of ' + file + ': ' + errMsg(e));
    return '';
  });
}

/** Installer versions already read, by path, size and time: an engine's installer never changes, so no PowerShell. */
const VersionsSchema = z.record(z.string(), z.object({ size: z.number(), mtimeMs: z.number(), version: z.string() }));

async function candidatesOf(files: readonly string[]): Promise<RuntimeCandidate[]> {
  const cache = new JsonFile(VersionsSchema, tool('vcredist', 'versions.json'));
  const known = cache.read() ?? {};
  const next: z.infer<typeof VersionsSchema> = {};
  const found = await Promise.all(
    files.map(async (file): Promise<RuntimeCandidate | null> => {
      const stat = await fs.promises.stat(file).catch(() => null);
      if (!stat) return null;
      const hit = known[file];
      if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) {
        next[file] = hit;
        return { path: file, version: hit.version };
      }
      const version = await fileVersion(file);
      if (version) next[file] = { size: stat.size, mtimeMs: stat.mtimeMs, version };
      return { path: file, version };
    }),
  );
  if (JSON.stringify(next) !== JSON.stringify(known)) {
    // In place (a mapped folder refuses rename-over); a torn file reads as absent and is read again.
    await fs.promises.mkdir(path.dirname(cache.file), { recursive: true }).catch(() => undefined);
    await fs.promises.writeFile(cache.file, JSON.stringify(next)).catch(() => undefined);
  }
  return found.filter((c): c is RuntimeCandidate => c !== null && c.version !== '');
}

/**
 * A real installer (it writes to System32), so it runs on every boot at most once: when the runtime is missing, or when
 * the kept installer or an Unreal engine's is newer than the installed one (Unreal wants its own version). Installers
 * are only run when Microsoft's signature on them checks out. Resolves true when this call ran an installer.
 * Only the "Visual C++ runtime" step reports it (`summary`); PHP calls it again just to be sure and never upgrades.
 */
export async function setupVcRuntime(env: ToolEnv, summary = true): Promise<boolean> {
  if (dryRun) {
    log('(dry run) would install the Visual C++ runtime');
    return false;
  }
  const installed = await installedVersion();
  // Replacing a runtime that running sessions use is machine-wide: only a missing one is installed then.
  const upgrade = summary && !duringSession();
  if (installed !== null && !upgrade) {
    if (summary) env.summary.push('vc++ runtime: ' + installed.replace(/\.0+$/, ''));
    return false;
  }
  const kept = keptInstaller();
  const sources = new Map<string, string>([[kept, 'kept installer']]);
  if (installed === null && !exists(kept)) {
    log('Downloading the Visual C++ runtime (~25 MB once) ...');
    await downloadFile(VC_REDIST, kept);
  }
  if (upgrade) for (const [file, engine] of engineInstallers()) sources.set(file, engine);
  let candidates = await candidatesOf([...sources.keys()].filter((file) => exists(file)));
  // The newest installer whose signature checks out: one bad copy (half synced, corrupt) is skipped, not fatal.
  let pick = newestRuntime(installed, candidates);
  let unsigned = '';
  while (pick !== null && !(await signedByAsync(pick, SIGNERS.microsoft).catch(() => false))) {
    const why =
      'the Visual C++ runtime installer ' +
      path.basename(pick) +
      ' is not signed by Microsoft' +
      (pick === kept ? '; deleted it (it is downloaded again next boot)' : ' (' + sources.get(pick) + ')');
    warn(why);
    unsigned = why;
    // Only the kept copy is ours to delete; an engine's installer belongs to the PC.
    if (pick === kept) fs.rmSync(kept, { force: true });
    const bad = pick;
    candidates = candidates.filter((c) => c.path !== bad);
    pick = newestRuntime(installed, candidates);
  }
  let ran = false;
  if (pick !== null) {
    log('Installing the Visual C++ runtime from the ' + sources.get(pick) + ' ...');
    const code = await runInstaller(pick, ['/install', '/quiet', '/norestart']);
    if (!OK_EXIT_CODES.includes(code ?? -1) || !dllsPresent())
      throw new Error('the Visual C++ runtime installer failed (exit ' + code + ')');
    ran = true;
  } else if (installed === null) {
    throw new Error(unsigned || 'the Visual C++ runtime installer could not be found or read');
  }
  if (summary) {
    const now = (await installedVersion()) ?? installed ?? '';
    const shown = now.replace(/\.0+$/, '');
    env.summary.push(
      'vc++ runtime: ' + (shown || 'installed') + (ran ? ' (from ' + sources.get(pick!) + ')' : ' (up to date)'),
    );
  }
  return ran;
}

/** The folder name with the highest dotted version (`10.0.22621.0` over `10.0.19041.0`); null for an empty list. */
export function newestVersionDir(names: readonly string[]): string | null {
  const key = (n: string): number[] => n.split('.').map((p) => Number.parseInt(p, 10) || 0);
  let best: string | null = null;
  for (const name of names) {
    if (!/^\d+(\.\d+)*$/.test(name)) continue;
    if (best === null) best = name;
    else {
      const a = key(name);
      const b = key(best);
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const d = (a[i] ?? 0) - (b[i] ?? 0);
        if (d !== 0) {
          if (d > 0) best = name;
          break;
        }
      }
    }
  }
  return best;
}

function newestSubdir(dir: string): string | null {
  try {
    return newestVersionDir(fs.readdirSync(dir));
  } catch {
    return null; // folder missing
  }
}

/**
 * Debug programs (`/MDd`) import ucrtbased.dll and VCRUNTIME140D.dll, which Visual Studio's installer put on the
 * system. A Visual Studio put back from the data disk does not, so both folders go on PATH (nothing is copied).
 * `visualStudioDir` is the install folder (`...\Community`); the Windows SDK is beside it in the data disk copy, or at
 * its normal place for a fresh install.
 */
export function addDebugRuntime(env: ToolEnv, visualStudioDir: string): void {
  const found: string[] = [];
  const redist = path.join(visualStudioDir, 'VC', 'Redist', 'MSVC');
  const ver = newestSubdir(redist);
  const crt = ver && path.join(redist, ver, 'debug_nonredist', 'x64', 'Microsoft.VC143.DebugCRT');
  if (crt && exists(path.join(crt, 'vcruntime140d.dll'))) found.push(crt);
  const kits = [
    path.join(path.dirname(visualStudioDir), 'WindowsKits10'),
    path.join(visualStudioDir, 'Windows Kits', '10'), // the portable MSVC tree
    path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Windows Kits', '10'),
  ];
  for (const kit of kits) {
    const sdk = newestSubdir(path.join(kit, 'bin'));
    const ucrt = sdk && path.join(kit, 'bin', sdk, 'x64', 'ucrt');
    if (ucrt && exists(path.join(ucrt, 'ucrtbased.dll'))) {
      found.push(ucrt);
      break;
    }
  }
  if (found.length === 0) return;
  env.append.push(...found);
  env.summary.push(
    'MSVC debug runtime: on PATH (' +
      (found.length === 2 ? 'ucrtbased.dll, VCRUNTIME140D.dll' : path.basename(found[0]!)) +
      ')',
  );
}
