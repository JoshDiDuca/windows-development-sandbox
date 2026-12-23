// A git that dies with the sandbox leaves an empty index.lock in the project, and every git command on this PC then
// fails until it is removed. After a sandbox that ended without a clean stop, such a lock is moved aside (never
// deleted) when all of this holds: it is empty, it was written while that sandbox ran, and no program has it open (a
// git that is writing it does). The names and folders are the sandbox's: no link is followed.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks, errMsg, isInsideOrEqual, isLink, safeText } from '../../core/util/index.js';
import { assertTestWritable } from '../../shared/test-guard.js';
import { plainGitDir } from './git-dirs.js';
import { otherGitDirs } from './nested-repos.js';

/** When the ended sandbox ran, by this PC's clock (ms). */
export interface Ran {
  readonly from: number;
  readonly to: number;
}

/**
 * libuv's UV_FS_O_EXLOCK, which fs.constants does not list: on Windows the file opens only when nobody has it open, and
 * nobody else can open it meanwhile.
 */
const EXCLUSIVE = 0x10000000;
const MAX_WORKTREES = 256;

/**
 * An empty file last written while the sandbox ran. The write time, not the creation time: Windows gives a new file the
 * creation time of one of the same name that was removed seconds before, and index.lock is made again and again.
 */
export function leftByRun(stat: Pick<fs.Stats, 'isFile' | 'size' | 'mtimeMs'>, ran: Ran): boolean {
  return stat.isFile() && stat.size === 0 && stat.mtimeMs >= ran.from && stat.mtimeMs <= ran.to;
}

/** The worktrees' own git folders of one git folder, read no further than the limit. */
function worktreeDirs(gitDir: string): string[] {
  const parent = path.join(gitDir, 'worktrees');
  if (isLink(parent)) return [];
  const found: string[] = [];
  let dir: fs.Dir | undefined;
  try {
    dir = fs.opendirSync(parent);
    for (let e = dir.readSync(); e && found.length < MAX_WORKTREES; e = dir.readSync())
      if (e.isDirectory()) found.push(path.join(parent, e.name));
  } catch {
    // No worktrees.
  } finally {
    dir?.closeSync();
  }
  return found;
}

/** Where git may keep an index.lock for a folder: its own repository, submodules, nested ones, and their worktrees. */
function lockPaths(folder: string): string[] {
  const main = plainGitDir(folder);
  return [...(main ? [main] : []), ...otherGitDirs(folder)]
    .flatMap((dir) => [dir, ...worktreeDirs(dir)])
    .map((dir) => path.join(dir, 'index.lock'));
}

/** Moves one lock aside; what there is to log, or null when it is not a stale one. */
function moveAside(anchor: string, lock: string, ran: Ran, now: Date): string | null {
  const seen = fs.lstatSync(lock, { throwIfNoEntry: false });
  if (!seen || !leftByRun(seen, ran)) return null;
  assertNoLinks(anchor, lock);
  let handle: number;
  try {
    handle = fs.openSync(lock, EXCLUSIVE);
  } catch (e) {
    return 'left ' + safeText(lock) + ' in place: it may be in use (' + safeText(errMsg(e)) + ')';
  }
  try {
    // Again through the handle: it may have been written to since.
    if (!leftByRun(fs.fstatSync(handle), ran)) return null;
  } finally {
    fs.closeSync(handle);
  }
  const aside = lock + '.stale-' + now.toISOString().replace(/[:.]/g, '-');
  if (fs.existsSync(aside)) return null;
  assertTestWritable(aside);
  fs.renameSync(lock, aside);
  return 'moved aside a stale git lock the ended sandbox left: ' + safeText(aside);
}

/**
 * Looks in every folder the sandbox could write. Only for a sandbox that is gone. Never throws: `note` gets a line for
 * each lock moved, and for each one that could not be.
 */
export function clearStaleLocks(
  folders: readonly string[],
  ran: Ran,
  note: (line: string) => void,
  now = new Date(),
): void {
  const done = new Set<string>();
  // Outermost first: a link is looked for from the outermost mapped folder down.
  const outermost = [...folders].sort((a, b) => a.length - b.length);
  for (const folder of folders) {
    try {
      const anchor = outermost.find((f) => isInsideOrEqual(f, folder)) ?? folder;
      for (const lock of lockPaths(folder)) {
        if (done.has(lock.toLowerCase())) continue;
        done.add(lock.toLowerCase());
        try {
          const line = moveAside(anchor, lock, ran, now);
          if (line) note(line);
        } catch (e) {
          note('could not move aside ' + safeText(lock) + ': ' + safeText(errMsg(e)));
        }
      }
    } catch (e) {
      note('could not look for stale git locks in ' + safeText(folder) + ': ' + safeText(errMsg(e)));
    }
  }
}
