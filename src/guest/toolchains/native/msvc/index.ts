// MSVC (cl, link) and the Windows SDK without an installer (packages.ts), laid out like a Build Tools install with
// vcvars64.bat and a vswhere that points at it (environment.ts), so CMake, cargo (msvc host), node-gyp and vcvars-based
// scripts work. Use falls under the Visual Studio licence terms: it only installs with toolchains.msvc.acceptLicense.
import fs from 'node:fs';
import path from 'node:path';
import type { Toolchains } from '../../../../core/types.js';
import { writeJsonAtomic } from '../../../../shared/io/json.js';
import { safeRemove } from '../../../../shared/io/safe-remove.js';
import { dryRun } from '../../../runtime/paths.js';
import { exists } from '../../../runtime/fs.js';
import { log, warn } from '../../../runtime/log.js';
import { addDebugRuntime } from '../vcruntime.js';
import type { ToolEnv } from '../../tool-env.js';
import { installVswhere, removeTelemetry, vcvars, writeVcvars, type VcEnv } from './environment.js';
import { linkShimStep } from '../link-shim.js';
import { planDebugTopUp, TOPUP_REVISION } from './debug-topup.js';
import { installDebugRuntime, installPackages } from './packages.js';
import { hasCompiler, MARKER, readInstalled, ROOT } from './tree.js';

/** The vcvars environment of an installed tree (for steps that run before the agent's environment exists). */
export function installedMsvcEnv(): VcEnv | null {
  const done = readInstalled();
  return done && hasCompiler(done.msvc) ? vcvars(ROOT, done.msvc, done.sdk) : null;
}

/** Empties tools\msvc for a fresh install, keeping the manifest and the verified downloads of an earlier attempt. */
const clearTree = (): void => {
  if (!exists(ROOT)) return;
  for (const name of fs.readdirSync(ROOT).filter((n) => n !== '.manifest.json' && n !== '.download'))
    safeRemove(path.join(ROOT, name), ROOT);
};

const TOPUP_MARKER = path.join(ROOT, '.debug-topup.json');

function topUpFailedRevision(): number | null {
  try {
    const v = (JSON.parse(fs.readFileSync(TOPUP_MARKER, 'utf8')) as { failedRevision?: unknown }).failedRevision;
    return typeof v === 'number' ? v : null;
  } catch {
    return null; // no marker, or a torn one: no failure on record
  }
}

function hasFile(dir: string, file: string): boolean {
  try {
    return exists(path.join(dir, file));
  } catch {
    return false;
  }
}

/**
 * A tree installed before the debug runtime was part of it gets only that (a few MB) in the background: never awaited,
 * so boot does not wait. A failure is written down and tried again once per TOPUP_REVISION, not at every boot.
 */
function topUpDebugRuntime(config: Toolchains['msvc'], sdk: string): void {
  const redist = path.join(ROOT, 'VC', 'Redist', 'MSVC');
  let hasCrt = false;
  try {
    hasCrt = fs
      .readdirSync(redist)
      .some((v) =>
        hasFile(path.join(redist, v, 'debug_nonredist', 'x64', 'Microsoft.VC143.DebugCRT'), 'vcruntime140d.dll'),
      );
  } catch {
    /* no Redist folder: the CRT part is missing */
  }
  const hasUcrt = hasFile(path.join(ROOT, 'Windows Kits', '10', 'bin', sdk, 'x64', 'ucrt'), 'ucrtbased.dll');
  const plan = planDebugTopUp({ hasCrt, hasUcrt, failedRevision: topUpFailedRevision() });
  if (!plan) return;
  log('Adding the MSVC debug runtime to the installed tree in the background ...');
  installDebugRuntime(config, plan).then(
    () => log('MSVC debug runtime added; it is on PATH from the next start'),
    (e: unknown) => {
      warn(
        'MSVC debug runtime top-up failed (' +
          (e instanceof Error ? e.message : String(e)) +
          '); tried again after an update',
      );
      try {
        fs.writeFileSync(TOPUP_MARKER, JSON.stringify({ failedRevision: TOPUP_REVISION }));
      } catch {
        /* cannot record it: tried again next boot */
      }
    },
  );
}

export async function setupMsvc(env: ToolEnv, config: Toolchains['msvc']): Promise<void> {
  if (!config.acceptLicense) {
    throw new Error(
      'MSVC is installed only with toolchains.msvc.acceptLicense = true: its use is governed by the Visual Studio licence terms (https://visualstudio.microsoft.com/license-terms/), which need a Visual Studio licence',
    );
  }
  if (dryRun) {
    log('(dry run) would provision MSVC ' + config.msvcVersion + ' and Windows SDK ' + config.sdkVersion);
    return;
  }
  const want = config.msvcVersion + '/' + config.sdkVersion;
  let done = readInstalled();
  if (!done || done.want !== want || !hasCompiler(done.msvc)) {
    log('Installing MSVC and the Windows SDK (~1-2 GB, once; licence accepted in toolchains.msvc.acceptLicense) ...');
    clearTree();
    done = { ...(await installPackages(config)), want };
    // Written last and atomically: without it (an interrupted install) the next boot starts over.
    writeJsonAtomic(MARKER, done);
  }
  removeTelemetry(ROOT);
  const vc = vcvars(ROOT, done.msvc, done.sdk);
  writeVcvars(vc);
  await linkShimStep(env, ROOT);
  await installVswhere(done.msvc);
  Object.assign(env.vars, vc.vars);
  env.prepend.push(...vc.path);
  addDebugRuntime(env, ROOT);
  topUpDebugRuntime(config, done.sdk);
  env.summary.push('msvc: ' + done.msvc + ', Windows SDK ' + done.sdk + ' (cl, link; vcvars64.bat and vswhere work)');
}
