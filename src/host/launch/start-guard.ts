// After a vGPU sandbox was started: did it come up, or did Windows refuse its memory ("not enough resources")? The
// first sign of life is the sandbox's own status file for this launch; the refusal is a Hyper-V event (start-retry).
import { RunDir } from '../../shared/channel/index.js';
import { sleep } from '../../core/util/index.js';
import { readStopEvents } from '../life/index.js';
import { LEFTOVER_IMAGES } from '../health/index.js';
import { endSandboxPrograms } from '../sandbox/index.js';
import { listProcesses } from '../sharing/index.js';
import { isStartMemoryFailure } from './start-retry.js';

const WINDOW_MS = 120_000;
const POLL_MS = 4_000;
const EVENTS_EVERY_MS = 8_000;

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
      if (readStopEvents(since, storageRoot).some(isStartMemoryFailure)) return 'memory-failed';
    }
    await sleep(POLL_MS);
  }
  return 'unknown';
}

/** Ends the Windows Sandbox programs of a start that failed, so the next start is not refused as "already running". */
export function closeFailedStart(): void {
  const images: readonly string[] = LEFTOVER_IMAGES;
  const pids = listProcesses()
    .filter((row) => images.includes(row.image.toLowerCase()))
    .map((row) => row.pid);
  endSandboxPrograms(pids);
}
