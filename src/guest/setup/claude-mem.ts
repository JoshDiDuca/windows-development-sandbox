import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { session, stateDir } from '../runtime/session.js';
import { dryRun, localDir } from '../runtime/paths.js';
import { log, notice, warn } from '../runtime/log.js';
import { robocopyAsync } from '../runtime/process.js';
import { problems } from '../runtime/problems.js';
import { heavy } from '../runtime/pools.js';
import { z } from 'zod';
import { errMsg } from '../../core/util/errors.js';
import { shouldSave, type SaveState } from './save-schedule.js';
import { snapshotDatabase } from './sqlite-snapshot.js';

/**
 * claude-mem keeps SQLite + a vector store. They run from the sandbox's own disk (SQLite and mapped folders do not
 * mix) and are mirrored to persistent storage, from where the host syncs them back to your PC.
 */
export const claudeMemPaths = {
  store: path.join(stateDir, 'claude-mem'),
  local: path.join(os.homedir(), '.claude-mem'),
};

const claudeMemEnabled = (): boolean => session.claudeProfile.syncClaudeMem && !dryRun;

/** Files the incremental mirror leaves alone on both sides: databases (saved one by one), transient and lock files. */
const SKIP_FILES = [
  '*.db',
  '*.db-wal',
  '*.db-shm',
  '*.sqlite',
  '*.sqlite-wal',
  '*.sqlite-shm',
  '*.sqlite3',
  '*.sqlite3-wal',
  '*.sqlite3-shm',
  '*-journal',
  '*.pid',
  '*.lock',
  '*.incoming*',
  '*.previous',
  '*.damaged-*',
  '*.corrupt-*',
  '*.part',
];
const DATABASE_FILE = /\.(db|sqlite3?)$/i;
const DATABASE_OR_WAL = /\.(db|sqlite3?)(-wal)?$/i;
const SQLITE_HEADER = 'SQLite format 3\0';
const MAX_BACKUPS = 3;
const BACKUP_EVERY_MS = 6 * 3600 * 1000;
const MIRROR_THREADS = 4;
const KEEP_DAMAGED = 2;
/** The store's database may not be more than this many times the new snapshot's: a fresh empty one must not win. */
const MAX_SHRINK = 4;
const STORE_DB = 'claude-mem.db';
const INCOMING = '.incoming';
const SIZE_MARK = '.incoming.size';
/**
 * Written to the sandbox's own disk (the daemon is another process and reads it) when this boot's restore finished,
 * also when there was no store to restore. Saves wait for it, so a restore that failed or never ran blocks them. It
 * holds which local database the restore left, so a later shrink of that same file (claude-mem's own cleanup) goes
 * through.
 */
const restoredFile = (): string => path.join(localDir, 'claude-mem-restored.json');

const RestoredSchema = z.object({ db: z.object({ birth: z.string(), ino: z.string() }).nullable() });
type Restored = z.infer<typeof RestoredSchema>;

/** Which file this is (birth time + file id): a database the worker made from scratch is a different one. */
async function fileIdentity(file: string): Promise<Restored['db']> {
  const st = await fs.promises.stat(file, { bigint: true }).catch(() => null);
  return st ? { birth: st.birthtimeNs.toString(), ino: st.ino.toString() } : null;
}

async function readRestored(): Promise<Restored | null> {
  try {
    return RestoredSchema.parse(JSON.parse(await fs.promises.readFile(restoredFile(), 'utf8')));
  } catch {
    return null; // not written yet, or unreadable: the restore did not finish, so nothing may be saved
  }
}

const existsAsync = (p: string): Promise<boolean> =>
  fs.promises.access(p).then(
    () => true,
    () => false,
  );

/** Every file under `dir` as a path relative to it (a missing folder: none). */
async function listFiles(dir: string, relative = ''): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(path.join(dir, relative), { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    const rel = path.join(relative, entry.name);
    if (entry.isDirectory()) found.push(...(await listFiles(dir, rel)));
    else if (entry.isFile()) found.push(rel);
  }
  return found;
}

/** A database file that starts like SQLite and is not empty (a missing one counts as fine: nothing to protect yet). */
async function looksLikeSqlite(file: string): Promise<boolean> {
  if (!(await existsAsync(file))) return true;
  const handle = await fs.promises.open(file, 'r');
  try {
    const head = Buffer.alloc(16);
    const { bytesRead } = await handle.read(head, 0, 16, 0);
    return bytesRead === 16 && head.toString('latin1') === SQLITE_HEADER;
  } finally {
    await handle.close();
  }
}

