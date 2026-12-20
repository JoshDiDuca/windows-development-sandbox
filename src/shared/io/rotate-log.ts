// Keeps a log that a detached program appends to from growing for ever: past the limit it becomes <log>.1.
import fs from 'node:fs';

/** Moves `file` to `file + '.1'` (replacing the older copy) when it is over `maxBytes`; true when it moved. */
export function rotateLog(file: string, maxBytes: number): boolean {
  try {
    if (fs.statSync(file).size <= maxBytes) return false;
    fs.rmSync(file + '.1', { force: true });
    fs.renameSync(file, file + '.1');
    return true;
  } catch {
    // No log yet, or it is held open: the next start tries again.
    return false;
  }
}

/**
 * Rotates a log the program that writes it keeps open (it cannot be renamed under it): past `maxBytes` the file is
 * copied to `file.1` (the older copies move up to `file.<keep>`, the oldest goes) and emptied in place. The writer
 * must append (it then carries on at the new end); a few lines written between the copy and the emptying are lost.
 * True when it rotated.
 */
export async function rotateOpenLog(file: string, maxBytes: number, keep: number): Promise<boolean> {
  try {
    if ((await fs.promises.stat(file)).size <= maxBytes) return false;
    await fs.promises.rm(file + '.' + keep, { force: true });
    for (let i = keep - 1; i >= 1; i--) {
      await fs.promises.rename(file + '.' + i, file + '.' + (i + 1)).catch(() => undefined); // that copy does not exist yet
    }
    await fs.promises.copyFile(file, file + '.1');
    const handle = await fs.promises.open(file, 'r+');
    try {
      await handle.truncate(0);
    } finally {
      await handle.close();
    }
    return true;
  } catch {
    // The log is gone or locked: the next check tries again.
    return false;
  }
}
