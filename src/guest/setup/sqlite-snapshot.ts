// One consistent copy of a SQLite database that may be in use (shared by the claude-mem and agent-database saves).
import fs from 'node:fs';
import path from 'node:path';

/**
 * A consistent copy of a SQLite database that may be in use, with SQLite's online backup (node:sqlite). 'unavailable'
 * when this Node has no backup API (the caller then falls back).
 */
export async function snapshotDatabase(source: string, target: string): Promise<'done' | 'unavailable'> {
  const sqlite = await import('node:sqlite').catch(() => null);
  if (!sqlite || typeof sqlite.backup !== 'function') return 'unavailable';
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.rm(target, { force: true });
  const db = new sqlite.DatabaseSync(source, { readOnly: true });
  try {
    await sqlite.backup(db, target);
  } finally {
    db.close();
  }
  return 'done';
}
