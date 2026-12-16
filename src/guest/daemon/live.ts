// The daemon's live-folder handler with the real bind filter (BindMount.exe, compiled from sandbox\csharp each boot and
// run by path) and its state on the sandbox's own disk, in a folder only administrators and SYSTEM may use.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SYSTEM } from '../../shared/system.js';
import { ensureCompiled, ensureCompiledAsync } from '../runtime/csc.js';
import { execResultAsync } from '../runtime/process.js';
import { isWin, localDir, run, testMode } from '../runtime/paths.js';
import { session } from '../runtime/session.js';
import { warn } from '../runtime/log.js';
import { LiveFolderHandler, type BindPort } from './live-folders.js';

const BIND_TIMEOUT_MS = 30000;
/** A test (it names its own local folder) never touches C:\ProgramData of the machine it runs on. */
const testing = Boolean(process.env.AGENT_DAEMON_STATE_DIR || process.env.AGENT_LOCAL_DIR);
const stateDir =
  process.env.AGENT_DAEMON_STATE_DIR ??
  (process.env.AGENT_LOCAL_DIR
    ? path.join(localDir, 'daemon-state')
    : path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'AgentSandboxDaemon'));

function bindMount(args: string[]): number {
  const r = spawnSync(ensureCompiled('bindmount'), args, {
    windowsHide: true,
    timeout: BIND_TIMEOUT_MS,
    encoding: 'utf8',
  });
  return r.status ?? 1;
}

const realBind: BindPort = {
  map: (folder, share, readOnly) => bindMount(['map', folder, share, ...(readOnly ? [] : ['rw'])]),
  unmap: (folder) => bindMount(['unmap', folder]),
  mapped: (folder) => bindMount(['mapped', folder]),
};

/** The state folder, made administrator-only (inside a real sandbox; a test names its own temp folder). */
async function protectStateDir(): Promise<void> {
  fs.mkdirSync(stateDir, { recursive: true });
  if (!isWin || testMode || testing) return;
  await execResultAsync(
    SYSTEM.icacls(),
    [stateDir, '/inheritance:r', '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F'],
    { timeout: BIND_TIMEOUT_MS },
  );
}

let ready = false;
/** True once the daemon's start-up (state folder, helper, recorded mappings) is done: requests wait for it. */
export function liveFoldersReady(): boolean {
  return ready;
}

export const liveFolders = new LiveFolderHandler({
  run,
  stateFile: path.join(stateDir, 'live-folders.json'),
  launchId: session.launchId,
  bind: realBind,
  log: warn,
});

/** At daemon start: the folder protected, the boot's key taken in, the recorded mappings made again. */
export async function startLiveFolders(key: string | undefined): Promise<void> {
  try {
    await protectStateDir();
    if (key) liveFolders.setKey(key);
    // The helper is built here, in the background; the bind calls below and later ones find it ready.
    if (isWin && !testMode && !testing) await ensureCompiledAsync('bindmount').catch(() => undefined);
    const again = liveFolders.reapply();
    if (again) warn('Live folders: ' + again + ' shown again after the daemon restarted.');
  } finally {
    ready = true;
  }
}
