// The background sync of older versions (before slots) wrote its process to <storage>\run\watcher-<set>.pid. One can
// still run after an update, so it is recognised here (and nowhere else decides by a pid file).
import fs from 'node:fs';
import path from 'node:path';
import { processExists, processStartTicks, type ProcessId } from './process.js';

export function legacyPidFile(storageRoot: string, dataPath: string): string {
  return path.join(storageRoot, 'run', 'watcher-' + path.basename(dataPath) + '.pid');
}

/** What the pid file holds: the pid and when that process started. A bare number (an older file) has no start. */
export function parseWatcherPid(text: string): ProcessId | null {
  const trimmed = text.trim();
  if (/^\d{1,10}$/.test(trimmed)) return { pid: Number(trimmed), start: '' };
  try {
    const value: unknown = JSON.parse(trimmed);
    if (typeof value !== 'object' || value === null) return null;
    const { pid, start } = value as { pid?: unknown; start?: unknown };
    if (typeof pid !== 'number' || !Number.isInteger(pid) || typeof start !== 'string') return null;
    return { pid, start };
  } catch {
    return null;
  }
}

/** Whether a pid file's process is the watcher that wrote it: alive, and (when recorded) started at the same moment. */
export function pidFileIsLive(text: string, startOf: (pid: number) => string = processStartTicks): boolean {
  const record = parseWatcherPid(text);
  if (!record || !processExists(record.pid)) return false;
  // No recorded start (an older file): the pid is all there is to go on.
  if (record.start === '') return true;
  const now = startOf(record.pid);
  // A process whose start cannot be read is not taken for the watcher; its file is stale.
  return now === record.start;
}

/** Whether a background sync of such an older version still runs for this data folder. */
export function legacyWatcherRuns(storageRoot: string, dataPath: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(legacyPidFile(storageRoot, dataPath), 'utf8');
  } catch {
    return false;
  }
  return pidFileIsLive(text, (pid) => processStartTicks(pid, storageRoot));
}

export interface LegacyWatcher extends ProcessId {
  readonly file: string;
}

/** Every such pid file in this storage folder. */
export function legacyWatchers(storageRoot: string): LegacyWatcher[] {
  const dir = path.join(storageRoot, 'run');
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /^watcher-.+\.pid$/i.test(name))
      .flatMap((name) => {
        const file = path.join(dir, name);
        const id = parseWatcherPid(fs.readFileSync(file, 'utf8'));
        return id ? [{ file, ...id }] : [];
      });
  } catch {
    return [];
  }
}
