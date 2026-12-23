// Which virtual machine of this PC is our sandbox (pure). Windows' crash event and dump file only carry a VM's id, and
// nothing in the sandbox may be asked for it. This PC shows it when the sandbox starts: Windows names the process that
// holds a sandbox's memory vmmemSandbox (only one Windows Sandbox can run), starts one vmwp.exe for each VM, and makes
// each VM an empty <id>.dmp. One of each from the same moment belong together; anything else from then proves nothing.
import type { VmProcess } from './host-memory.js';

/** A dump file of the container service: the VM's id is its name, and it is made when that VM starts. */
export interface VmDumpFile {
  readonly vmId: string;
  readonly madeMs: number;
}

export interface VmFacts {
  /** When the launch began: a Windows Sandbox from before it is not ours. */
  readonly launchedMs: number;
  /** The VM processes of this PC, read after the files were listed. */
  readonly processes: readonly VmProcess[];
  readonly files: readonly VmDumpFile[];
}

export interface SandboxVm {
  readonly vmId: string;
  /** Its vmwp.exe, which also writes its dump. */
  readonly workerPid: number;
}

export type VmProof = { readonly vm: SandboxVm } | { readonly why: string };

/** What belongs to one VM's start lies within this; another VM that starts within it makes the answer "unknown". */
const SAME_START_MS = 30 * 1000;
/** HostTools names this many VM processes at most: with a full list, one may be missing. */
const FULL_LIST = 16;

const SANDBOX_MEMORY = /^vmmem(windows)?sandbox/i;
const WORKER = /^vmwp(\.exe)?$/i;

export function proveSandboxVm({ launchedMs, processes, files }: VmFacts): VmProof {
  if (processes.length >= FULL_LIST) return { why: 'too many virtual machines run on this PC to tell them apart' };
  const memories = processes.filter((p) => SANDBOX_MEMORY.test(p.name));
  const started = memories[0]?.startedMs;
  if (memories.length !== 1 || started === undefined)
    return { why: 'this PC did not show exactly one running Windows Sandbox' };
  if (started < launchedMs) return { why: 'the running Windows Sandbox is older than this launch' };
  const sameStart = (ms: number | undefined): boolean => ms !== undefined && Math.abs(ms - started) <= SAME_START_MS;
  const workers = processes.filter((p) => WORKER.test(p.name) && sameStart(p.startedMs));
  const made = files.filter((f) => sameStart(f.madeMs));
  if (workers.length > 1 || made.length > 1) return { why: 'another virtual machine started at the same time' };
  if (!workers[0] || !made[0]) return { why: 'Windows made no dump file for it when it started, or it cannot be seen' };
  return { vm: { vmId: made[0].vmId, workerPid: workers[0].pid } };
}
