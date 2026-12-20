// Replacing a Git copy by another: the new one is checked first, and the swap is two renames that roll back.
import fs from 'node:fs';

/**
 * Puts `work` in place of `root`. `verify` throws when the new copy is no good, before anything moves, so the old Git
 * stays. The old copy is renamed to `old` (deleted later, in the background) and the new one to `root`; when that
 * second rename fails the old one goes back.
 */
export async function swapGit(
  root: string,
  work: string,
  old: string,
  verify: (work: string) => Promise<void>,
): Promise<void> {
  await verify(work);
  fs.renameSync(root, old);
  try {
    fs.renameSync(work, root);
  } catch (e) {
    fs.renameSync(old, root);
    throw e;
  }
}