export async function restoreClaudeMem(): Promise<void> {
  if (!claudeMemEnabled()) return;
  await fs.promises.rm(restoredFile(), { force: true });
  try {
    await restoreStore();
    await fs.promises.mkdir(path.dirname(restoredFile()), { recursive: true });
    const db: Restored = { db: await fileIdentity(path.join(claudeMemPaths.local, STORE_DB)) };
    await fs.promises.writeFile(restoredFile(), JSON.stringify(db));
  } catch (e) {
    // A save over a store that could not be restored would replace the owner's data with a fresh database.
    warn('claude-mem: the restore failed, so nothing will be saved over the stored copy this session: ' + errMsg(e));
    throw e;
  }
}

async function restoreStore(): Promise<void> {
  const { store } = claudeMemPaths;
  // A save cut off between its two renames (see replaceFile) leaves only the aside copy: it is the newest data.
  const previous = store + '.previous';
  if (!(await existsAsync(store)) && (await existsAsync(previous))) await fs.promises.rename(previous, store);
  await clearSaveLeftovers(store);
  // A store that is gone or damaged: the newest backup that is a real database.
  const backups = store + '.backups';
  if (!(await looksLikeSqlite(path.join(store, STORE_DB))) || !(await existsAsync(store))) {
    let good: string | undefined;
    const names = (await existsAsync(backups)) ? await fs.promises.readdir(backups) : [];
    for (const b of names.sort().reverse()) {
      const db = path.join(backups, b, STORE_DB);
      if ((await existsAsync(db)) && (await looksLikeSqlite(db))) {
        good = b;
        break;
      }
    }
    if (good) {
      await restoreFromBackup(path.join(backups, good), store);
      warn(
        'claude-mem: the stored database was missing or damaged; restored the backup from ' +
          new Date(Number(good)).toISOString() +
          '.',
      );
    }
  }
  if (!(await existsAsync(store))) return;
  await setAsideCorrupt(store);
  await heavy.run(() => robocopyAsync(store, claudeMemPaths.local, { exclude: ['*.damaged-*', '*.corrupt-*'] }));
  log('claude-mem data restored from persistent storage.');
}

/**
 * Renames every side database of the store that is not SQLite (the vector store after a crash: all zeros) to
 * `<name>.corrupt-<ms>`, with its -wal and -shm, so the worker starts it afresh. Nothing is deleted. The main database
 * has its own recovery from the backups.
 */
async function setAsideCorrupt(store: string): Promise<void> {
  const stamp = Date.now();
  for (const rel of await listFiles(store)) {
    if (rel === STORE_DB || !DATABASE_FILE.test(rel)) continue;
    const file = path.join(store, rel);
    if (!(await fileSize(file)) || (await looksLikeSqlite(file))) continue;
    for (const part of [file, file + '-wal', file + '-shm'])
      if (await existsAsync(part)) await fs.promises.rename(part, part + '.corrupt-' + stamp);
    warn('claude-mem: ' + file + ' is damaged; it is kept as ' + path.basename(file) + '.corrupt-' + stamp + '.');
  }
}

/**
 * Puts a backup's databases into the store: the damaged database (and its -wal/-shm) is kept beside it as
 * `<name>.damaged-<ms>`, every other file of the store (the vector store, settings) stays.
 */
async function restoreFromBackup(backup: string, store: string): Promise<void> {
  await fs.promises.mkdir(store, { recursive: true });
  const stamp = Date.now();
  for (const name of [STORE_DB, STORE_DB + '-wal', STORE_DB + '-shm']) {
    const file = path.join(store, name);
    if (await existsAsync(file)) await fs.promises.rename(file, file + '.damaged-' + stamp);
  }
  const files = await listFiles(backup);
  for (const rel of files) {
    const target = path.join(store, rel);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    if (DATABASE_FILE.test(rel) && !files.includes(rel + '-wal')) {
      // A stale -wal beside a database that is not its own would be replayed into it.
      await fs.promises.rm(target + '-wal', { force: true });
      await fs.promises.rm(target + '-shm', { force: true });
    }
    await fs.promises.copyFile(path.join(backup, rel), target);
  }
  await pruneDamaged(store);
}

