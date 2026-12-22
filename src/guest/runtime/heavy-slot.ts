// The heavy-I/O slots agents and `npm test` share: %TEMP%\wsbx-heavy-1.lock and -2.lock, each a folder made with plain
// mkdir (which fails when it exists) and an owner.json inside. The rules are scripts/test.mjs's, so both agree:
// a slot is stale when its owner's process is gone or it is older than 45 minutes; a hand-made one (no owner.json)
// when it is older than an hour.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { readValid } from '../../shared/io/json.js';
import { exists } from './fs.js';

const MINUTE = 60000;
const POLL_MS = 2000;
/** Set in everything started under a held slot: a nested taker (a build inside a build) goes straight ahead. */
export const HEAVY_SLOT_ENV = 'WSBX_HEAVY_SLOT';

const OwnerSchema = z.object({ pid: z.number().int().optional() });

export interface HeavySlot {
  /** The slot's folder (or the outer holder's, for a nested taker). */
  readonly dir: string;
  /** Gives the slot back (idempotent; a nested taker's release does nothing). */
  release(): Promise<void>;
}

const slotDirs = (base: string): string[] => [1, 2].map((n) => path.join(base, 'wsbx-heavy-' + n + '.lock'));

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function isStale(dir: string): Promise<boolean> {
  const stat = await fs.promises.stat(dir).catch(() => null);
  if (!stat) return false;
  const age = Date.now() - stat.mtimeMs;
  const owner = readValid(OwnerSchema, path.join(dir, 'owner.json'));
  if (!owner || owner.pid === undefined) return age > 60 * MINUTE;
  return !running(owner.pid) || age > 45 * MINUTE;
}

async function claim(dir: string, what: string): Promise<boolean> {
  try {
    await fs.promises.mkdir(dir);
  } catch {
    return false; // taken (or the folder cannot be made): not ours
  }
  const owner = { pid: process.pid, started: new Date().toISOString(), cwd: process.cwd(), tool: what };
  await fs.promises.writeFile(path.join(dir, 'owner.json'), JSON.stringify(owner)).catch(() => undefined); // a slot without a record is only called hand-made
  return true;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Takes a heavy slot, waiting up to `maxWaitMs` (0: one try), and null when none came free: the caller then skips its
 * work, it never runs without one. `base` is the folder that holds the slots (the temp folder; tests pass their own).
 */
export async function takeHeavySlot(
  what: string,
  maxWaitMs: number,
  base: string = os.tmpdir(),
): Promise<HeavySlot | null> {
  const outer = process.env[HEAVY_SLOT_ENV];
  if (outer && exists(outer)) return { dir: outer, release: () => Promise.resolve() };
  const dirs = slotDirs(base);
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    for (const dir of dirs) if (await claim(dir, what)) return held(dir);
    for (const dir of dirs) {
      if (!(await isStale(dir))) continue;
      await fs.promises.rm(dir, { recursive: true, force: true });
      if (await claim(dir, what)) return held(dir);
    }
    if (Date.now() + POLL_MS > deadline) return null;
    await sleep(POLL_MS);
  }
}

function held(dir: string): HeavySlot {
  let released = false;
  return {
    dir,
    async release(): Promise<void> {
      if (released) return;
      released = true;
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined); // a stale slot is taken over
    },
  };
}
