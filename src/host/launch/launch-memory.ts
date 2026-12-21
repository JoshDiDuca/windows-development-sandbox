// What this PC can really hand to a starting sandbox, read by native\scripts\launch-memory.ps1 (one async PowerShell
// run, never a blocking call). Before the sandbox is sized, a previous sandbox's VM that is still exiting is waited for
// (its memory comes back late), and the top programs by private bytes go to the host memory log.
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { isWin, sleep } from '../../core/util/index.js';
import { SYSTEM } from '../../shared/system.js';
import { nativeScript } from '../native.js';
import { selfTestRunning } from '../test-guard.js';

const MB = z.number().int().nonnegative().max(16_000_000);
export const LaunchMemorySchema = z.object({
  /** The free and zero page lists. */
  freeZeroMb: MB,
  /** The cache Windows takes back when asked. */
  standbyMb: MB,
  /** Free + zero + standby: what a start can be given. */
  availableMb: MB,
  /** A Windows Sandbox VM (vmmemWindowsSandbox) still holds memory. */
  vmRunning: z.boolean(),
  top: z
    .array(z.object({ name: z.string().max(128), mb: MB }))
    .max(10)
    .catch([]),
});
export type LaunchMemory = z.output<typeof LaunchMemorySchema>;

const TIMEOUT_MS = 15_000;
/** How long a closing sandbox's VM is waited for, and how often it is looked at. */
export const SETTLE_BUDGET_MS = 30_000;
export const SETTLE_POLL_MS = 1_500;

/** The parsed answer of launch-memory.ps1, or null (unreadable, nonsense). */
export function parseLaunchMemory(text: string): LaunchMemory | null {
  try {
    const parsed = LaunchMemorySchema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.availableMb > 0 ? parsed.data : null;
  } catch {
    // Not JSON: the caller falls back to os.freemem().
    return null;
  }
}

/** Asks Windows without blocking; null when it cannot be read (and always during the self-test). */
export function readLaunchMemoryAsync(top = 5): Promise<LaunchMemory | null> {
  if (!isWin || selfTestRunning()) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const child = spawn(SYSTEM.powershell(), nativeScript('launch-memory.ps1', ['-Top', String(top)]), {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8').slice(0, 16384)));
      const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
      child.on('error', () => resolve(null));
      child.on('close', () => {
        clearTimeout(timer);
        resolve(parseLaunchMemory(out));
      });
    } catch {
      // Could not start PowerShell: no reading this time.
      resolve(null);
    }
  });
}

export interface SettleDeps {
  readonly read: () => Promise<LaunchMemory | null>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

/**
 * The memory reading to size the sandbox from. While the VM of a sandbox that just closed still holds memory, it waits
 * (at most `budgetMs`), then takes one more reading so the returned memory has come back. Null when Windows cannot be
 * asked: the caller uses os.freemem().
 */
export async function settleBeforeSizing(
  deps: SettleDeps = { read: readLaunchMemoryAsync, sleep, now: Date.now },
  budgetMs = SETTLE_BUDGET_MS,
  pollMs = SETTLE_POLL_MS,
): Promise<LaunchMemory | null> {
  const deadline = deps.now() + budgetMs;
  let waited = false;
  for (;;) {
    const reading = await deps.read();
    if (!reading) return null;
    if (!reading.vmRunning) {
      if (!waited) return reading;
      // The VM is gone; its memory is given back a moment later.
      await deps.sleep(pollMs);
      return (await deps.read()) ?? reading;
    }
    waited = true;
    if (deps.now() >= deadline) return reading;
    await deps.sleep(pollMs);
  }
}

/** The free memory (MB) to size from: Windows' own count when it answered, else os.freemem() (pure). */
export function measuredFreeMb(reading: LaunchMemory | null, osFreeMb: number): number {
  return reading ? reading.availableMb : osFreeMb;
}

const safeName = (name: string): string => name.replace(/[^\w.\- ]/g, '?').slice(0, 32);

/** One line for the host memory log at launch and at low memory: bounded, one line, no guest text. */
export function launchMemoryLine(
  label: string,
  askedMb: number | null,
  reading: LaunchMemory | null,
  freeMb: number,
  at: Date = new Date(),
): string {
  return (
    at.toISOString() +
    ' | ' +
    label +
    (askedMb === null ? '' : ' | sandbox asked ' + askedMb + ' MB') +
    ' | free ' +
    freeMb +
    ' MB' +
    (reading ? ' (free+zero ' + reading.freeZeroMb + ', standby ' + reading.standbyMb + ')' : '') +
    (reading?.top.length
      ? ' | top by private bytes: ' +
        reading.top
          .slice(0, 5)
          .map((p) => safeName(p.name) + ' ' + p.mb + ' MB')
          .join(', ')
      : '')
  );
}
