// Which process is it really? A process id is reused, so it only counts together with the moment that process started.
import { spawnSync } from 'node:child_process';
import { captureOutput } from '../../core/util/index.js';
import { SYSTEM } from '../../shared/system.js';
import { hostToolsExe, nativeScript } from '../native.js';
import { refuseInSelfTest } from '../test-guard.js';

export interface ProcessId {
  readonly pid: number;
  /** When it started, as UTC ticks; '' when that is not known. */
  readonly start: string;
}

const TICKS = /^\d{1,20}$/;

const validPid = (pid: number): boolean => Number.isInteger(pid) && pid > 0;

/** The start time from HostTools (a few ms) when it is built; '' when it is not, cannot be built or answers badly. */
function startTicksFromHostTools(pid: number, storageRoot: string): string {
  try {
    const exe = hostToolsExe(storageRoot);
    if (!exe) return '';
    const out = captureOutput(exe, ['process-start', '--pid', String(pid)], { timeout: 5000 }).trim();
    return TICKS.test(out) ? out : '';
  } catch {
    // hostToolsExe refuses in the self-test and may fail to build: the PowerShell script answers instead.
    return '';
  }
}

/** When a process started, as UTC ticks (a string, too big for a JSON number), or '' when it is gone or unreadable. */
export function processStartTicks(pid: number, storageRoot?: string): string {
  if (!validPid(pid)) return '';
  const fast = storageRoot ? startTicksFromHostTools(pid, storageRoot) : '';
  if (fast !== '') return fast;
  const script = nativeScript('scripts/get-process-start.ps1', ['-ProcessId', String(pid)]);
  const out = captureOutput(SYSTEM.powershell(), script, { timeout: 20000 }).trim();
  return TICKS.test(out) ? out : '';
}

/** Signal 0 only asks whether the process exists. pid 0 would mean "my own process group", so it never counts. */
export function processExists(pid: number): boolean {
  if (!validPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** HostTools arguments that end a process only when it is the one that started then (checked on the same handle). */
export function processEndArgs(id: ProcessId): string[] | null {
  return validPid(id.pid) && TICKS.test(id.start)
    ? ['process-end', '--pid', String(id.pid), '--start', id.start]
    : null;
}

/** Ends exactly the process that was recorded. False: it is another one by now, or nothing here can prove it is ours. */
export function endProcess(id: ProcessId, storageRoot: string): boolean {
  refuseInSelfTest('end background programs');
  const args = processEndArgs(id);
  const exe = args ? hostToolsExe(storageRoot) : null;
  if (!args || !exe) return false;
  return spawnSync(exe, args, { windowsHide: true, timeout: 15000, stdio: 'ignore' }).status === 0;
}
