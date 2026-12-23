// Git runs from the sandbox's own disk: C:\AgentData\tools\git is the store that is kept, and each boot copies Git's
// own folders to C:\nvm\tools\git, so no program image is loaded over the shared folder. The copy counts only once its
// stamp is written, after every file was compared with the store and Git started from it; until then, and when
// anything fails, the store is used. No session imports: the self-test loads this file with its own folders.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { errMsg } from '../../../core/util/errors.js';
import { stagingFolder } from '../../../shared/download/index.js';
import { JsonFile } from '../../../shared/io/index.js';
import { safeRemoveAsync } from '../../../shared/io/safe-remove.js';
import { GIT_COPY_STAMP, gitRoot } from '../../runtime/paths.js';
import { robocopyAsync, robocopyIsSame } from '../../runtime/process.js';

/** The folder with Git's Windows programs: its name depends on the release and the processor. */
const PLATFORMS = ['ucrt64', 'mingw64', 'clangarm64', 'mingw32'] as const;
/**
 * Git for Windows' own folders and files (PortableGit 2.56.1.2 and the installed Git). The store's root also collects
 * files of agents, whose Git Bash has it as `/`: those are never looked at, named or copied. `tmp` is not copied:
 * Git Bash mounts /tmp on %TEMP%.
 */
const FOLDERS = ['bin', 'cmd', 'dev', 'etc', ...PLATFORMS, 'usr'] as const;
const FILES = ['git-bash.exe', 'git-cmd.exe', 'LICENSE.txt'] as const;
/** Documentation, about 1,300 files; `git help` opens the store's copy (help.htmlPath, setup/git-identity.ts). */
const DOCS = [...PLATFORMS.flatMap((p) => [p + '\\share\\doc', p + '\\doc']), 'usr\\share\\gtk-doc'];
/** What tells one Git build from another. */
const IDENTITY = ['cmd\\git.exe', 'usr\\bin\\msys-2.0.dll', ...PLATFORMS.map((p) => p + '\\bin\\git.exe')];
/** Files copied at once: the shared folder also carries the rest of the boot. */
const THREADS = 4;
/** The room a copy needs (about 370 MB in 8,300 files). */
export const GIT_COPY_BYTES = 512 * 1024 * 1024;

const StampSchema = z.object({ store: z.string() });
const stampOf = (local: string): JsonFile<z.infer<typeof StampSchema>> =>
  new JsonFile(StampSchema, path.join(local, GIT_COPY_STAMP));

/** `file` in whichever platform folder of this Git has it (ucrt64\bin\openssl.exe); null when none does. */
export function gitPlatformFile(root: string, file: string): string | null {
  return PLATFORMS.map((p) => path.join(root, p, file)).find((f) => fs.existsSync(f)) ?? null;
}

export interface LocalGitOptions {
  readonly store: string;
  readonly local: string;
  /** Sessions run: what the boot chose stays. */
  readonly inSession: boolean;
  /** Throws when the sandbox's disk is too full for the copy. */
  readonly assertRoom: () => void;
  /**
   * Changes the whole copy before anything runs from it, and returns the way back (null: nothing was changed), which is
   * taken when the changed copy does not work. The store is never changed.
   */
  readonly adapt?: (work: string) => Promise<((root: string) => Promise<void>) | null>;
  /** Whether Git and its bash start from this folder. */
  readonly works: (root: string) => Promise<boolean>;
  /** Copies one folder of Git, without the `without` folders in it (the self-test makes it fail). */
  readonly copy?: (from: string, to: string, without: readonly string[]) => Promise<void>;
}

export interface LocalGit {
  /** The Git to run: the local copy, or the store. */
  readonly root: string;
  /** Why the store is used although a copy was wanted; null otherwise. */
  readonly problem: string | null;
  /** Whether this call made the copy. */
  readonly copied: boolean;
}

/** The store's build: size and time of its main programs. */
async function identity(store: string): Promise<string> {
  const stats = await Promise.all(IDENTITY.map((f) => fs.promises.stat(path.join(store, f)).catch(() => null)));
  return stats.map((s) => (s ? s.size + '@' + s.mtimeMs : '-')).join(' ');
}

/** Copies Git's own folders and files into `work` and throws unless each is there with the store's size and time. */
async function copyWhole(store: string, work: string, copy: NonNullable<LocalGitOptions['copy']>): Promise<void> {
  await fs.promises.mkdir(work, { recursive: true });
  for (const name of FOLDERS) {
    const from = path.join(store, name);
    if (!fs.existsSync(from)) continue;
    const without = DOCS.filter((d) => d.startsWith(name + '\\')).map((d) => path.join(store, d));
    await copy(from, path.join(work, name), without);
    if (!(await robocopyIsSame(from, path.join(work, name), { excludeDirs: without, threads: THREADS })))
      throw new Error('the copy of ' + name + ' is incomplete');
  }
  for (const name of FILES) {
    const from = path.join(store, name);
    const source = await fs.promises.stat(from).catch(() => null);
    if (!source) continue;
    await fs.promises.copyFile(from, path.join(work, name));
    if ((await fs.promises.stat(path.join(work, name))).size !== source.size)
      throw new Error('the copy of ' + name + ' is incomplete');
  }
}

/** Takes an earlier copy out of use. Programs may still run from it, so it is moved aside and never deleted. */
async function retire(local: string): Promise<void> {
  await fs.promises.rm(path.join(local, GIT_COPY_STAMP), { force: true });
  await fs.promises.rename(local, local + '.old-' + Date.now()).catch((e: unknown) => {
    throw new Error('an earlier copy is still in use (' + errMsg(e) + ')');
  });
}

/** The Git this sandbox runs: its local copy, made now when this boot has none of the store's build yet. */
export async function localGit(o: LocalGitOptions): Promise<LocalGit> {
  if (o.inSession) return { root: gitRoot(o.store, o.local), problem: null, copied: false };
  const build = await identity(o.store);
  if (stampOf(o.local).read()?.store === build) return { root: o.local, problem: null, copied: false };
  const work = stagingFolder(o.local);
  try {
    if (fs.existsSync(o.local)) await retire(o.local);
    o.assertRoom();
    await copyWhole(
      o.store,
      work,
      o.copy ?? ((from, to, without) => robocopyAsync(from, to, { excludeDirs: without, threads: THREADS })),
    );
    const undo = (await o.adapt?.(work)) ?? null;
    await fs.promises.rename(work, o.local);
    let works = await o.works(o.local);
    if (!works && undo) {
      await undo(o.local);
      works = await o.works(o.local);
    }
    if (!works) throw new Error('Git does not start from the copy');
    await fs.promises.writeFile(stampOf(o.local).file, JSON.stringify({ store: build }));
    return { root: o.local, problem: null, copied: true };
  } catch (e) {
    await safeRemoveAsync(work, path.dirname(work)).catch(() => undefined); // wiped with the sandbox anyway
    return { root: o.store, problem: errMsg(e), copied: false };
  }
}
