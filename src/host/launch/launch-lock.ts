// One launch at a time: Windows runs one sandbox, and two launches would overwrite each other's records and delete each
// other's one-shot secrets. Two slots (host/helpers/slot.ts), so a launch that was killed never leaves a lock behind:
//  - `launch`, one per storage folder: also launches of two data folders wait for each other, or the record could name
//    a launch whose sandbox Windows refused;
//  - `data`, one per data folder: the background sync of the last sandbox takes it for its last work there.
import path from 'node:path';
import { fail } from '../../core/util/index.js';
import {
  endProcess,
  helperRecord,
  recordedSlots,
  setPart,
  slotName,
  waitForSlot,
  type ProcessId,
  type Slot,
} from '../helpers/index.js';

/** Another launch is asking or starting: wait this long before saying so. */
const LAUNCH_WAIT_MS = 15 * 1000;
/** The last sandbox's sync writes for seconds and ends itself after 3 minutes (sync/ownership.ts); then it hangs. */
const SYNC_WAIT_MS = 200 * 1000;
const NOTICE_AFTER_MS = 3 * 1000;

export function dataSlotName(storageRoot: string, dataPath: string): string {
  return slotName('data', storageRoot, setPart(dataPath));
}

export interface LaunchLockOptions {
  readonly launchWaitMs?: number;
  readonly syncWaitMs?: number;
  readonly say?: (line: string) => void;
  /** Ends the recorded process of a sync that hangs (tests put their own in). */
  readonly end?: (id: ProcessId) => boolean;
}

/** Takes both; the result lets go of them, and may be called twice. */
export async function acquireLaunchLock(
  storageRoot: string,
  dataPath: string,
  o: LaunchLockOptions = {},
): Promise<() => Promise<void>> {
  const launch = await waitForSlot(slotName('launch', storageRoot), o.launchWaitMs ?? LAUNCH_WAIT_MS);
  if (!launch)
    return fail(
      'Another launch is already starting a sandbox.',
      'Wait for it to finish (or answer its question), then run the command again.',
    );
  const data = await takeData(storageRoot, dataPath, o);
  if (!data) {
    await launch.release();
    return fail(
      "The last sandbox's background sync hangs and could not be ended.",
      'Its process is named in ' +
        path.join(storageRoot, 'logs', 'host-sync-' + path.basename(dataPath) + '.log') +
        ': end it in Task Manager, then run the command again.',
    );
  }
  return async () => {
    await Promise.all([data.release(), launch.release()]);
  };
}

/** No launch runs besides this one, so only the last sandbox's sync can have the data folder. */
async function takeData(storageRoot: string, dataPath: string, o: LaunchLockOptions): Promise<Slot | null> {
  const name = dataSlotName(storageRoot, dataPath);
  const waitMs = o.syncWaitMs ?? SYNC_WAIT_MS;
  const soon = await waitForSlot(name, Math.min(NOTICE_AFTER_MS, waitMs));
  if (soon) return soon;
  o.say?.("Waiting for the last sandbox's files to finish syncing ...");
  const slot = await waitForSlot(name, waitMs);
  if (slot) return slot;
  for (const sync of recordedSlots(storageRoot, slotName('watch', storageRoot, setPart(dataPath)))) {
    const was = helperRecord(storageRoot, sync).read();
    if (was) (o.end ?? ((id: ProcessId) => endProcess(id, storageRoot)))(was);
  }
  return waitForSlot(name, NOTICE_AFTER_MS);
}
