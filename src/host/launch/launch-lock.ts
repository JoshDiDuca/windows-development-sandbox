// One launch at a time per data folder: two launches would overwrite each other's state and delete each other's
// one-shot secrets. The lock lives in the storage folder (never in the data folder the sandbox can write).
import path from 'node:path';
import { fail } from '../../core/util/index.js';
import { acquireFileLock, type FileLockOptions } from '../../shared/io/file-lock.js';

/** Takes the launch lock for this data folder (waits a few seconds); the result lets go, and may be called twice. */
export function acquireLaunchLock(storageRoot: string, dataPath: string, options?: FileLockOptions): () => void {
  const name = path.basename(dataPath).replace(/[^A-Za-z0-9_.-]/g, '_') || 'data';
  const release = acquireFileLock(path.join(storageRoot, 'locks', 'launch-' + name + '.lock'), {
    waitMs: 15000,
    ...options,
  });
  if (!release) {
    return fail(
      'Another launch is already starting a sandbox for this data folder.',
      'Wait for it to finish (a few seconds), then run the command again.',
    );
  }
  return release;
}
