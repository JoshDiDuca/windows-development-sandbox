// The sandbox disk (C:) is small and cannot grow. Rust targets (C:\nvm\cargo-target) and MSBuild obj folders
// (C:\nvm\msbuild) live there, one folder per checkout: when C: runs low, whole old folders are deleted (a build makes
// them again). Never touches a folder used in the last 30 minutes, never follows a link, never blocks the daemon.
import fs from 'node:fs';
import path from 'node:path';
import { linkOnPath, removeRefusal } from '../../shared/io/safe-remove.js';
import { errMsg } from '../../core/util/errors.js';
import { pickTrim, trimLimits, TRIM_MIN_AGE_MS, type BuildFolder } from './build-trim-rules.js';
import { BUILD_DISK } from '../builddisk/plan.js';
import { buildDiskMounted } from '../builddisk/status.js';
import { DISK_CARGO_TARGETS } from '../toolchains/native/cargo-config.js';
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

/** One volume with build folders: C: (Rust targets and MSBuild folders) or the build disk (its Rust targets). */
interface Volume {
  readonly roots: readonly string[];
  readonly drive: string;
  readonly onBuildDisk: boolean;
}

export class BuildTrim {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastNothingLog = 0;

  /** `volumes` is for tests; by default C: and, while it is mounted, the build disk against its own size. */
  constructor(private readonly volumes: (() => readonly Volume[]) | null = null) {}

  private currentVolumes(): readonly Volume[] {
    if (this.volumes) return this.volumes();
    const c: Volume = {
      roots: [path.join(localDir, 'cargo-target'), path.join(localDir, 'msbuild')],
      drive: (process.env.SystemDrive ?? 'C:') + '\\',
      onBuildDisk: false,
    };
    // Mounted by the boot; the folders are only listed and deleted, never created, so a stale status does no harm.
    return buildDiskMounted()
      ? [c, { roots: [DISK_CARGO_TARGETS], drive: BUILD_DISK.mount + '\\', onBuildDisk: true }]
      : [c];
  }

  /** Checks every 5 minutes for the rest of the sandbox's life. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), CHECK_MS);
    this.timer.unref();
  }

  private async space(drive: string): Promise<{ free: number; total: number }> {
    const stat = await fs.promises.statfs(drive);
    return { free: stat.bavail * stat.bsize, total: stat.blocks * stat.bsize };
  }

  /** One check; never throws and never overlaps itself. */
  async check(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const volume of this.currentVolumes()) await this.checkVolume(volume);
    } catch (e) {
      warn('build folder trimmer: ' + errMsg(e));
    } finally {
      this.busy = false;
    }
  }

  private async checkVolume(volume: Volume): Promise<void> {
    let space: { free: number; total: number };
    try {
      space = await this.space(volume.drive);
    } catch (e) {
      warn('build folder trimmer: ' + volume.drive + ' not read: ' + errMsg(e)); // e.g. the disk was just detached
      return;
    }
    const limits = trimLimits(space.total, volume.onBuildDisk);
    if (space.free >= limits.below) return;
    const name = volume.onBuildDisk ? 'The build disk' : 'C:';
    const removed = await this.trim(limits.target - space.free, volume);
    if (removed === 0 && Date.now() - this.lastNothingLog > NOTHING_LOG_MS) {
      this.lastNothingLog = Date.now();
      warn(name + ' is nearly full and no build folder can be removed');
    }
  }

  private async candidates(volume: Volume): Promise<(BuildFolder & { readonly root: string })[]> {
    const found: (BuildFolder & { readonly root: string })[] = [];
    const deadline = Date.now() + SIZE_BUDGET_MS;
    for (const root of volume.roots) {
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
  private async trim(needBytes: number, volume: Volume): Promise<number> {
    const all = await this.candidates(volume);
    const roots = new Map(all.map((c) => [c.path, c.root]));
    let removed = 0;
    for (const folder of pickTrim(all, Date.now(), needBytes)) {
      const root = roots.get(folder.path) as string;
      try {
        if (await this.remove(folder.path, root)) {
          removed++;
          log(
            (volume.onBuildDisk ? 'The build disk' : 'C:') +
              ' is low: removed the build folder ' +
              folder.path +
              ' (' +
              (folder.bytes / GB).toFixed(1) +
              ' GB)',
          );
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

export type { Volume };
export const buildTrim = new BuildTrim();
