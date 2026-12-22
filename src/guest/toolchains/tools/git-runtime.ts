// Puts the repaired MSYS runtime (sandbox/git-runtime, NOTICE.md there says what and why) into the sandbox's own Git.
// Only a msys-2.0.dll that is byte for byte one we have a repair for is replaced; Git's own stays beside it. The folder
// is on a mapped share, which refuses to rename over a file, so the swap is two renames, and every state a stopped boot
// can leave is one the next boot goes on from. Pure of the runtime modules, so the self-test runs it on a temp folder.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
export const GitRuntimeRepairsSchema = z.object({
  /** Where the source is, and the SHA-256 of repair.patch the files were built with. */
  source: z.string(),
  patch: Sha256,
  repairs: z.array(
    z.object({
      git: z.string(),
      runtime: z.string(),
      commit: z.string(),
      /** The DLL as Git ships it. */
      shipped: Sha256,
      /** The repaired DLL in this folder. Left out: the repair is withdrawn, and Git's own DLL comes back. */
      file: z
        .string()
        .regex(/^[\w.-]+\.dll$/)
        .optional(),
      /** Every repaired DLL ever released for it, the current one first. */
      repaired: z.array(Sha256),
    }),
  ),
});

export interface GitRuntimePlan {
  /** sandbox/git-runtime in the launch folder. */
  readonly folder: string;
  /** Git for Windows' folder: the sandbox's own copy, never the PC's. */
  readonly gitRoot: string;
  /** Sessions run: a bash may be open, and two runtimes must not meet in one Git. */
  readonly inUse: boolean;
}

/** `current`: as it should be already. `unknown`: not a runtime we know, left alone. `waiting`: at the next boot. */
export type GitRuntimeState = 'current' | 'repaired' | 'restored' | 'unknown' | 'waiting';

export interface GitRuntimeResult {
  readonly state: GitRuntimeState;
  /** 3.6.10; undefined when unknown. */
  readonly runtime?: string;
}

const sha256 = (content: Buffer): string => crypto.createHash('sha256').update(content).digest('hex');

/** The content of a file, or null when there is none; any other error is the caller's. */
async function readIfThere(file: string): Promise<Buffer | null> {
  try {
    return await fs.promises.readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

export async function installGitRuntime(plan: GitRuntimePlan): Promise<GitRuntimeResult> {
  const text = await fs.promises.readFile(path.join(plan.folder, 'repairs.json'), 'utf8');
  const { repairs } = GitRuntimeRepairsSchema.parse(JSON.parse(text));
  const dll = path.join(plan.gitRoot, 'usr', 'bin', 'msys-2.0.dll');
  const original = dll + '.shipped';
  const incoming = dll + '.new';
  const outgoing = dll + '.old';

  let before = await readIfThere(dll);
  if (!before) {
    // A boot stopped between the two renames: the DLL that was there goes back first.
    await fs.promises.rename(outgoing, dll);
    before = await fs.promises.readFile(dll);
  }
  const hash = sha256(before);
  const repair = repairs.find((r) => r.shipped === hash || r.repaired.includes(hash));
  if (!repair) return { state: 'unknown' };
  const { runtime } = repair;
  const wanted = repair.file ? repair.repaired[0] : repair.shipped;
  if (hash === wanted) return { state: 'current', runtime };
  if (plan.inUse) return { state: 'waiting', runtime };

  const content = await fs.promises.readFile(repair.file ? path.join(plan.folder, repair.file) : original);
  if (sha256(content) !== wanted) throw new Error('the file to install does not have the expected SHA-256');
  if (hash === repair.shipped) {
    const kept = await readIfThere(original);
    if (!kept || sha256(kept) !== hash) await fs.promises.writeFile(original, before);
  }
  await fs.promises.writeFile(incoming, content);
  if (sha256(await fs.promises.readFile(incoming)) !== wanted) throw new Error('the copy is not complete');
  await fs.promises.rm(outgoing, { force: true }); // left by a boot that stopped after the swap
  await fs.promises.rename(dll, outgoing);
  try {
    await fs.promises.rename(incoming, dll);
  } catch (e) {
    await fs.promises.rename(outgoing, dll);
    throw e;
  }
  await fs.promises.rm(outgoing, { force: true });
  return { state: repair.file ? 'repaired' : 'restored', runtime };
}
