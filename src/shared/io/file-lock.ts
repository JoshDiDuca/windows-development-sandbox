// A lock file for one thing at a time (a launch, a settings save). The file holds the owner's pid and when it took the
// lock; a lock whose owner is gone (or older than `staleMs`, which also covers a reused pid) is taken over.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { assertTestWritable } from '../test-guard.js';
import { readValid } from './json.js';

const LockSchema = z.object({ pid: z.number().int(), at: z.number() });

export interface FileLockOptions {
  /** How long to wait for another holder before giving up (default 5 s). */
  readonly waitMs?: number;
  /** A lock older than this is taken over even when its pid is alive (default 30 min). */
  readonly staleMs?: number;
  /** Test hooks. */
  readonly now?: () => number;
  readonly isAlive?: (pid: number) => boolean;
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = the process exists but is someone else's.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const pause = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** Takes the lock (waiting up to `waitMs`); returns the release function, or null when someone else still holds it. */
export function acquireFileLock(file: string, options: FileLockOptions = {}): (() => void) | null {
  const { waitMs = 5000, staleMs = 30 * 60 * 1000, now = Date.now, isAlive = processAlive } = options;
  assertTestWritable(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const start = now();
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: now() }) + '\n', { flag: 'wx' });
      return () => {
        if (readValid(LockSchema, file)?.pid === process.pid) fs.rmSync(file, { force: true });
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const held = readValid(LockSchema, file);
    if (!held || !isAlive(held.pid) || now() - held.at > staleMs) {
      // Dead, unreadable or old: remove it and try again (of two that remove it, only one creates it).
      fs.rmSync(file, { force: true });
      continue;
    }
    if (now() - start >= waitMs) return null;
    pause(100);
  }
}

/** Runs `work` while holding the lock; `onBusy` builds the error when the lock cannot be had. */
export function withFileLock<T>(file: string, work: () => T, onBusy: () => Error, options?: FileLockOptions): T {
  const release = acquireFileLock(file, options);
  if (!release) throw onBusy();
  try {
    return work();
  } finally {
    release();
  }
}