/** Keeps the newest 2 sets of `*.damaged-<ms>` files in the store and the newest 2 `.damaged-<ms>` folders. */
async function pruneDamaged(store: string): Promise<void> {
  const inStore = (await listFiles(store)).filter((f) => /\.damaged-\d+$/.test(f));
  const stamps = [...new Set(inStore.map((f) => f.slice(f.lastIndexOf('-') + 1)))].sort(
    (a, b) => Number(b) - Number(a),
  );
  const drop = new Set(stamps.slice(KEEP_DAMAGED));
  for (const rel of inStore)
    if (drop.has(rel.slice(rel.lastIndexOf('-') + 1))) await fs.promises.rm(path.join(store, rel), { force: true });
  // Folders an older version left beside the store (it renamed the whole store).
  const parent = path.dirname(store);
  const prefix = path.basename(store) + '.damaged-';
  const old = (await fs.promises.readdir(parent).catch(() => [] as string[]))
    .filter((n) => n.startsWith(prefix) && /^\d+$/.test(n.slice(prefix.length)))
    .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
  for (const name of old.slice(KEEP_DAMAGED))
    await fs.promises.rm(path.join(parent, name), { recursive: true, force: true });
}

/**
 * A save cut off while it replaced one database leaves `<name>.previous` (the newest data when `<name>` is missing) and
 * maybe `<name>.incoming`. A complete `.incoming` (its `.incoming.size` marker holds the finished size) is the
 * newest data of all and goes in; a half copy is deleted. The first goes back before that.
 */
async function clearSaveLeftovers(store: string): Promise<void> {
  const files = await listFiles(store);
  for (const rel of files.filter((f) => f.endsWith('.previous'))) {
    const file = path.join(store, rel);
    const original = file.slice(0, -'.previous'.length);
    if (await existsAsync(original)) await fs.promises.rm(file, { force: true });
    else await fs.promises.rename(file, original);
  }
  const incoming = files.filter((f) => f.endsWith(INCOMING)).map((f) => path.join(store, f.slice(0, -INCOMING.length)));
  // Databases first: a -wal only goes in beside the database it was copied with.
  const databases = incoming.filter((f) => DATABASE_FILE.test(f));
  for (const target of databases) {
    if (await stagedIsComplete(target, true)) {
      await fs.promises.rm(target + '-shm', { force: true });
      await fs.promises.rm(target + '-wal', { force: true });
      await swap(target);
      if (await stagedIsComplete(target + '-wal', false)) await swap(target + '-wal');
    }
  }
  for (const target of incoming) {
    await fs.promises.rm(target + INCOMING, { force: true });
    await fs.promises.rm(target + SIZE_MARK, { force: true });
  }
  for (const rel of files.filter((f) => f.endsWith(SIZE_MARK)))
    await fs.promises.rm(path.join(store, rel), { force: true });
}

/** Size + mtime of every SQLite database and -wal file under `dir`: when these have not moved, nothing was written. */
async function databaseFingerprint(dir: string): Promise<string> {
  const parts: string[] = [];
  for (const rel of await listFiles(dir)) {
    if (!DATABASE_OR_WAL.test(rel)) continue;
    try {
      const s = await fs.promises.stat(path.join(dir, rel));
      parts.push(path.join(dir, rel) + ':' + s.size + ':' + s.mtimeMs);
    } catch {
      // Gone since the listing (a database being replaced): left out, the next save looks again.
    }
  }
  return parts.sort().join('|');
}

/** The databases as of the last look / last save by this process (see save-schedule.ts). */
let state: SaveState = { saved: null, seen: null, savedAt: Date.now() };
let saidNoBackup = false;
let saidRestoreFailed = false;
/** Side databases already reported as unreadable (said once, not at every save). */
const saidDamaged = new Set<string>();

/**
 * The databases of `local` as a consistent set in `snap` (the sandbox's own disk): everything but the databases is
 * mirrored by robocopy; every SQLite database is written with SQLite's online backup, or copied with its -wal when this
 * Node has no backup API. Returns the files (relative) whose -wal was copied beside them.
 */
