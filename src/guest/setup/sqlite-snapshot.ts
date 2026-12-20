// One consistent copy of a SQLite database that may be in use (shared by the claude-mem and agent-database saves).
import fs from 'node:fs';
import path from 'node:path';

/**
 * Pages copied per step. SQLite restarts a backup when another connection writes between two steps, so with the
 * default of 100 pages a database that is written to all the time never finishes. The largest value copies everything
 * in one step under one read transaction (WAL lets the writers carry on). `-1` is refused (it must be a positive
 * integer).
 */
const ALL_PAGES = 2147483647;
/** A backup that has not finished by then is given up on, so one stuck backup cannot hold back every later save. */
const BACKUP_LIMIT_MS = 120000;

/**
 * A consistent copy of a SQLite database that may be in use, with SQLite's online backup (node:sqlite). 'unavailable'
 * when this Node has no backup API (the caller then falls back). Throws when the backup fails or runs past `limitMs`
 * (the connection is closed once the backup has really stopped).
 */
export async function snapshotDatabase(
  source: string,
  target: string,
  limitMs: number = BACKUP_LIMIT_MS,
): Promise<'done' | 'unavailable'> {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite || typeof sqlite.backup !== 'function') return 'unavailable';
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.rm(target, { force: true });
  const db = new sqlite.DatabaseSync(source, { readOnly: true });
  const backup = sqlite.backup(db, target, { rate: ALL_PAGES });
  // The connection may only be closed after the backup ended, also when this call gave up on it.
  const ended = backup.then(
    () => undefined,
    () => undefined,
  );
  void ended.then(() => {
    try {
      db.close();
    } catch {
      // Already closed.
    }
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error('the backup of ' + source + ' did not finish in ' + Math.round(limitMs / 1000) + ' s')),
      limitMs,
    );
  });
  try {
    await Promise.race([backup, timeout]);
  } finally {
    clearTimeout(timer);
  }
  await ended;
  return 'done';
}
