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
 * (the connection is closed once the backup has really stopped). The backup writes to its own `<target>.<ms>.part`, so
 * one that is still running after a timeout never blocks the next attempt; it is renamed to `target` when it is done.
 */
export async function snapshotDatabase(
  source: string,
  target: string,
  limitMs: number = BACKUP_LIMIT_MS,
): Promise<'done' | 'unavailable'> {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite || typeof sqlite.backup !== 'function') return 'unavailable';
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const part = target + '.' + Date.now() + '.part';
  const db = new sqlite.DatabaseSync(source, { readOnly: true });
  const backup = sqlite.backup(db, part, { rate: ALL_PAGES });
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
  } catch (e) {
    // The half file goes once the backup has really stopped.
    void ended.then(() => fs.promises.rm(part, { force: true }).catch(() => undefined));
    throw e;
  } finally {
    clearTimeout(timer);
  }
  await ended;
  await fs.promises.rm(target, { force: true });
  await fs.promises.rename(part, target);
  await removeOldParts(target, part);
  return 'done';
}

/** Deletes the part files of earlier attempts (a stuck one may still be open: it stays until a later save). */
async function removeOldParts(target: string, keep: string): Promise<void> {
  const dir = path.dirname(target);
  const prefix = path.basename(target) + '.';
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  for (const name of names)
    if (name.startsWith(prefix) && name.endsWith('.part') && path.join(dir, name) !== keep)
      await fs.promises.rm(path.join(dir, name), { force: true }).catch(() => undefined);
}
