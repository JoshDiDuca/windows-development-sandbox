// After a vGPU sandbox was started: did it come up, or did Windows refuse its memory ("not enough resources")? The
// first sign of life is the sandbox's own status file for this launch; the refusal is a Hyper-V event (start-retry).
import { RunDir } from '../../shared/channel/index.js';
import { fail, sleep } from '../../core/util/index.js';
import { readStopEventsAsync } from '../life/index.js';
import { LEFTOVER_IMAGES } from '../health/index.js';
import { endSandboxPrograms, forgetTasklist, readTasklistAsync } from '../sandbox/index.js';
import { listProcesses, parseTasklist } from '../sharing/index.js';
import { isStartMemoryFailure } from './start-retry.js';

/** Windows logs the refusal within seconds of the start, so there is no need to watch longer than this. */
const WINDOW_MS = 45_000;
const POLL_MS = 2_000;
const EVENTS_EVERY_MS = 6_000;
const CLOSE_WAIT_MS = 20_000;
const CLOSE_POLL_MS = 500;
const VM_WAIT_MS = 5_000;
/** A refusal is judged this long after the start at the earliest: our VM's memory process exists by then. */
export const VERDICT_AFTER_MS = 12_000;

export type StartOutcome = 'up' | 'memory-failed' | 'unknown';

/**
 * What a memory refusal in the event log means for this start (pure). The event does not say whose VM it was (WSL or
 * Docker log the same ids), so it only counts when no Windows Sandbox VM holds memory once ours has had time to
 * appear. `vmAlive` null: the processes could not be listed. Null answer: keep watching.
 */
export function refusalVerdict(
  refused: boolean,
  vmAlive: boolean | null,
  sinceStartMs: number,
): 'memory-failed' | null {
  return refused && vmAlive === false && sinceStartMs >= VERDICT_AFTER_MS ? 'memory-failed' : null;
}

/** Whether a Windows Sandbox VM holds memory in this `tasklist` output; null when it lists nothing (pure). */
export function vmAliveIn(tasklist: string): boolean | null {
  const rows = parseTasklist(tasklist);
  return rows.length ? rows.some((row) => isVmMemory(row.image)) : null;
}

/**
 * Waits until the sandbox of `launchId` reports itself, or Hyper-V logged a memory refusal since `since` (when the
 * start began) and no sandbox VM is left. A sandbox that reported, or whose VM is alive, is never called failed.
 */
export async function watchStart(
  dataPath: string,
  storageRoot: string,
  launchId: string,
  since: Date,
): Promise<StartOutcome> {
  const run = new RunDir(dataPath);
  const deadline = Date.now() + WINDOW_MS;
  const up = (): boolean => run.readSandboxStatus()?.launchId === launchId;
  let nextEvents = 0;
  let refused = false;
  while (Date.now() < deadline) {
    if (up()) return 'up';
    if (!refused && Date.now() >= nextEvents) {
      nextEvents = Date.now() + EVENTS_EVERY_MS;
      refused = isStartMemoryFailure(await readStopEventsAsync(since, storageRoot));
    }
    const sinceStart = Date.now() - since.getTime();
    if (refused && sinceStart >= VERDICT_AFTER_MS) {
      forgetTasklist();
      const verdict = refusalVerdict(refused, vmAliveIn(await readTasklistAsync()), sinceStart);
      if (verdict && !up()) return verdict;
    }
    await sleep(POLL_MS);
  }
  return 'unknown';
}

const isLeftover = (image: string): boolean => (LEFTOVER_IMAGES as readonly string[]).includes(image.toLowerCase());
const isVmMemory = (image: string): boolean => image.toLowerCase().startsWith('vmmemwindowssandbox');

/** Ends the Windows Sandbox programs of a failed start and waits until they (and the VM's memory) are gone. */
export async function closeFailedStart(): Promise<void> {
  endSandboxPrograms(
    listProcesses()
      .filter((row) => isLeftover(row.image))
      .map((row) => row.pid),
  );
  const programsDeadline = Date.now() + CLOSE_WAIT_MS;
  const vmDeadline = Date.now() + VM_WAIT_MS;
  let programsGone = false;
  for (;;) {
    forgetTasklist();
    const rows = parseTasklist(await readTasklistAsync());
    programsGone = !rows.some((row) => isLeftover(row.image));
    const vmGone = !rows.some((row) => isVmMemory(row.image)) || Date.now() >= vmDeadline;
    if (programsGone && vmGone) return;
    if (Date.now() >= programsDeadline) break;
    await sleep(CLOSE_POLL_MS);
  }
  if (!programsGone)
    fail('The failed start did not close.', 'Close Windows Sandbox (sandbox cleanup) and run the command again.');
}
