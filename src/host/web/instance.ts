// One web UI server per storage folder: it holds the `web` slot (host/helpers/slot.ts) from before it opens its port
// until its process ends, so a second one ends at once instead of staying behind without a port, and a server that does
// not answer is still known to be there.
import path from 'node:path';
import { packageVersion } from '../../core/package-info.js';
import { sleep } from '../../core/util/index.js';
import {
  endProcess,
  heldSlots,
  helperLine,
  helperRecord,
  processStartTicks,
  removeHelperRecord,
  slotName,
  takeSlot,
  type ProcessId,
} from '../helpers/index.js';
import type { WebControl } from './control.js';

const POLL_MS = 300;

const webLog = (storageRoot: string): string => path.join(storageRoot, 'logs', 'web-server.log');

export interface WebInstance {
  /** Why it ends, for the last line in its log. */
  reason: string;
}

/** Makes this process the web UI server, or null when another one is. Its log gets a line now and one at the end. */
export async function becomeWebServer(storageRoot: string): Promise<WebInstance | null> {
  const slot = await takeSlot(slotName('web', storageRoot));
  const self = 'process ' + process.pid + ', version ' + packageVersion();
  if (!slot) {
    helperLine(webLog(storageRoot), 'web UI not needed: ' + self + ': another one runs');
    return null;
  }
  const instance: WebInstance = { reason: 'an error nobody expected' };
  helperLine(webLog(storageRoot), 'web UI started: ' + self);
  process.once('exit', () => {
    helperLine(webLog(storageRoot), 'web UI ended: ' + self + ': ' + instance.reason);
    try {
      removeHelperRecord(storageRoot, slot.name);
    } catch {
      // The next one overwrites it.
    }
  });
  try {
    helperRecord(storageRoot, slot.name).write({
      pid: process.pid,
      start: processStartTicks(process.pid, storageRoot),
      version: packageVersion(),
      launch: '',
      since: new Date().toISOString(),
      data: '',
    });
  } catch {
    // Without a record it runs all the same; it only cannot be ended by a newer one when it hangs.
  }
  return instance;
}

/** A web UI server's process runs (it may be starting, busy or hanging). */
export function webServerHeld(storageRoot: string): boolean {
  return (heldSlots(slotName('web', storageRoot)) ?? []).length > 0;
}

/**
 * Stops the server that runs: it is asked, gets `waitMs`, and is then ended when its record proves which process it is.
 * True when none is left. The state file goes only then: it is the only way to reach a server that still runs.
 */
export async function stopWebServer(
  storageRoot: string,
  control: WebControl,
  waitMs: number,
  end: (id: ProcessId) => boolean = (id) => endProcess(id, storageRoot),
): Promise<boolean> {
  const { state } = await control.status();
  if (state) await control.stop(state);
  const gone = async (): Promise<boolean> => !webServerHeld(storageRoot) && !(await control.status()).running;
  let left = !(await gone());
  for (const started = Date.now(); left && Date.now() - started < waitMs; left = !(await gone())) await sleep(POLL_MS);
  if (left && webServerHeld(storageRoot)) {
    const was = helperRecord(storageRoot, slotName('web', storageRoot)).read();
    left = !(was && end(was)) || !(await gone());
  }
  if (!left) control.clear();
  return !left;
}
