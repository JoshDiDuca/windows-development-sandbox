// One `git gc --auto` in one repo, as the daemon runs it. Pure (no session or log): the hooks rule is tested.
// gc --auto runs the repo's `pre-auto-gc` hook, and the sandbox's global core.hooksPath chains to the repo's own hooks,
// so hooks and fsmonitor are switched off: nothing from the share runs in the daemon. maintenance.auto=false is NOT
// set: it makes gc --auto do nothing at all.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { SYSTEM } from '../../shared/system.js';
import { exists } from '../runtime/fs.js';
import { execResultAsync } from '../runtime/process.js';
import { HEAVY_SLOT_ENV, takeHeavySlot } from '../runtime/heavy-slot.js';

const TASKKILL_MS = 15000;
const CONFIG_READ_MS = 5000;
/** git's own rule: a gc.pid younger than this belongs to a gc that may still run (here or on the PC). */
export const GC_PID_MAX_AGE_MS = 12 * 3600 * 1000;
/** Variables that would point git at other configuration, programs or repositories. */
const DROPPED_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_CONFIG_COUNT',
  'GIT_EXEC_PATH',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
] as const;

export type GcResult =
  'packed' | 'nothing to do' | 'stopped at the budget' | 'kept: the repo sets gc.recentObjectsHook';

export interface GcOptions {
  readonly repo: string;
  /** The real git.exe (absolute). */
  readonly git: string;
  readonly budgetMs: number;
  /** 0: one try, no waiting. */
  readonly slotWaitMs: number;
  /** Where the heavy slots live (default: the temp folder). */
  readonly slotBase?: string;
}

const noHooksDir = (): string => {
  const dir = path.join(os.tmpdir(), 'agent-sandbox', 'no-hooks');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

async function packListing(repo: string): Promise<string> {
  const names = await fs.promises.readdir(path.join(repo, '.git', 'objects', 'pack')).catch(() => [] as string[]);
  return names.sort().join('|');
}

/** True when this repo may be tidied now: a .git folder, no index.lock, and no gc.pid younger than 12 hours. */
async function tidyable(repo: string): Promise<boolean> {
  const stat = await fs.promises.stat(path.join(repo, '.git')).catch(() => null);
  if (!stat?.isDirectory()) return false; // a .git FILE is a worktree or submodule: its main repo is tidied itself
  if (exists(path.join(repo, '.git', 'index.lock'))) return false;
  const gcPid = await fs.promises.stat(path.join(repo, '.git', 'gc.pid')).catch(() => null);
  // An older one is left by a gc that was killed: git takes it over.
  return !gcPid || Date.now() - gcPid.mtimeMs > GC_PID_MAX_AGE_MS;
}

/** The environment git runs in here: nothing that points it at other configuration, programs or repositories. */
function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...extra };
  for (const name of DROPPED_ENV) delete env[name];
  return env;
}

/**
 * gc runs the command of `gc.recentObjectsHook` (inside pack-objects --cruft and prune), and `-c` can only add to that
 * list, never remove the repo's. Reading config runs no program: a repo that sets it is left alone.
 */
async function setsRecentObjectsHook(opts: GcOptions): Promise<boolean> {
  const read = await execResultAsync(opts.git, ['-C', opts.repo, 'config', '--get-all', 'gc.recentObjectsHook'], {
    env: cleanEnv(),
    timeout: CONFIG_READ_MS,
  });
  // 1: the key is not set. Anything printed, or any other status (an error, a timeout), keeps the repo out.
  return !(read.status === 1 && read.stdout.trim() === '');
}

/** Runs git with the budget and ends its whole tree past it; true when it ran to its end. */
function runGit(opts: GcOptions, slotDir: string): Promise<boolean> {
  const env = cleanEnv({ [HEAVY_SLOT_ENV]: slotDir });
  const args = [
    '-C',
    opts.repo,
    '-c',
    'core.hooksPath=' + noHooksDir(),
    '-c',
    'core.fsmonitor=false',
    '-c',
    'gc.autoDetach=false',
    '-c',
    'core.safecrlf=false',
    'gc',
    '--auto',
    '--quiet',
  ];
  const child = spawn(opts.git, args, { env, windowsHide: true, stdio: 'ignore' });
  if (child.pid) {
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      /* the process may already be gone; a normal priority is only slower for others */
    }
  }
  return new Promise<boolean>((resolve) => {
    let over = false;
    const timer = setTimeout(() => {
      over = true;
      // git's own children (pack-objects) go with it; the next gc cleans the temporary packs.
      if (child.pid)
        spawn(SYSTEM.taskkill(), ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' }).on(
          'error',
          () => undefined,
        );
      setTimeout(() => resolve(false), TASKKILL_MS).unref();
    }, opts.budgetMs);
    child.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once('close', () => {
      clearTimeout(timer);
      resolve(!over);
    });
  });
}

/** null when the repo was not touched (not tidyable, no slot); else what the gc did and how long it took. */
export async function gcAuto(opts: GcOptions): Promise<{ result: GcResult; seconds: string } | null> {
  if (!exists(opts.git) || !(await tidyable(opts.repo))) return null;
  if (await setsRecentObjectsHook(opts)) return { result: 'kept: the repo sets gc.recentObjectsHook', seconds: '0.0' };
  const slot = await takeHeavySlot('git gc --auto', opts.slotWaitMs, opts.slotBase);
  if (!slot) return null;
  try {
    const before = await packListing(opts.repo);
    const from = Date.now();
    const finished = await runGit(opts, slot.dir);
    const seconds = ((Date.now() - from) / 1000).toFixed(1);
    const result: GcResult = !finished
      ? 'stopped at the budget'
      : (await packListing(opts.repo)) === before
        ? 'nothing to do'
        : 'packed';
    return { result, seconds };
  } finally {
    await slot.release();
  }
}