async function snapshotLocal(local: string, snap: string): Promise<Set<string>> {
  await heavy.run(() => robocopyAsync(local, snap, { mirror: true, exclude: SKIP_FILES, threads: MIRROR_THREADS }));
  const withWal = new Set<string>();
  for (const rel of (await listFiles(local)).filter((f) => DATABASE_FILE.test(f))) {
    const source = path.join(local, rel);
    const target = path.join(snap, rel);
    let taken: 'done' | 'unavailable';
    try {
      if (rel !== STORE_DB && !(await looksLikeSqlite(source))) throw new Error('it is not a SQLite database');
      taken = await snapshotDatabase(source, target);
    } catch (e) {
      if (rel === STORE_DB) throw e;
      // A damaged side database never holds back the others, and the stored copy of it stays as it is.
      for (const part of [target, target + '-wal', target + '-shm']) await fs.promises.rm(part, { force: true });
      if (!saidDamaged.has(rel) && (await fileSize(source)))
        warn('claude-mem: ' + source + ' is not saved, the stored copy is kept (' + errMsg(e) + ').');
      saidDamaged.add(rel);
      continue;
    }
    if (taken === 'done') {
      await fs.promises.rm(target + '-wal', { force: true });
      await fs.promises.rm(target + '-shm', { force: true });
      continue;
    }
    if (!saidNoBackup) log('claude-mem: this Node has no SQLite online backup; its databases are copied as files.');
    saidNoBackup = true;
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.copyFile(source, target);
    if (await existsAsync(source + '-wal')) {
      await fs.promises.copyFile(source + '-wal', target + '-wal');
      withWal.add(rel);
    } else await fs.promises.rm(target + '-wal', { force: true });
  }
  return withWal;
}

/** At most one backup per 6 hours of the store's current databases (only them), the newest 3 kept. */
async function backUpDatabases(store: string): Promise<void> {
  const dir = store + '.backups';
  const names = ((await existsAsync(dir)) ? await fs.promises.readdir(dir) : [])
    .filter((n) => /^\d{13}$/.test(n))
    .sort();
  if (Date.now() - Number(names[names.length - 1] ?? 0) < BACKUP_EVERY_MS) return;
  const databases = (await listFiles(store)).filter((f) => DATABASE_OR_WAL.test(f));
  if (!databases.length) return;
  const stamp = String(Date.now());
  for (const rel of databases) {
    const target = path.join(dir, stamp, rel);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.copyFile(path.join(store, rel), target);
  }
  for (const old of [...names, stamp].slice(0, -MAX_BACKUPS))
    await fs.promises.rm(path.join(dir, old), { recursive: true, force: true });
}

/** Copies `from` beside `to` as `to.incoming`; the size marker says the copy is complete (written last). */
async function stage(from: string, to: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  await fs.promises.rm(to + SIZE_MARK, { force: true });
  await fs.promises.copyFile(from, to + INCOMING);
  await fs.promises.writeFile(to + SIZE_MARK, String((await fs.promises.stat(to + INCOMING)).size));
}

/** `to.incoming` is a finished copy (the marker matches its size; a database also starts like SQLite). */
async function stagedIsComplete(to: string, database: boolean): Promise<boolean> {
  try {
    const marked = Number((await fs.promises.readFile(to + SIZE_MARK, 'utf8')).trim());
    const size = (await fs.promises.stat(to + INCOMING)).size;
    return size === marked && (!database || (size > 0 && (await looksLikeSqlite(to + INCOMING))));
  } catch {
    return false; // Not there: nothing staged, or cut off before the marker.
  }
}

/** Puts the staged copy in place: old aside, new in (two renames, so `to` is never torn or missing for long). */
async function swap(to: string): Promise<void> {
  const incoming = to + INCOMING;
  const previous = to + '.previous';
  await fs.promises.rm(previous, { force: true });
  const hadOld = await existsAsync(to);
  if (hadOld) await fs.promises.rename(to, previous);
  try {
    await fs.promises.rename(incoming, to);
  } catch (e) {
    if (hadOld) await fs.promises.rename(previous, to);
    throw e;
  }
  await fs.promises.rm(to + SIZE_MARK, { force: true });
  await fs.promises.rm(previous, { force: true });
}

/**
 * The databases of `snap` into the store one by one. The slow copy to the share comes first; only then the store's
 * old -wal goes (a stale -wal beside a new database would be replayed into it), so a kill during the copy loses
 * nothing. A kill after that is recovered from the complete `.incoming` (see clearSaveLeftovers). A database copied
 * with its -wal (no backup API) may, after a kill between its two renames, come back without the -wal (the old -wal
 * is removed first, so it is never replayed into the new database).
 */
