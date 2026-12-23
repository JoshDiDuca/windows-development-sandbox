// What this PC can really hand to a starting sandbox, read by native\scripts\launch-memory.ps1 (one async PowerShell
// run, never a blocking call). Before the sandbox is sized, a previous sandbox's VM that is still exiting is waited for
// (its memory comes back late), and the top programs by private bytes go to the host memory log.
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { isWin } from '../../core/util/index.js';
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
  /** A Windows Sandbox VM (vmmemSandbox or vmmemWindowsSandbox) still holds memory. */
  vmRunning: z.boolean(),
  /** How long the run waited for the VM of a closing sandbox. */
  waitedMs: z.number().int().nonnegative().max(600_000).catch(0),
  top: z
    .array(z.object({ name: z.string().max(128), mb: MB }))
    .max(10)
    .catch([]),
});
export type LaunchMemory = z.output<typeof LaunchMemorySchema>;

const TIMEOUT_MS = 15_000;
/** How long a sandbox that just closed is waited for to give its VM's memory back, and what "just" means. */
export const SETTLE_SECONDS = 30;
export const RECENT_CLOSE_MS = 2 * 60 * 1000;
const MAX_OUTPUT = 16384;

/** The parsed answer of launch-memory.ps1, or null (unreadable, nonsense; without memory numbers when -NoCim). */
export function parseLaunchMemory(text: string, requireMemory = true): LaunchMemory | null {
  try {
    const parsed = LaunchMemorySchema.safeParse(JSON.parse(text));
    return parsed.success && (!requireMemory || parsed.data.availableMb > 0) ? parsed.data : null;
  } catch {
    // Not JSON: the caller falls back to os.freemem().
    return null;
  }
}

export interface ReadOptions {
  readonly top?: number;
  /** Wait (inside the one PowerShell run) until a closing sandbox's VM is gone, at most this many seconds. */
  readonly settleSeconds?: number;
  /** Only the programs, not the memory numbers. */
  readonly noCim?: boolean;
}

/** Asks Windows without blocking, in ONE PowerShell run; null when it cannot be read (and always in the self-test). */
export function readLaunchMemoryAsync(options: ReadOptions = {}): Promise<LaunchMemory | null> {
  if (!isWin || selfTestRunning()) return Promise.resolve(null);
  const settle = Math.max(0, Math.min(120, Math.floor(options.settleSeconds ?? 0)));
  const args = ['-Top', String(options.top ?? 5)];
  if (settle > 0) args.push('-SettleSeconds', String(settle));
  if (options.noCim) args.push('-NoCim');
  return new Promise((resolve) => {
    try {
      const child = spawn(SYSTEM.powershell(), nativeScript('launch-memory.ps1', args), {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      child.stdout.on('data', (d: Buffer) => {
        if (out.length < MAX_OUTPUT) out = (out + d.toString('utf8')).slice(0, MAX_OUTPUT);
      });
      const timer = setTimeout(() => child.kill(), TIMEOUT_MS + settle * 1000);
      child.on('error', () => resolve(null));
      child.on('close', () => {
        clearTimeout(timer);
        resolve(parseLaunchMemory(out, !options.noCim));
      });
    } catch {
      // Could not start PowerShell: no reading this time.
      resolve(null);
    }
  });
}

/** Did the last sandbox end less than `windowMs` ago? (pure) Its VM may still be giving its memory back. */
export function closedRecently(
  life: { readonly lastSeen: string; readonly ended?: { readonly at: string } | undefined } | null,
  now: number,
  windowMs = RECENT_CLOSE_MS,
): boolean {
  if (!life) return false;
  const at = Date.parse(life.ended?.at ?? life.lastSeen);
  return Number.isFinite(at) && now - at >= 0 && now - at < windowMs;
}

/** Awaits `pending`; when it takes longer than `afterMs`, `notice` runs once (the "waiting ..." line). */
export async function awaitWithNotice<T>(pending: Promise<T>, notice: () => void, afterMs = 1500): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<'slow'>((resolve) => {
    timer = setTimeout(() => resolve('slow'), afterMs);
  });
  const first = await Promise.race([pending, slow]);
  clearTimeout(timer);
  if (first !== 'slow') return first;
  notice();
  return pending;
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
  awaitedMs: number | null = null,
): string {
  return (
    at.toISOString() +
    ' | ' +
    label +
    (askedMb === null ? '' : ' | sandbox asked ' + askedMb + ' MB') +
    ' | free ' +
    freeMb +
    ' MB' +
    (reading && reading.availableMb > 0
      ? ' (free+zero ' + reading.freeZeroMb + ', standby ' + reading.standbyMb + ')'
      : '') +
    (reading ? ' | waited for the old VM ' + reading.waitedMs + ' ms' : '') +
    (awaitedMs === null ? '' : ' | launch held up ' + awaitedMs + ' ms by the reading') +
    (reading?.top.length
      ? ' | top by private bytes: ' +
        reading.top
          .slice(0, 5)
          .map((p) => safeName(p.name) + ' ' + p.mb + ' MB')
          .join(', ')
      : '')
  );
}
