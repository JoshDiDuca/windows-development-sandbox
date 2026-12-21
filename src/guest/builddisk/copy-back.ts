// Copies the Binaries a build wrote on the build disk to the project's real Binaries folder on the share, so the PC's
// editor sees them (the owner's choice: "copy back after a build"). Rules:
//  - Newer wins: a share file that is newer than the disk's is never overwritten (the PC may have built it).
//  - A folder is one module set: its files are all copied or none are. If any file is still being written, or the share
//    file or the disk file is held open (a loaded DLL), the whole folder waits for a later pass. The manifests
//    (*.modules, *.target) go in last, so the editor never sees a manifest ahead of its DLLs.
//  - One file at a time, never half a file there: each goes to a temp name beside its target and is moved in. Our own
//    `.bdtmp-` and `.bdold-` names are swept at every pass (an old file left aside is put back when its target is
//    gone).
//  - Only changed files (size and time) are looked at; an in-memory memo spares the share a stat per file.
// It only adds and replaces: it never deletes anything of the owner's on the share.
// Pure of the guest runtime (the caller passes the log and the pool): the self-test imports it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface CopyBackOptions {
  /** A file written less than this long ago is still being written (a linker, a copy step): its folder waits. */
  readonly quietMs: number;
  /** Files looked at in one pass, and files copied in one pass. */
  readonly maxFiles: number;
  readonly maxCopies: number;
  /** Runs one file's copy (the guest's heavy pool); the default runs it at once. */
  readonly limit?: <T>(work: () => Promise<T>) => Promise<T>;
  readonly now?: () => number;
  /** Stops the pass between files (shutdown). */
  readonly stop?: () => boolean;
  /** Files already known to match the share (path -> "size:mtime"): kept between passes, spares share stats. */
  readonly memo?: Map<string, string>;
}

export interface CopyBackResult {
  readonly copied: number;
  /** Already on the share with the same size and time, or newer there (never overwritten). */
  readonly same: number;
  /** Written a moment ago, or changed while it was copied: its folder waits. */
  readonly fresh: number;
  /** Held open by a program (a loaded DLL, a running linker): its folder waits. */
  readonly busy: number;
  readonly failed: number;
  /** The share refused every write (a read-only project folder). */
  readonly denied: number;
  /** The pass stopped at a limit; the next one goes on. */
  readonly capped: boolean;
}

/** Same size and a time within the share's two-second resolution. */
export const SAME_TIME_MS = 2000;
const TEMP_MARK = '.bdtmp-';
const OLD_MARK = '.bdold-';
const MANIFEST = /\.(modules|target)$/i;

const tag = (): string => crypto.randomBytes(4).toString('hex');
const isOurs = (name: string): boolean => name.includes(TEMP_MARK) || name.includes(OLD_MARK);
const memoKey = (st: fs.Stats): string => st.size + ':' + Math.round(st.mtimeMs);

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
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT'; // sharing violation or access denied: someone has it
  }
}

const isDenied = (e: unknown): boolean =>
  ['EPERM', 'EACCES', 'EROFS'].includes((e as NodeJS.ErrnoException).code ?? '');

type Verdict = 'copied' | 'fresh' | 'busy' | 'failed' | 'denied';

/** Copies one file; the target is only ever replaced by a finished copy. */
async function copyOne(source: string, target: string, st: fs.Stats): Promise<Verdict> {
  const temp = target + TEMP_MARK + tag();
  try {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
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
      if (had) await fs.promises.rename(aside, target).catch(() => undefined); // the sweep puts it back next pass
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
      return 'failed';
    }
    // The old copy is garbage now: if it cannot go yet (still held), the copy still worked and the sweep removes it.
    if (had) await fs.promises.rm(aside, { force: true }).catch(() => undefined);
    return 'copied';
  } catch (e) {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined); // ours: never leave a half copy
    return isDenied(e) ? 'denied' : 'failed';
  }
}

/** Removes our leftover temp and aside names in one share folder; an aside file whose target is gone is put back. */
async function sweep(dir: string, names: readonly string[]): Promise<void> {
  const have = new Set(names.map((n) => n.toLowerCase()));
  for (const name of names) {
    const full = path.join(dir, name);
    const at = name.indexOf(OLD_MARK);
    if (at > 0 && !have.has(name.slice(0, at).toLowerCase())) {
      await fs.promises.rename(full, path.join(dir, name.slice(0, at))).catch(() => undefined);
    } else if (isOurs(name)) await fs.promises.rm(full, { force: true }).catch(() => undefined); // held: next pass
  }
}

