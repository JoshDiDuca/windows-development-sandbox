// The Visual C++ runtime (vcruntime140.dll & co.) that PHP, Unreal and other native tools need.
import fs from 'node:fs';
import path from 'node:path';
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
  if (exists(installer)) {
    if (Date.now() - fs.statSync(installer).mtimeMs < KEPT_MAX_AGE_MS) return;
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

/** An installer's ProductVersion, '' when it cannot be read. */
async function fileVersion(file: string): Promise<string> {
  return execOutputAsync(SYSTEM.powershell(), scriptArgs('get-file-version.ps1', ['-Path', file]), { timeout: 30000 });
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
  const candidates: RuntimeCandidate[] = (
    await Promise.all(
      [...sources.keys()]
        .filter((file) => exists(file))
        .map(async (file) => ({ path: file, version: await fileVersion(file) })),
    )
  ).filter((c) => c.version);
  const pick = newestRuntime(installed, candidates);
  let ran = false;
  if (pick !== null) {
    if (!(await signedByAsync(pick, SIGNERS.microsoft))) {
      // Only the kept copy is ours to delete; an engine's installer belongs to the PC.
      if (pick === kept) fs.rmSync(kept, { force: true });
      throw new Error(
        'the Visual C++ runtime installer ' +
          path.basename(pick) +
          ' is not signed by Microsoft' +
          (pick === kept ? '; deleted it (it is downloaded again next boot)' : ' (' + sources.get(pick) + ')'),
      );
    }
    log('Installing the Visual C++ runtime from the ' + sources.get(pick) + ' ...');
    const code = await runInstaller(pick, ['/install', '/quiet', '/norestart']);
    if (!OK_EXIT_CODES.includes(code ?? -1) || !dllsPresent())
      throw new Error('the Visual C++ runtime installer failed (exit ' + code + ')');
    ran = true;
  } else if (installed === null) {
    throw new Error('the Visual C++ runtime installer could not be found or read');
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
