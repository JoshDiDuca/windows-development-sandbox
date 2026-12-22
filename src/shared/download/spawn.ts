import os from 'node:os';
import { spawn, type SpawnOptions } from 'node:child_process';
import { programStarter } from './program-starter.js';
import type { ProgramRequest } from './program.js';

export interface SpawnAsyncOptions extends SpawnOptions {
  /** Below-normal priority for the program and what it starts: unpacking must not make the desktop sluggish. */
  readonly lowPriority?: boolean;
}

/** Lowers a process to below-normal priority; best effort (it may have ended already). */
export function lowerPriority(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    /* a normal priority only makes it a little slower to share the machine */
  }
}

/** What can be handed to another thread: null when the options need the caller's own console or objects. */
export function asProgram(file: string, args: readonly string[], options: SpawnOptions): ProgramRequest | null {
  const { cwd, env, timeout, windowsHide, stdio, ...other } = options;
  if (Object.keys(other).length || (stdio !== undefined && stdio !== 'ignore') || typeof cwd === 'object') return null;
  return {
    file,
    args,
    ...(cwd !== undefined ? { cwd } : {}),
    // process.env is not a plain object: it cannot be posted as it is.
    ...(env !== undefined ? { env: { ...env } } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(windowsHide !== undefined ? { windowsHide } : {}),
  };
}

/** Runs a program without blocking the event loop (parallel downloads keep going); resolves with its exit code. */
export function spawnAsync(file: string, args: string[], options: SpawnAsyncOptions = {}): Promise<number> {
  const { lowPriority, ...spawnOptions } = options;
  const starter = programStarter();
  const request = starter && asProgram(file, args, spawnOptions);
  if (starter && request) {
    const priority = lowPriority ? { priority: os.constants.priority.PRIORITY_BELOW_NORMAL } : {};
    return starter.run({ ...request, ...priority }).then((r) => {
      if (r.failed !== undefined) throw new Error(r.failed);
      return r.status;
    });
  }
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: 'ignore', windowsHide: true, ...spawnOptions });
    if (lowPriority) lowerPriority(child.pid);
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? -1));
  });
}
