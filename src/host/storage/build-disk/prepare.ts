// The PC's whole part in the build disk: make the folder, check it, and say whether the sandbox may get it. It looks
// at names, sizes and free space and deletes on request. It never attaches, mounts, opens or parses the image: the
// sandbox does all of that, so a crafted image can only ever be read by the sandbox that wrote it.
import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedMapping } from '../../../core/types.js';
import type { BuildDiskConfig } from '../../../core/schema/build-disk.js';
import { freeBytesAt } from '../../../core/disk.js';
import { assertNoLinks, errMsg, failWith } from '../../../core/util/index.js';
import { BUILD_DISK_FILE, BUILD_DISK_IMAGES_GUEST } from '../../../shared/paths/index.js';
import { safeRemove } from '../../../shared/io/safe-remove.js';
import { assertTestWritable } from '../../test-guard.js';
import { buildDiskPaths } from './layout.js';

const GIB = 1024 ** 3;

export interface BuildDiskPlan {
  /** The folder to map (read-write), or null: the sandbox starts without a build disk. */
  readonly mapping: ResolvedMapping | null;
  /** One short line for the launch notes (why there is no mapping, or a warning with one; null: nothing to say). */
  readonly note: string | null;
}

export interface BuildDiskProbes {
  /** Free bytes on the drive that holds `dir`; null when unknown (tests inject this). */
  freeBytes(dir: string): number | null;
}

export const REAL_PROBES: BuildDiskProbes = { freeBytes: (dir) => freeBytesAt(dir) };

/** The most the image file may be before the PC refuses to map it: its limit plus 1 % and 1 GiB of VHDX metadata. */
export function maxImageBytes(maxGb: number): number {
  return Math.floor(maxGb * GIB * 1.01) + GIB;
}

const FIX = 'Run: sandbox build-disk reset';

/** Why the folder cannot be mapped (null: it can). Only lstat, readdir and statfs: nothing is opened. */
function folderProblem(config: BuildDiskConfig, storageRoot: string, probes: BuildDiskProbes): string | null {
  const { folder } = buildDiskPaths(storageRoot);
  try {
    assertTestWritable(folder);
    if (!fs.existsSync(folder)) fs.mkdirSync(folder); // not recursive: the storage root must be there already
    assertNoLinks(storageRoot, folder);
    if (!fs.lstatSync(folder).isDirectory()) return 'the build disk folder is not a folder. ' + FIX;
    const names = fs.readdirSync(folder);
    for (const name of names) {
      if (name !== BUILD_DISK_FILE) return 'there are unexpected files in the build disk folder. ' + FIX;
      const stat = fs.lstatSync(path.join(folder, name));
      if (!stat.isFile() || stat.isSymbolicLink()) return 'the build disk file is not a plain file. ' + FIX;
      if (stat.size > maxImageBytes(config.maxGb))
        return 'the build disk file is bigger than its limit (' + config.maxGb + ' GB). ' + FIX;
    }
    const free = probes.freeBytes(folder);
    if (free === null) return "the free space of this PC's drive could not be read";
    if (free < config.minFreeGb * GIB)
      return (
        "this PC's drive has less than " +
        config.minFreeGb +
        ' GB free. Free some space, lower storage.buildDisk.minFreeGb, or move the storage root'
      );
    return null;
  } catch (e) {
    return errMsg(e);
  }
}

/** Free GB on the drive that holds the folder; null when it cannot be read. */
export function freeGbAt(dir: string): number | null {
  const bytes = freeBytesAt(dir);
  return bytes === null ? null : bytes / GIB;
}

/** The build disk for one launch: the mapping when every check passes, else no mapping and one note. */
export function prepareBuildDisk(
  config: BuildDiskConfig,
  storageRoot: string,
  probes: BuildDiskProbes = REAL_PROBES,
): BuildDiskPlan {
  if (!config.enabled) return { mapping: null, note: null };
  const problem = folderProblem(config, storageRoot, probes);
  if (problem) return { mapping: null, note: 'Build disk is off for this launch: ' + problem + '.' };
  // It maps, but the file only grows: a nearly full drive is said at every launch (the sandbox watches it too).
  const free = probes.freeBytes(buildDiskPaths(storageRoot).folder);
  const low = free !== null && free < (config.minFreeGb + 10) * GIB;
  return {
    mapping: { host: buildDiskPaths(storageRoot).folder, guest: BUILD_DISK_IMAGES_GUEST, readOnly: false },
    note: low
      ? "Build disk: this PC's drive has " +
        Math.floor(free / GIB) +
        ' GB free and the build disk file only grows. Free space, or run: sandbox build-disk reset'
      : null,
  };
}

/**
 * Deletes everything in the build disk folder (the image), only when no sandbox runs (the one place the PC deletes
 * the image; never because it is "in use"). Entries are removed without following links, and a link anywhere above
 * the folder refuses the whole thing.
 */
export function resetBuildDisk(storageRoot: string, sandboxRunning: () => boolean): { removed: number; bytes: number } {
  if (sandboxRunning())
    failWith('A sandbox is running.', 'Stop it first: it is using the build disk.', {
      op: 'sandbox.stop',
      label: 'Stop the sandbox',
      cli: 'sandbox stop',
    });
  const { folder } = buildDiskPaths(storageRoot);
  if (!fs.existsSync(folder)) return { removed: 0, bytes: 0 };
  assertNoLinks(storageRoot, folder);
  let removed = 0;
  let bytes = 0;
  for (const name of fs.readdirSync(folder)) {
    const entry = path.join(folder, name);
    const stat = fs.lstatSync(entry);
    if (stat.isFile()) bytes += stat.size;
    safeRemove(entry, storageRoot);
    removed++;
  }
  return { removed, bytes };
}

/** What the folder holds now, for `sandbox build-disk`: the image's size, or null when there is none. */
export function buildDiskImageBytes(storageRoot: string): number | null {
  const { image } = buildDiskPaths(storageRoot);
  try {
    const stat = fs.lstatSync(image);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}
