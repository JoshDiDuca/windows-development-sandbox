// Keeps a cache folder under a size: deletes files not used for a long time, then the least recently used until it
// fits. Links are never followed (a link is not counted, not entered and not deleted), the walk is bounded in files and
// time, and every delete goes through safeRemove (nothing outside the folder, nothing protected). Used for the kept
// caches (Unreal's derived data cache, uv's package cache) and, for the clear-down, to empty one.
import fs from 'node:fs';
import path from 'node:path';
import { safeRemove } from './safe-remove.js';

export interface CacheFile {
  readonly path: string;
  readonly bytes: number;
  /** When it was last used: the later of its modified and access time. */
  readonly usedMs: number;
}

export interface CacheScan {
  readonly files: readonly CacheFile[];
  readonly bytes: number;
  /** False when the walk stopped at its limits: sizes are then a lower bound. */
  readonly complete: boolean;
}

export interface ScanLimits {
  readonly maxFiles?: number;
  readonly budgetMs?: number;
}

const DEFAULT_MAX_FILES = 1_000_000;
const DEFAULT_BUDGET_MS = 120_000;
const GB = 1024 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export const bytesOfGb = (gb: number): number => gb * GB;
export const msOfDays = (days: number): number => days * DAY_MS;

/** The files under `root` (links skipped), at most maxFiles, for at most budgetMs. A missing folder has none. */
export function scanCache(root: string, limits: ScanLimits = {}): CacheScan {
  const maxFiles = limits.maxFiles ?? DEFAULT_MAX_FILES;
  const deadline = Date.now() + (limits.budgetMs ?? DEFAULT_BUDGET_MS);
  const files: CacheFile[] = [];
  let bytes = 0;
  let complete = true;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    if (Date.now() > deadline || files.length >= maxFiles) {
      complete = false;
      break;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // Gone or unreadable: nothing to count there.
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      try {
        const s = fs.lstatSync(full);
        files.push({ path: full, bytes: s.size, usedMs: Math.max(s.mtimeMs, s.atimeMs) });
        bytes += s.size;
      } catch {
        // Deleted while scanning.
      }
    }
  }
  return { files, bytes, complete };
}

/** Pause after each folder in the async walk: kept caches sit on mapped folders, and a fast walk stalls them. */
const FOLDER_PAUSE_MS = 5;
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** scanCache without blocking the event loop, paced so a walk over a mapped folder never floods it (boot code). */
export async function scanCacheAsync(root: string, limits: ScanLimits = {}): Promise<CacheScan> {
  const maxFiles = limits.maxFiles ?? DEFAULT_MAX_FILES;
  const deadline = Date.now() + (limits.budgetMs ?? DEFAULT_BUDGET_MS);
  const files: CacheFile[] = [];
  let bytes = 0;
  let complete = true;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    if (Date.now() > deadline || files.length >= maxFiles) {
      complete = false;
      break;
    }
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // Gone or unreadable: nothing to count there.
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      try {
        const s = await fs.promises.lstat(full);
        files.push({ path: full, bytes: s.size, usedMs: Math.max(s.mtimeMs, s.atimeMs) });
        bytes += s.size;
      } catch {
        // Deleted while scanning.
      }
    }
    await pause(FOLDER_PAUSE_MS);
  }
  return { files, bytes, complete };
}

/** trimCache for boot code: async and paced (see scanCacheAsync); deletes one file at a time. */
export async function trimCacheAsync(
  root: string,
  limits: TrimLimits,
  scanLimits: ScanLimits = {},
): Promise<TrimResult> {
  const scan = await scanCacheAsync(root, scanLimits);
  let freed = 0;
  let removedFiles = 0;
  for (const f of planTrim(scan.files, limits)) {
    try {
      safeRemove(f.path, root);
      freed += f.bytes;
      removedFiles++;
    } catch {
      // In use or protected: it stays; the next trim tries again.
    }
    if (removedFiles % 200 === 0) await pause(FOLDER_PAUSE_MS);
  }
  return { beforeBytes: scan.bytes, afterBytes: scan.bytes - freed, removedFiles, complete: scan.complete };
}

/** Trims run at most this often (each walks the caches over the mapped folders). */
export const TRIM_EVERY_MS = 24 * 60 * 60 * 1000;

/** True when the stamp file says a trim ran less than TRIM_EVERY_MS ago (a missing or odd stamp: false). */
export function trimmedRecently(stamp: string, now: number): boolean {
  try {
    return now - fs.statSync(stamp).mtimeMs < TRIM_EVERY_MS;
  } catch {
    return false; // No stamp yet.
  }
}

export interface TrimLimits {
  readonly maxBytes: number;
  /** Files not used for this long go whatever the size. */
  readonly maxAgeMs: number;
  readonly now: number;
}

/** Which files to delete: the old ones, then the least recently used until the rest fits. Pure. */
export function planTrim(files: readonly CacheFile[], limits: TrimLimits): CacheFile[] {
  const remove: CacheFile[] = [];
  const kept: CacheFile[] = [];
  for (const f of files) (limits.now - f.usedMs > limits.maxAgeMs ? remove : kept).push(f);
  let total = kept.reduce((sum, f) => sum + f.bytes, 0);
  kept.sort((a, b) => a.usedMs - b.usedMs);
  for (const f of kept) {
    if (total <= limits.maxBytes) break;
    remove.push(f);
    total -= f.bytes;
  }
  return remove;
}

export interface TrimResult {
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly removedFiles: number;
  readonly complete: boolean;
}

/** Trims the cache under `root` to the limits (see planTrim); one file that cannot go never stops the rest. */
export function trimCache(root: string, limits: TrimLimits, scanLimits: ScanLimits = {}): TrimResult {
  const scan = scanCache(root, scanLimits);
  let freed = 0;
  let removedFiles = 0;
  for (const f of planTrim(scan.files, limits)) {
    try {
      safeRemove(f.path, root);
      freed += f.bytes;
      removedFiles++;
    } catch {
      // In use or protected: it stays; the next boot tries again.
    }
  }
  return { beforeBytes: scan.bytes, afterBytes: scan.bytes - freed, removedFiles, complete: scan.complete };
}

/** Deletes everything inside `root`, not the folder itself; a link inside is removed, never followed. */
export function emptyCache(root: string): { readonly freedBytes: number; readonly problems: number } {
  const before = scanCache(root).bytes;
  let problems = 0;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { freedBytes: 0, problems: 0 };
  }
  for (const e of entries) {
    try {
      safeRemove(path.join(root, e.name), root);
    } catch {
      problems++;
    }
  }
  return { freedBytes: Math.max(0, before - scanCache(root).bytes), problems };
}

/** "12.3 GB", "840 MB". */
export function gbText(bytes: number): string {
  return bytes >= GB ? (bytes / GB).toFixed(1) + ' GB' : Math.round(bytes / (1024 * 1024)) + ' MB';
}
