// claude-mem data (~/.claude-mem) between this PC and the sandbox's persistent store.
//
// IN (this PC -> sandbox): the whole folder is mirrored; nothing flows to your PC in that direction. OUT (sandbox ->
// this PC), only with claudeProfile.syncClaudeMemBack: ONLY the SQLite database files come back. Never settings, never
// the Chroma vector store: Chroma keeps Python pickle files, and a crafted pickle runs code when loaded, so copying it
// back would let a compromised sandbox execute code on your PC. claude-mem rebuilds its vector index from the database
// by itself.
import fs from 'node:fs';
import path from 'node:path';
import _ from 'lodash';
import { dirExists, homeDir, isLink } from '../core/util/index.js';
import { safeRemove } from '../shared/io/index.js';
import { assertTestWritable } from '../host/test-guard.js';
import type { SyncState } from './sync-state.js';

// Never in: its settings (provider API keys), .env files and backups; nor run-time files that mean nothing elsewhere.
const SKIP_IN =
  /(^logs$|^backups?$|^settings\.json$|^\.env|\.pid$|\.port$|\.lock$|^worker.*\.json$|\.incoming$|\.conflict-\d+$)/i;
/** The only files that may come back from the sandbox. */
const DATABASE = /^claude-mem\.db(-wal|-shm)?$/i;
/** What is taken from the sandbox's store: never the `-shm` index, which SQLite rebuilds. */
const COPY_OUT = /^claude-mem\.db(-wal)?$/i;
const MAX_DB_BYTES = 2 * 1024 * 1024 * 1024;

export type MemResult = 'none' | 'copied-in' | 'copied-out' | 'unchanged' | 'conflict';

export function hostClaudeMemDir(): string {
  return process.env.CLAUDE_MEM_DATA_DIR ?? path.join(homeDir(), '.claude-mem');
}

/** Plain database files at the top of a claude-mem folder (links and anything else are ignored). */
const databaseFiles = (dir: string): string[] =>
  dirExists(dir) && !isLink(dir)
    ? fs.readdirSync(dir).filter((f) => DATABASE.test(f) && fs.lstatSync(path.join(dir, f)).isFile())
    : [];

/** Newest database file time: the only thing that matters for deciding the direction. */
const stampOf = (dir: string): number =>
  _.max(databaseFiles(dir).map((f) => fs.statSync(path.join(dir, f)).mtimeMs)) ?? 0;

/** Host -> sandbox: replace the sandbox store with a copy of this PC's folder (staging folder, then swap). */
const mirrorIn = (hostDir: string, store: string): void => {
  const incoming = store + '.incoming';
  safeRemove(incoming, path.dirname(store));
  fs.cpSync(hostDir, incoming, {
    recursive: true,
    filter: (src: string) => src === hostDir || (!SKIP_IN.test(path.basename(src)) && !isLink(src)),
  });
  safeRemove(store, path.dirname(store));
  fs.renameSync(incoming, store);
};

/**
 * Sandbox -> host: the database and its write-ahead log as one consistent set; everything else on this PC stays. Both
 * are copied aside first, then this PC's `-shm` goes (SQLite rebuilds it) and its `-wal` goes when the store has none
 * (a stale log beside a new database would be replayed into it), and the new files are renamed in, database last.
 */
const copyDatabaseOut = (store: string, hostDir: string): void => {
  fs.mkdirSync(hostDir, { recursive: true });
  const taken = databaseFiles(store).filter((f) => COPY_OUT.test(f));
  const staged = taken.map((name) => ({ name, temp: path.join(hostDir, name + '.from-sandbox') }));
  try {
    for (const { name, temp } of staged) {
      const source = path.join(store, name);
      if (fs.statSync(source).size > MAX_DB_BYTES)
        throw new Error('claude-mem database in the sandbox is suspiciously large; not copied back: ' + source);
      fs.copyFileSync(source, temp);
    }
    fs.rmSync(path.join(hostDir, 'claude-mem.db-shm'), { force: true });
    if (!taken.some((f) => /-wal$/i.test(f))) fs.rmSync(path.join(hostDir, 'claude-mem.db-wal'), { force: true });
    // The log first, the database last: until the database is in, the old pair is what a reader would find.
    for (const { name, temp } of [...staged].sort(
      (a, b) => Number(/-wal$/i.test(b.name)) - Number(/-wal$/i.test(a.name)),
    ))
      fs.renameSync(temp, path.join(hostDir, name));
  } catch (e) {
    for (const { temp } of staged) fs.rmSync(temp, { force: true });
    throw e;
  }
};

