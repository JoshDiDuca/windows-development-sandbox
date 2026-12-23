// Which virtual machine of this PC is our sandbox (pure). Windows' crash event and dump file only carry a VM's id, and
// nothing in the sandbox may be asked for it. This PC shows it when the sandbox starts: Windows names the process that
// holds a sandbox's memory vmmemSandbox (only one Windows Sandbox can run), starts one vmwp.exe for each VM, and makes
// each VM an empty <id>.dmp. One of each from the same moment belong together, once that moment is over and nothing
// else can still appear in it; anything else from then proves nothing.
import type { VmProcess } from './host-memory.js';

/** A dump file of the container service: the VM's id is its name, and it is made when that VM starts. */
export interface VmDumpFile {
  readonly vmId: string;
  readonly madeMs: number;
}

export interface VmFacts {
  /** When the launch began, and when it last asked Windows for a sandbox. */
  readonly launch: { readonly beganMs: number; readonly askedMs: number };
  /** Every VM process this PC has shown since the watch began, also those that have ended. */
  readonly seen: readonly VmProcess[];
  /** The last reading of the processes before the files were listed. */
  readonly beforeMs: number;
  readonly files: readonly VmDumpFile[];
  readonly listedMs: number;
  /** A reading after that. */
  readonly now: { readonly atMs: number; readonly processes: readonly VmProcess[] };
}

export interface SandboxVm {
  readonly vmId: string;
  /** Its vmwp.exe, which also writes its dump. */
  readonly workerPid: number;
  readonly startedMs: number;
}

export type VmProof = { readonly vm: SandboxVm } | { readonly why: string };

/** What belongs to one VM's start lies within this; another VM that starts within it makes the answer "unknown". */
const SAME_START_MS = 30 * 1000;
/** Windows starts the sandbox within this after the launch asked for it; a later one was opened by hand. */
const START_MS = 60 * 1000;
/** HostTools names this many VM processes at most: with a full list, one may be missing. */
export const FULL_LIST = 16;

const SANDBOX_MEMORY = /^vmmem(windows)?sandbox/i;
const WORKER = /^vmwp(\.exe)?$/i;
const ANOTHER = 'another virtual machine started at the same time';

const sameStart = (ms: number | undefined, startedMs: number): boolean =>
  ms !== undefined && Math.abs(ms - startedMs) <= SAME_START_MS;
const workersFrom = (seen: readonly VmProcess[], startedMs: number): VmProcess[] =>
  seen.filter((p) => WORKER.test(p.name) && sameStart(p.startedMs, startedMs));

export function proveSandboxVm({ launch, seen, beforeMs, files, listedMs, now }: VmFacts): VmProof {
  const memories = seen.filter((p) => SANDBOX_MEMORY.test(p.name));
  if (memories.length > 1) return { why: 'more than one Windows Sandbox has run since this launch' };
  const memory = memories[0];
  if (memory?.startedMs === undefined) return { why: 'this PC did not show a running Windows Sandbox' };
  const { startedMs } = memory;
  if (startedMs < launch.beganMs) return { why: 'the running Windows Sandbox is older than this launch' };
  if (startedMs > launch.askedMs + START_MS) return { why: 'the Windows Sandbox seen started long after this launch' };
  const windowEnd = startedMs + SAME_START_MS;
  if (beforeMs <= windowEnd || listedMs < beforeMs || now.atMs < listedMs)
    return { why: 'it ran too short to tell it from other virtual machines' };
  if (!now.processes.some((p) => p.pid === memory.pid && p.startedMs === startedMs))
    return { why: 'the Windows Sandbox of this launch had ended' };
  const workers = workersFrom(seen, startedMs);
  const made = files.filter((f) => sameStart(f.madeMs, startedMs));
  if (workers.length > 1 || made.length > 1) return { why: ANOTHER };
  if (!workers[0] || !made[0]) return { why: 'Windows made no dump file for it when it started, or it cannot be seen' };
  return { vm: { vmId: made[0].vmId, workerPid: workers[0].pid, startedMs } };
}

/** Why what was proven does not hold after all, or null. That its file or processes are gone says nothing: it ended. */
export function vmDoubt(vm: SandboxVm, seen: readonly VmProcess[], files: readonly VmDumpFile[]): string | null {
  const other =
    workersFrom(seen, vm.startedMs).some((p) => p.pid !== vm.workerPid) ||
    files.some((f) => sameStart(f.madeMs, vm.startedMs) && f.vmId !== vm.vmId);
  return other ? ANOTHER : null;
}