interface Candidate {
  readonly source: string;
  readonly target: string;
  readonly st: fs.Stats;
}

/** One pass over `from` (the disk's Binaries folder) into `to` (the share's, by its real path). */
export async function copyBack(from: string, to: string, o: CopyBackOptions): Promise<CopyBackResult> {
  const now = o.now ?? Date.now;
  const limit = o.limit ?? (<T>(work: () => Promise<T>): Promise<T> => work());
  const memo = o.memo ?? new Map<string, string>();
  const r = { copied: 0, same: 0, fresh: 0, busy: 0, failed: 0, denied: 0, capped: false };
  let looked = 0;
  const walk = async (rel: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(path.join(from, rel), { withFileTypes: true });
    } catch {
      return; // the folder is not there (yet)
    }
    const here: fs.Dirent[] = [];
    for (const e of entries) {
      if (r.capped || o.stop?.()) return;
      // Links are never followed, and our own temp names are never copied.
      if (e.isDirectory()) await walk(rel ? path.join(rel, e.name) : e.name);
      else if (e.isFile() && !isOurs(e.name)) here.push(e);
    }
    if (!here.length) return;
    const targetDir = path.join(to, rel);
    let there: string[] | null = null;
    try {
      there = await fs.promises.readdir(targetDir);
    } catch {
      there = null; // not made yet
    }
    if (there) await sweep(targetDir, there);
    const wanted: Candidate[] = [];
    let waiting = false;
    for (const e of here) {
      if (++looked > o.maxFiles) {
        r.capped = true;
        return;
      }
      const source = path.join(from, rel, e.name);
      const target = path.join(targetDir, e.name);
      const st = await statOrNull(source);
      if (!st?.isFile()) continue;
      if (now() - st.mtimeMs < o.quietMs) {
        r.fresh++;
        waiting = true;
        continue;
      }
      if (memo.get(source) === memoKey(st)) {
        r.same++;
        continue;
      }
      const dest = await statOrNull(target);
      if (dest && !dest.isFile()) {
        r.failed++; // a folder or link where the file belongs: not ours to touch
        continue;
      }
      if (dest && dest.size === st.size && Math.abs(dest.mtimeMs - st.mtimeMs) <= SAME_TIME_MS) {
        memo.set(source, memoKey(st));
        r.same++;
        continue;
      }
      // Newer wins: the PC may have built this file since; the sandbox's older copy never replaces it.
      if (dest && st.mtimeMs <= dest.mtimeMs + SAME_TIME_MS) {
        r.same++;
        continue;
      }
      wanted.push({ source, target, st });
    }
    if (!wanted.length) return;
    // The folder is one set: when anything in it is being written or held, nothing in it is copied this time.
    if (waiting || r.capped) return;
    for (const c of wanted) {
      if ((await heldOpen(c.source)) || (await heldOpen(c.target))) {
        r.busy++;
        waiting = true;
      }
    }
    if (waiting) return;
    // A folder is never split; one folder alone may exceed the limit, the next folder waits for the next pass.
    if (r.copied > 0 && r.copied + wanted.length > o.maxCopies) {
      r.capped = true;
      return;
    }
    const ordered = [
      ...wanted.filter((c) => !MANIFEST.test(c.target)),
      ...wanted.filter((c) => MANIFEST.test(c.target)),
    ];
    let clean = true;
    for (const c of ordered) {
      if (o.stop?.()) return;
      // Manifests wait for everything before them; a file that did not go in leaves the manifest as it was.
      if (MANIFEST.test(c.target) && !clean) {
        r.busy++;
        continue;
      }
      const verdict = await limit(() => copyOne(c.source, c.target, c.st));
      if (verdict === 'copied') {
        r.copied++;
        memo.set(c.source, memoKey(c.st));
      } else {
        clean = false;
        r[verdict]++;
      }
    }
  };
  await walk('');
  return r;
}

/** The one log line of a pass; null when nothing happened worth a line. */
export function copyBackSummary(r: CopyBackResult, name: string): string | null {
  if (!r.copied && !r.busy && !r.failed && !r.denied) return null;
  const parts = [r.copied + ' copied', r.same + ' unchanged'];
  if (r.fresh) parts.push(r.fresh + ' still being written');
  if (r.busy) parts.push(r.busy + ' in use (their folder waits)');
  if (r.failed) parts.push(r.failed + ' failed');
  if (r.denied) parts.push(r.denied + ' refused');
  if (r.capped) parts.push('more next time');
  return 'Build disk: Binaries of ' + name + ' copied back to the project folder: ' + parts.join(', ');
}
