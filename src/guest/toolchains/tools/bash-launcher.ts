// Puts sandbox/bash-launcher/bash.exe in front of Git Bash, so that no bash ever gets a long command line (the .c file
// says why and how). Two copies on the sandbox's own disk: `bin\bash.exe` stands for Git's bin\bash.exe, which Claude
// Code starts, and the `path` folder stands for the bash and sh of Git's usr\bin, which programs find on PATH. The
// files of Git itself stay as they are. Pure of the runtime modules, so the self-test runs it on a temp folder.
import fs from 'node:fs';
import path from 'node:path';

/**
 * The longest line, in characters, that Git Bash still gets as it is. Lines of 26,600 hang it (always) and 8,000 were
 * fine in the same test, so this is the longest length known to be good, at under a third of the shortest bad one.
 */
export const BASH_LINE_BORDER = 8000;

/** The longest word, in bytes, that the MSYS runtime's glob() may get: its buffers hold 8,192 (glob.cc, MAXPATHLEN). */
export const GLOB_WORD_LIMIT = 8000;

export interface BashLauncherPlan {
  /** The program from the launch folder. */
  readonly shipped: string;
  /** Git for Windows' folder. */
  readonly gitRoot: string;
  /** Where to install it: a folder on the sandbox's own disk. */
  readonly base: string;
  readonly border?: number;
  readonly wordLimit?: number;
}

export interface BashLauncher {
  /** What CLAUDE_CODE_GIT_BASH_PATH names. */
  readonly bash: string;
  /** Goes on PATH right before Git's usr\bin. */
  readonly pathFolder: string;
}

/** Writes a file only when it changes: a session added later finds it in use, and Windows cannot replace it then. */
async function writeOnce(file: string, content: Buffer): Promise<void> {
  const present = await fs.promises.readFile(file).catch(() => null); // not there yet
  if (!present?.equals(content)) await fs.promises.writeFile(file, content);
}

export async function installBashLauncher(plan: BashLauncherPlan): Promise<BashLauncher> {
  const program = await fs.promises.readFile(plan.shipped);
  const texts = path.join(plan.base, 'run');
  const bin = path.join(plan.base, 'bin');
  const onPath = path.join(plan.base, 'path');
  for (const folder of [texts, bin, onPath]) await fs.promises.mkdir(folder, { recursive: true });
  const put = async (folder: string, name: string, target: string, last: string): Promise<void> => {
    const settings = [target, texts, plan.border ?? BASH_LINE_BORDER, plan.wordLimit ?? GLOB_WORD_LIMIT, last];
    // The settings first: the program must never be there without them.
    await writeOnce(path.join(folder, name + '.launch'), Buffer.from(settings.join('\n') + '\n'));
    await writeOnce(path.join(folder, name + '.exe'), program);
  };
  await put(bin, 'bash', path.join(plan.gitRoot, 'bin', 'bash.exe'), 'wrapper');
  for (const name of ['bash', 'sh'])
    await put(onPath, name, path.join(plan.gitRoot, 'usr', 'bin', name + '.exe'), onPath);
  return { bash: path.join(bin, 'bash.exe'), pathFolder: onPath };
}
