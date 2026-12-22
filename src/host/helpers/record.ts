// Who holds a helper's slot: <storage>\run\<slot name>.json, written by the holder and removed when it ends in order.
// Host-only storage, never the data folder the sandbox can write. It decides nothing (the slot does): it names the
// process for the log and for ending a helper that hangs. A record without a held slot is a helper that was killed.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { JsonFile } from '../../shared/io/index.js';
import { assertTestWritable } from '../test-guard.js';

const HelperRecordSchema = z.object({
  pid: z.number().int().positive(),
  start: z.string().max(20),
  version: z.string().max(64),
  /** The launch it serves ('' for the web UI). */
  launch: z.string().max(128),
  since: z.string().max(40),
  /** The data folder's name ('' for the web UI). */
  data: z.string().max(255),
});
export type HelperRecord = z.output<typeof HelperRecordSchema>;

const runDir = (storageRoot: string): string => path.join(storageRoot, 'run');

export function helperRecord(storageRoot: string, slot: string): JsonFile<HelperRecord> {
  return new JsonFile(HelperRecordSchema, path.join(runDir(storageRoot), slot + '.json'));
}

export function removeHelperRecord(storageRoot: string, slot: string): void {
  const file = helperRecord(storageRoot, slot).file;
  assertTestWritable(file);
  fs.rmSync(file, { force: true });
}

/** The slot names with a record that start with `name` and a dot. */
export function recordedSlots(storageRoot: string, name: string): string[] {
  try {
    return fs
      .readdirSync(runDir(storageRoot))
      .filter((file) => file.startsWith(name + '.') && file.endsWith('.json'))
      .map((file) => file.slice(0, -'.json'.length));
  } catch {
    return [];
  }
}

/** One line in a helper's log. Never throws: a log that cannot be written stops nothing. */
export function helperLine(file: string, message: string, now = new Date()): void {
  try {
    assertTestWritable(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, now.toISOString() + ' ' + message + '\n');
  } catch {
    // Nowhere to write it.
  }
}