async function storeDatabases(snap: string, store: string, withWal: ReadonlySet<string>): Promise<void> {
  for (const rel of (await listFiles(snap)).filter((f) => DATABASE_FILE.test(f))) {
    const target = path.join(store, rel);
    if (withWal.has(rel)) await stage(path.join(snap, rel + '-wal'), target + '-wal');
    await stage(path.join(snap, rel), target);
    // The store's old -wal goes before the new database is swapped in, whether or not a new one follows: a kill
    // between the swaps then leaves a database without a -wal, never the new database beside the old -wal.
    await fs.promises.rm(target + '-shm', { force: true });
    await fs.promises.rm(target + '-wal', { force: true });
    await swap(target);
    if (withWal.has(rel)) await swap(target + '-wal');
  }
}

/** Its entry in the problem list. */
const PROBLEM_ID = 'claude-mem';

async function saveNow(force: boolean): Promise<void> {
  const { store, local } = claudeMemPaths;
  if (!claudeMemEnabled() || !(await existsAsync(local))) return;
  const restored = await readRestored();
  if (!restored) {
    // Failed, never ran, or not finished: the worker may have started a fresh database that must not replace the store.
    if (!saidRestoreFailed)
      notice(
        'claude-mem: not saved, because this boot has not restored the stored copy (' +
          store +
          '). Your memory is kept as it was.',
      );
    saidRestoreFailed = true;
    return;
  }
  const fingerprint = await databaseFingerprint(local);
  const known: SaveState = (await existsAsync(store)) ? state : { ...state, saved: null };
  const save = shouldSave(known, fingerprint, Date.now(), force);
  state = { ...state, seen: fingerprint };
  if (!save) return;
  const snap = path.join(localDir, 'claude-mem-snapshot');
  const withWal = await snapshotLocal(local, snap);
  // A damaged copy (zero-filled after a crash, cut short) must never replace the store: that once destroyed the only
  // copy.
  if (!(await looksLikeSqlite(path.join(snap, 'claude-mem.db')))) {
    notice(
      'claude-mem: the local database does not look valid, so it was not saved over the stored copy (' + local + ').',
    );
    return;
  }
  const stored = await fileSize(path.join(store, STORE_DB));
  const fresh = await fileSize(path.join(snap, STORE_DB));
  if (stored > MAX_SHRINK * fresh && !(await isRestoredDatabase(path.join(local, STORE_DB), restored))) {
    // Only a database the worker made from scratch is refused: the restored one shrinking is claude-mem's own cleanup.
    notice(
      'claude-mem: the local database (' +
        fresh +
        ' bytes) is far smaller than the stored one (' +
        stored +
        ' bytes) and is not the one restored this boot, so it was not saved over it. Older copies are in ' +
        store +
        '.backups.',
    );
    state = { saved: fingerprint, seen: fingerprint, savedAt: Date.now() };
    return;
  }
  // Only changed files travel; robocopy leaves the excluded databases in the store alone.
  await heavy.run(() => robocopyAsync(snap, store, { mirror: true, exclude: SKIP_FILES, threads: MIRROR_THREADS }));
  await backUpDatabases(store);
  await storeDatabases(snap, store, withWal);
  state = { saved: fingerprint, seen: fingerprint, savedAt: Date.now() };
  // Only a save that reached the store solves it: a pass with nothing to save says nothing about saving.
  problems.succeeded(PROBLEM_ID);
}

async function isRestoredDatabase(file: string, restored: Restored): Promise<boolean> {
  const now = await fileIdentity(file);
  return !!now && !!restored.db && now.birth === restored.db.birth && now.ino === restored.db.ino;
}

async function fileSize(file: string): Promise<number> {
  return (await fs.promises.stat(file).catch(() => null))?.size ?? 0;
}

let running: Promise<void> | null = null;
let again = false;

/** Runs saves one at a time (a request that arrives meanwhile runs once more after it); never rejects. */
function startSave(force: boolean): Promise<void> {
  const work = (async (): Promise<void> => {
    let forced = force;
    do {
      again = false;
      try {
        await saveNow(forced);
      } catch (e) {
        problems.failed(PROBLEM_ID, 'Saving claude-mem', errMsg(e));
      }
      forced = false;
    } while (again);
  })();
  running = work.finally(() => {
    running = null;
  });
  return running;
}

/**
 * Copies the live claude-mem folder back to persistent storage without blocking (see save-schedule.ts for when): a
 * consistent snapshot on the sandbox's disk, then only what changed to the share. Fire and forget; never throws.
 */
export function saveClaudeMem(): void {
  if (running) {
    again = true;
    return;
  }
  void startSave(false);
}

/** Saves now whatever changed (session end, idle shutdown): waits for a running save first; never rejects. */
export async function flushClaudeMem(): Promise<void> {
  while (running) await running;
  await startSave(true);
}
