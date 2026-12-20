import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { session, stateDir } from '../runtime/session.js';
import { dryRun, localDir } from '../runtime/paths.js';
import { exists } from '../runtime/fs.js';
import { log, warn } from '../runtime/log.js';
import { robocopyAsync } from '../runtime/process.js';
import { heavy } from '../runtime/pools.js';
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
  '*.incoming',
  '*.previous',
];
const DATABASE_FILE = /\.(db|sqlite3?)$/i;
const DATABASE_OR_WAL = /\.(db|sqlite3?)(-wal)?$/i;
const SQLITE_HEADER = 'SQLite format 3\0';
const MAX_BACKUPS = 3;
const BACKUP_EVERY_MS = 6 * 3600 * 1000;
const MIRROR_THREADS = 4;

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
  // A save cut off between its two renames (see saveClaudeMem) leaves only the aside copy: it is the newest data.
  const previous = claudeMemPaths.store + '.previous';
  if (!exists(claudeMemPaths.store) && exists(previous)) fs.renameSync(previous, claudeMemPaths.store);
  await clearSaveLeftovers(claudeMemPaths.store);
  // A store that is gone or damaged: the newest backup that is a real database.
  const backups = claudeMemPaths.store + '.backups';
  if (!(await looksLikeSqlite(path.join(claudeMemPaths.store, 'claude-mem.db'))) || !exists(claudeMemPaths.store)) {
    let good: string | undefined;
    for (const b of (exists(backups) ? fs.readdirSync(backups) : []).sort().reverse()) {
      const db = path.join(backups, b, 'claude-mem.db');
      if (exists(db) && (await looksLikeSqlite(db))) {
        good = b;
        break;
      }
    }
    if (good) {
      if (exists(claudeMemPaths.store))
        fs.renameSync(claudeMemPaths.store, claudeMemPaths.store + '.damaged-' + Date.now());
      await fs.promises.cp(path.join(backups, good), claudeMemPaths.store, { recursive: true });
      warn(
        'claude-mem: the stored database was missing or damaged; restored the backup from ' +
          new Date(Number(good)).toISOString() +
          '.',
      );
    }
  }
  if (!exists(claudeMemPaths.store)) return;
  await heavy.run(() => robocopyAsync(claudeMemPaths.store, claudeMemPaths.local));
  log('claude-mem data restored from persistent storage.');
}

/**
 * A save cut off while it replaced one database leaves `<name>.previous` (the newest data when `<name>` is missing) and
 * maybe `<name>.incoming` (a half copy): the first goes back, the second is deleted.
 */
async function clearSaveLeftovers(store: string): Promise<void> {
  for (const rel of await listFiles(store)) {
    const file = path.join(store, rel);
    if (rel.endsWith('.incoming')) await fs.promises.rm(file, { force: true });
    else if (rel.endsWith('.previous')) {
      const original = file.slice(0, -'.previous'.length);
      if (await existsAsync(original)) await fs.promises.rm(file, { force: true });
      else await fs.promises.rename(file, original);
    }
  }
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
    if ((await snapshotDatabase(source, target)) === 'done') {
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

/** One file into the store without a window where it is torn or missing: copy beside it, old aside, new in. */
async function replaceFile(from: string, to: string): Promise<void> {
  const incoming = to + '.incoming';
  const previous = to + '.previous';
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  await fs.promises.copyFile(from, incoming);
  await fs.promises.rm(previous, { force: true });
  const hadOld = await existsAsync(to);
  if (hadOld) await fs.promises.rename(to, previous);
  try {
    await fs.promises.rename(incoming, to);
  } catch (e) {
    if (hadOld) await fs.promises.rename(previous, to);
    throw e;
  }
  await fs.promises.rm(previous, { force: true });
}

/** The databases of `snap` into the store one by one (a stale -wal beside a new database would be replayed into it). */
async function storeDatabases(snap: string, store: string, withWal: ReadonlySet<string>): Promise<void> {
  for (const rel of (await listFiles(snap)).filter((f) => DATABASE_FILE.test(f))) {
    const target = path.join(store, rel);
    if (!withWal.has(rel)) {
      await fs.promises.rm(target + '-wal', { force: true });
      await fs.promises.rm(target + '-shm', { force: true });
    }
    await replaceFile(path.join(snap, rel), target);
    if (withWal.has(rel)) await replaceFile(path.join(snap, rel + '-wal'), target + '-wal');
  }
}

async function saveNow(force: boolean): Promise<void> {
  const { store, local } = claudeMemPaths;
  if (!claudeMemEnabled() || !(await existsAsync(local))) return;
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
    warn(
      'claude-mem: the local database does not look valid, so it was not saved over the stored copy (' + local + ').',
    );
    return;
  }
  // Only changed files travel; robocopy leaves the excluded databases in the store alone.
  await heavy.run(() => robocopyAsync(snap, store, { mirror: true, exclude: SKIP_FILES, threads: MIRROR_THREADS }));
  await backUpDatabases(store);
  await storeDatabases(snap, store, withWal);
  state = { saved: fingerprint, seen: fingerprint, savedAt: Date.now() };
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
        warn('claude-mem save failed: ' + errMsg(e));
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
