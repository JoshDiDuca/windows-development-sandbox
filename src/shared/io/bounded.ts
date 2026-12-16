// Reading a file another party may still be writing (the sandbox, through the data folder) with a hard size bound: no
// link is followed, and the bound holds even when the file grows between the size check and the read (at most max + 1
// bytes are ever read from the open descriptor).
import fs from 'node:fs';
import type { z } from 'zod';
import { MAX_MESSAGE_BYTES } from './json.js';

/** Test seam: runs between the size check and the read (a file that grows there must still be refused). */
export interface BoundedReadHooks {
  readonly afterStat?: () => void;
}

/** The file's bytes, or null: missing, a link, not a plain file, or bigger than `max` bytes. */
export function readBoundedFile(file: string, max: number, hooks: BoundedReadHooks = {}): Buffer | null {
  try {
    if (!fs.lstatSync(file).isFile()) return null;
  } catch {
    return null;
  }
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return null;
    hooks.afterStat?.();
    // Room for the file as it is plus a little growth; a file that grows past that is refused like an oversized one.
    const limit = Math.min(max, stat.size + 4096);
    const buffer = Buffer.alloc(limit + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = fs.readSync(fd, buffer, total, buffer.length - total, total);
      if (read === 0) break;
      total += read;
    }
    return total > limit ? null : buffer.subarray(0, total);
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** One file the sandbox wrote, parsed and checked: size bounded on the open handle, no link, anything wrong = null. */
export function readGuestValid<S extends z.ZodType>(
  schema: S,
  file: string,
  max = MAX_MESSAGE_BYTES,
): z.output<S> | null {
  const bytes = readBoundedFile(file, max);
  if (!bytes) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
