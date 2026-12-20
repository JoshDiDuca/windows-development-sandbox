// The sandbox disk (C:) is small and cannot grow. Rust targets (C:\nvm\cargo-target) and MSBuild obj folders
// (C:\nvm\msbuild) live there, one folder per checkout: when C: runs low, whole old folders are deleted (a build makes
// them again). Never touches a folder used in the last 30 minutes, never follows a link, never blocks the daemon.
import fs from 'node:fs';
import path from 'node:path';
import { linkOnPath, removeRefusal } from '../../shared/io/safe-remove.js';
import { errMsg } from '../../core/util/errors.js';
import {
  pickTrim,
  TRIM_BELOW_BYTES,
  TRIM_MIN_AGE_MS,
  TRIM_TARGET_BYTES,
  type BuildFolder,
} from './build-trim-rules.js';
import { localDir } from '../runtime/paths.js';
import { log, warn } from '../runtime/log.js';

const GB = 1024 ** 3;
const CHECK_MS = 5 * 60 * 1000;
const NOTHING_LOG_MS = 60 * 60 * 1000;
const SIZE_BUDGET_MS = 60_000;

/** Looks only at the folder and its first level (cheap): when something in it last changed. */
async function newestOf(dir: string): Promise<number> {
  let newest = (await fs.promises.lstat(dir)).mtimeMs;
  for (const name of await fs.promises.readdir(dir)) {
    try {
      newest = Math.max(newest, (await fs.promises.lstat(path.join(dir, name))).mtimeMs);
    } catch {
      // Gone while we looked: a build is running in there, which is what the age check is for.
      newest = Date.now();
    }
  }
  return newest;
}

/** The size of a tree, links not followed and not counted; stops at the deadline (a lower bound then). */
async function sizeOf(root: string, deadline: number): Promise<number> {
  let bytes = 0;
  const stack = [root];
  while (stack.length && Date.now() < deadline) {
    const dir = stack.pop() as string;
    let names: fs.Dirent[];
    try {
      names = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // removed or unreadable meanwhile
    }
    for (const entry of names) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      try {
        bytes += (await fs.promises.lstat(full)).size;
      } catch {
        // deleted meanwhile
      }
    }
  }
  return bytes;
}

export class BuildTrim {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastNothingLog = 0;

  constructor(
    private readonly roots: readonly string[] = [path.join(localDir, 'cargo-target'), path.join(localDir, 'msbuild')],
    private readonly drive: string = (process.env.SystemDrive ?? 'C:') + '\\',
  ) {}

  /** Checks every 5 minutes for the rest of the sandbox's life. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), CHECK_MS);
    this.timer.unref();
  }

  private async freeBytes(): Promise<number> {
    const stat = await fs.promises.statfs(this.drive);
    return stat.bavail * stat.bsize;
  }

  /** One check; never throws and never overlaps itself. */
  async check(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const free = await this.freeBytes();
      if (free >= TRIM_BELOW_BYTES) return;
      const removed = await this.trim(TRIM_TARGET_BYTES - free);
      if (removed === 0 && Date.now() - this.lastNothingLog > NOTHING_LOG_MS) {
        this.lastNothingLog = Date.now();
        warn('C: is nearly full and no build folder can be removed');
      }
    } catch (e) {
      warn('build folder trimmer: ' + errMsg(e));
    } finally {
      this.busy = false;
    }
  }

  private async candidates(): Promise<(BuildFolder & { readonly root: string })[]> {
    const found: (BuildFolder & { readonly root: string })[] = [];
    const deadline = Date.now() + SIZE_BUDGET_MS;
    for (const root of this.roots) {
      let names: fs.Dirent[];
      try {
        names = await fs.promises.readdir(root, { withFileTypes: true });
      } catch {
        continue; // no builds yet
      }
      for (const entry of names) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const dir = path.join(root, entry.name);
        try {
          const newestMs = await newestOf(dir);
          if (Date.now() - newestMs < TRIM_MIN_AGE_MS) continue;
          found.push({ root, path: dir, newestMs, bytes: await sizeOf(dir, deadline) });
        } catch (e) {
          warn('build folder trimmer: ' + dir + ' skipped: ' + errMsg(e));
        }
      }
    }
    return found;
  }

  /** Deletes old folders until `needBytes` is covered; the number removed. */
  private async trim(needBytes: number): Promise<number> {
    const all = await this.candidates();
    const roots = new Map(all.map((c) => [c.path, c.root]));
    let removed = 0;
    for (const folder of pickTrim(all, Date.now(), needBytes)) {
      const root = roots.get(folder.path) as string;
      try {
        if (await this.remove(folder.path, root)) {
          removed++;
          log('C: is low: removed the build folder ' + folder.path + ' (' + (folder.bytes / GB).toFixed(1) + ' GB)');
        }
      } catch (e) {
        warn('build folder trimmer: ' + folder.path + ' not removed: ' + errMsg(e));
      }
    }
    return removed;
  }

  /** The checks of safeRemove, then an async delete (safeRemove itself would block the daemon on a big tree). */
  private async remove(dir: string, root: string): Promise<boolean> {
    const refusal = removeRefusal(dir, root) ?? linkOnPath(dir, root);
    if (refusal) throw new Error('refused: ' + refusal);
    if ((await fs.promises.lstat(dir)).isSymbolicLink()) return false;
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 2 });
    return !fs.existsSync(dir);
  }
}

export const buildTrim = new BuildTrim();
