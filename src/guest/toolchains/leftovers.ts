// Clean-up of what interrupted or older installs left in the tools folder.
import fs from 'node:fs';
import path from 'node:path';
import { safeRemoveAsync } from '../../shared/io/safe-remove.js';
import { toolsDir } from '../runtime/paths.js';

const STAGING = /\.staging-[0-9a-f]+$/i;
/** A Git that an upgrade swapped out (tools\git.old-<ms>): thousands of files, so it is deleted here, not at boot. */
const OLD_GIT = /^git\.old-\d+$/;
const entries = async (dir: string): Promise<fs.Dirent[]> =>
  fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);

/**
 * Removes helper builds older versions left in persistent storage, interrupted installs' staging folders and Git
 * copies an upgrade replaced. Async: these trees live on a mapped folder, where a delete takes seconds.
 */
export async function pruneToolLeftovers(): Promise<void> {
  for (const legacy of ['ptyhost', 'gitshim']) await safeRemoveAsync(path.join(toolsDir, legacy), toolsDir);
  // Programs an agent update moved aside (claude.exe.old-...) that could not be deleted at once.
  for (const agent of (await entries(path.join(toolsDir, 'agents'))).filter((e) => e.isDirectory())) {
    const dir = path.join(toolsDir, 'agents', agent.name);
    for (const old of (await entries(dir)).filter((e) => e.isFile() && /\.exe\.old-/i.test(e.name)))
      // still running or locked: the next boot tries again
      await safeRemoveAsync(path.join(dir, old.name), dir).catch(() => undefined);
  }
  // Staging folders sit next to their destination: tools\x.staging-ab12 and a level down (tools\nvm\v22.staging-ab12).
  for (const top of await entries(toolsDir)) {
    const dir = path.join(toolsDir, top.name);
    if (STAGING.test(top.name)) await safeRemoveAsync(dir, toolsDir);
    else if (OLD_GIT.test(top.name))
      await safeRemoveAsync(dir, toolsDir).catch(() => undefined); // still in use or locked: the next boot tries again
    else if (top.isDirectory())
      for (const sub of (await entries(dir)).filter((e) => STAGING.test(e.name)))
        await safeRemoveAsync(path.join(dir, sub.name), dir);
  }
}
