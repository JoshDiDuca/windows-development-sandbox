// Puts the repaired MSYS runtime (sandbox/git-runtime, NOTICE.md there says what and why) into the copy of Git that a
// boot has just made on the sandbox's own disk (git-local.ts), before anything runs from it. The kept Git is never
// changed: whatever goes wrong here ends with the sandbox, and another version of this tool finds Git as it was. Only a
// msys-2.0.dll that is byte for byte one we have a repair for is replaced, and Git's own waits beside it as the way
// back. Pure of the runtime modules, so the self-test runs it on a temp folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const GitRuntimeRepairsSchema = z.object({
  /** Where the source is, and the SHA-256 of the repair.patch the files were built with. */
  source: z.string(),
  patch: Sha256,
  repairs: z.array(
    z.object({
      git: z.string(),
      runtime: z.string(),
      commit: z.string(),
      /** The DLL as Git ships it. */
      shipped: Sha256,
      /** The repaired DLL in this folder. */
      file: z.string().regex(/^[\w.-]+\.dll$/),
      repaired: Sha256,
    }),
  ),
});

const dllOf = (gitRoot: string): string => path.join(gitRoot, 'usr', 'bin', 'msys-2.0.dll');
const sha256 = async (file: string): Promise<string> =>
  crypto
    .createHash('sha256')
    .update(await fs.promises.readFile(file))
    .digest('hex');

/** Gives Git its own runtime back. The repaired one is moved, not deleted: a program that hangs may have it open. */
export async function restoreGitRuntime(gitRoot: string): Promise<void> {
  const dll = dllOf(gitRoot);
  await fs.promises.rename(dll, dll + '.repaired').catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e; // gone already: a virus scanner took it
  });
  await fs.promises.rename(dll + '.shipped', dll);
}

/**
 * Repairs the runtime of a Git nothing runs from yet. Returns its version (3.6.10), or null when there is no repair for
 * this Git, which then stays as it is. When it throws, Git has its own runtime.
 * @param folder sandbox/git-runtime in the launch folder.
 */
export async function repairGitRuntime(folder: string, gitRoot: string): Promise<string | null> {
  const text = await fs.promises.readFile(path.join(folder, 'repairs.json'), 'utf8');
  const { repairs } = GitRuntimeRepairsSchema.parse(JSON.parse(text));
  const dll = dllOf(gitRoot);
  const hash = await sha256(dll);
  const repair = repairs.find((r) => r.shipped === hash);
  if (!repair) return null;
  await fs.promises.rename(dll, dll + '.shipped');
  try {
    await fs.promises.copyFile(path.join(folder, repair.file), dll);
    if ((await sha256(dll)) !== repair.repaired) throw new Error('the repaired runtime is damaged');
  } catch (e) {
    await restoreGitRuntime(gitRoot);
    throw e;
  }
  return repair.runtime;
}
