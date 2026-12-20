// Copies the Binaries a build wrote on the build disk to the project's real Binaries folder on the share, so the PC's
// editor sees them (the owner's choice: "copy back after a build"). One file at a time, never half a file there: each
// goes to a temp name beside its target and is moved in; a file that is still being written, or that something holds
// open, is left for the next pass. It only adds and replaces: it never deletes anything of the owner's on the share.
// Pure of the guest runtime (the caller passes the log and the pool): the self-test imports it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface CopyBackOptions {
  /** A file written less than this long ago is still being written (a linker, a copy step): left for the next pass. */
  readonly quietMs: number;
  /** Files looked at in one pass, and files copied in one pass. */
  readonly maxFiles: number;
  readonly maxCopies: number;
  /** Runs one file's copy (the guest's heavy pool); the default runs it at once. */
  readonly limit?: <T>(work: () => Promise<T>) => Promise<T>;
  readonly now?: () => number;
  /** Stops the pass between files (shutdown). */
  readonly stop?: () => boolean;
}

export interface CopyBackResult {
  readonly copied: number;
  /** Already on the share with the same size and time. */
  readonly same: number;
  /** Written a moment ago, or changed while it was copied. */
  readonly fresh: number;
  /** Held open by a program (a loaded DLL, a running linker), or the old file could not be moved aside. */
  readonly busy: number;
  readonly failed: number;
  /** The pass stopped at a limit; the next one goes on. */
  readonly capped: boolean;
}

/** Same size and a time within the share's two-second resolution. */
const SAME_TIME_MS = 2000;
const TEMP_MARK = '.bdtmp-';
const OLD_MARK = '.bdold-';

const tag = (): string => crypto.randomBytes(4).toString('hex');
const isOurs = (name: string): boolean => name.includes(TEMP_MARK) || name.includes(OLD_MARK);

async function statOrNull(file: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(file);
  } catch {
    return null; // not there (yet)
  }
}

/** Whether a program has the file open (a linker, a loaded DLL): Windows then refuses our own write open. */
async function heldOpen(file: string): Promise<boolean> {
  try {
    const handle = await fs.promises.open(file, 'r+');
    await handle.close();
    return false;
  } catch {
    return true; // sharing violation or access denied: someone has it
  }
}

type Verdict = 'copied' | 'fresh' | 'busy' | 'failed';

/** Copies one file; the target is only ever replaced by a finished copy. */
async function copyOne(source: string, target: string, st: fs.Stats): Promise<Verdict> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const temp = target + TEMP_MARK + tag();
  try {
    await fs.promises.copyFile(source, temp, fs.constants.COPYFILE_EXCL);
    const after = await statOrNull(source);
    if (!after || after.size !== st.size || after.mtimeMs !== st.mtimeMs) {
      await fs.promises.rm(temp, { force: true });
      return 'fresh';
    }
    await fs.promises.utimes(temp, st.atime, st.mtime);
    // The share refuses rename-over: the old file moves aside first and comes back if the new one cannot go in.
    const had = (await statOrNull(target)) !== null;
    const aside = target + OLD_MARK + tag();
    if (had) {
      try {
        await fs.promises.rename(target, aside);
      } catch {
        await fs.promises.rm(temp, { force: true });
        return 'busy'; // the PC's editor has the old file loaded
      }
    }
    try {
      await fs.promises.rename(temp, target);
    } catch {
      if (had) await fs.promises.rename(aside, target);
      await fs.promises.rm(temp, { force: true });
      return 'failed';
    }
    if (had) await fs.promises.rm(aside, { force: true });
    return 'copied';
  } catch {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined); // ours: never leave a half copy
    return 'failed';
  }
}

/** One pass over `from` (the disk's Binaries folder) into `to` (the share's, by its real path). */
export async function copyBack(from: string, to: string, o: CopyBackOptions): Promise<CopyBackResult> {
  const now = o.now ?? Date.now;
  const limit = o.limit ?? (<T>(work: () => Promise<T>): Promise<T> => work());
  const r = { copied: 0, same: 0, fresh: 0, busy: 0, failed: 0, capped: false };
  let looked = 0;
  const walk = async (rel: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(path.join(from, rel), { withFileTypes: true });
    } catch {
      return; // the folder is not there (yet)
    }
    for (const e of entries) {
      if (r.capped || o.stop?.()) return;
      const next = rel ? path.join(rel, e.name) : e.name;
      // Links are never followed, and our own temp names are never copied.
      if (e.isDirectory()) await walk(next);
      else if (e.isFile() && !isOurs(e.name)) {
        if (++looked > o.maxFiles || r.copied >= o.maxCopies) {
          r.capped = true;
          return;
        }
        const source = path.join(from, next);
        const target = path.join(to, next);
        const st = await statOrNull(source);
        if (!st?.isFile()) continue;
        if (now() - st.mtimeMs < o.quietMs) {
          r.fresh++;
          continue;
        }
        const there = await statOrNull(target);
        if (there && !there.isFile()) {
          r.failed++; // a folder or link where the file belongs: not ours to touch
          continue;
        }
        if (there && there.size === st.size && Math.abs(there.mtimeMs - st.mtimeMs) <= SAME_TIME_MS) {
          r.same++;
          continue;
        }
        if (await heldOpen(source)) {
          r.busy++;
          continue;
        }
        const verdict = await limit(() => copyOne(source, target, st));
        r[verdict === 'copied' ? 'copied' : verdict]++;
      }
    }
  };
  await walk('');
  return r;
}

/** The one log line of a pass; null when nothing happened worth a line. */
export function copyBackSummary(r: CopyBackResult, name: string): string | null {
  if (!r.copied && !r.busy && !r.failed) return null;
  const parts = [r.copied + ' copied', r.same + ' unchanged'];
  if (r.fresh) parts.push(r.fresh + ' still being written');
  if (r.busy) parts.push(r.busy + ' in use');
  if (r.failed) parts.push(r.failed + ' failed');
  if (r.capped) parts.push('more next time');
  return 'Build disk: Binaries of ' + name + ' copied back to the project folder: ' + parts.join(', ');
}
