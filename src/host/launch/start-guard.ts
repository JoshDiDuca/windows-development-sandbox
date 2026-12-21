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

export type StartOutcome = 'up' | 'memory-failed' | 'unknown';

/** Waits until the sandbox of `launchId` reports itself, or Hyper-V logged a memory refusal since `since`. */
export async function watchStart(
  dataPath: string,
  storageRoot: string,
  launchId: string,
  since: Date,
): Promise<StartOutcome> {
  const run = new RunDir(dataPath);
  const deadline = Date.now() + WINDOW_MS;
  let nextEvents = 0;
  while (Date.now() < deadline) {
    if (run.readSandboxStatus()?.launchId === launchId) return 'up';
    if (Date.now() >= nextEvents) {
      nextEvents = Date.now() + EVENTS_EVERY_MS;
      if (isStartMemoryFailure(await readStopEventsAsync(since, storageRoot))) return 'memory-failed';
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
