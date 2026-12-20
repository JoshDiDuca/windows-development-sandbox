import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeRemove } from '../io/index.js';
import type { Limiter } from '../concurrency/index.js';
import { SYSTEM } from '../system.js';
import { scriptArgs } from '../scripts.js';
import { spawnAsync } from './spawn.js';

/**
 * A fresh `<destination>.staging-<hex>` folder next to `destination`: fill it, then moveIntoPlace. An interrupted copy
 * or extraction leaves only the staging folder (cleanup/repair remove those), never a half-filled destination.
 */
export function stagingFolder(destination: string): string {
  return destination + '.staging-' + crypto.randomBytes(3).toString('hex');
}

/** Replaces `destination` with the finished `work` folder (a folder rename: the destination is never half there). */
export function moveIntoPlace(work: string, destination: string): void {
  safeRemove(destination, path.dirname(destination));
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.renameSync(work, destination);
}

/** The guest's heavy pool (set by the guest at start-up; host code leaves it unset). */
let extractLimit: Limiter | null = null;

export function limitExtraction(limiter: Limiter | null): void {
  extractLimit = limiter;
}

/**
 * Extracts .zip / .nupkg / .7z / .tar.gz with the tar.exe that ships with Windows, falling back to Expand-Archive.
 * `members` limits it to those paths inside the archive (e.g. skip pgAdmin in the PostgreSQL zip).
 */
export function extractArchive(archive: string, destination: string, members: string[] = []): Promise<void> {
  return extractLimit
    ? extractLimit.run(() => extract(archive, destination, members))
    : extract(archive, destination, members);
}

async function extract(archive: string, destination: string, members: string[]): Promise<void> {
  fs.mkdirSync(destination, { recursive: true });
  let status = await spawnAsync(SYSTEM.tar(), ['-xf', archive, '-C', destination, ...members], {
    lowPriority: true,
  });
  if (status !== 0 && /\.(zip|nupkg)$/i.test(archive)) {
    const zip = archive.endsWith('.zip') ? archive : archive + '.zip';
    if (zip !== archive) fs.copyFileSync(archive, zip);
    status = await spawnAsync(
      SYSTEM.powershell(),
      scriptArgs('expand-archive.ps1', ['-Archive', zip, '-Destination', destination]),
      { lowPriority: true },
    );
  }
  if (status !== 0) throw new Error('Could not extract ' + archive);
}

/** The first file called `name` under `root`: a folder's files before its subfolders, at most `maxDepth` deep. */
export async function findFileAsync(root: string, name: string, maxDepth = 4): Promise<string | null> {
  if (maxDepth < 0) return null;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return null; // missing or unreadable folder: nothing to find there
  }
  for (const entry of entries)
    if (entry.isFile() && entry.name.toLowerCase() === name.toLowerCase()) return path.join(root, entry.name);
  for (const entry of entries)
    if (entry.isDirectory()) {
      const found = await findFileAsync(path.join(root, entry.name), name, maxDepth - 1);
      if (found) return found;
    }
  return null;
}