/** Keeps a copy of this PC's databases before they are replaced after both sides changed. */
const parkHostDatabases = (hostDir: string): void => {
  const parked = hostDir + '.conflict-' + Date.now();
  fs.mkdirSync(parked, { recursive: true });
  for (const name of databaseFiles(hostDir)) fs.copyFileSync(path.join(hostDir, name), path.join(parked, name));
};

/**
 * A guest save cut off between its two renames leaves `claude-mem.db.previous` (the older copy) and no database: put it
 * back before anything else looks at the store. But a complete `.incoming` (its `.incoming.size` marker holds the
 * finished size) is newer than `.previous`: that one goes in instead, as the guest would at its next boot (see
 * clearSaveLeftovers in guest/setup/claude-mem.ts), and a half copy is dropped. Without this, the sync-in that
 * follows would replace a store with no database by this PC's folder, and the newest save would be gone.
 */
const recoverPrevious = (store: string): void => {
  const isFile = (f: string): boolean => {
    try {
      return fs.lstatSync(f).isFile();
    } catch {
      return false; // not there
    }
  };
  const stagedIsComplete = (live: string): boolean => {
    const incoming = live + '.incoming';
    if (!isFile(incoming) || !isFile(live + '.incoming.size')) return false;
    try {
      return Number(fs.readFileSync(live + '.incoming.size', 'utf8').trim()) === fs.statSync(incoming).size;
    } catch {
      return false; // unreadable marker: not complete
    }
  };
  let newDatabase = false;
  let rolledBack = false;
  for (const suffix of ['', '-wal']) {
    const live = path.join(store, 'claude-mem.db' + suffix);
    const previous = live + '.previous';
    // A -wal.previous belongs to the database that was rolled back in this same call; any other would be replayed
    // into a database it does not match.
    if (suffix === '-wal' && !rolledBack) fs.rmSync(previous, { force: true });
    if (isFile(live)) continue;
    if (stagedIsComplete(live)) {
      if (suffix === '') {
        // A log left by the old database must not be replayed into the new one.
        fs.rmSync(live + '-wal', { force: true });
        fs.rmSync(live + '-shm', { force: true });
        newDatabase = true;
      }
      fs.renameSync(live + '.incoming', live);
      fs.rmSync(live + '.incoming.size', { force: true });
      fs.rmSync(previous, { force: true });
    } else if (isFile(previous) && !newDatabase) {
      fs.renameSync(previous, live);
      if (suffix === '') rolledBack = true;
    }
    fs.rmSync(live + '.incoming', { force: true });
    fs.rmSync(live + '.incoming.size', { force: true });
  }
};

/**
 * Direction is decided by which side's database changed since the last sync. If BOTH changed, the side about to be
 * overwritten is kept as `<dir>.conflict-<time>` first, so nothing is ever lost.
 */
export function syncClaudeMem(hostDir: string, store: string, state: SyncState, direction: 'in' | 'out'): MemResult {
  assertTestWritable(direction === 'in' ? store : hostDir);
  if (isLink(store)) throw new Error('Refusing to sync claude-mem: ' + store + ' is a link.');
  if (dirExists(store)) recoverPrevious(store);
  const hostStamp = stampOf(hostDir);
  const guestStamp = stampOf(store);
  if (hostStamp === 0 && guestStamp === 0 && !dirExists(hostDir)) return 'none';
  const hostChanged = hostStamp > (state.memHostStamp ?? 0) + 1;
  const guestChanged = state.memGuestStamp !== undefined && guestStamp > state.memGuestStamp + 1;
  let result: MemResult = 'unchanged';
  if (direction === 'in' && dirExists(hostDir) && (hostChanged || guestStamp === 0)) {
    if (guestChanged) fs.cpSync(store, store + '.conflict-' + Date.now(), { recursive: true });
    mirrorIn(hostDir, store);
    result = guestChanged ? 'conflict' : 'copied-in';
  } else if (direction === 'out' && guestChanged) {
    if (hostChanged) parkHostDatabases(hostDir);
    copyDatabaseOut(store, hostDir);
    result = hostChanged ? 'conflict' : 'copied-out';
  }
  state.memHostStamp = stampOf(hostDir);
  state.memGuestStamp = stampOf(store);
  return result;
}
