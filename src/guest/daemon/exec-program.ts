// The program of an `exec` command too long for cmd.exe: it is started without it, so the arguments arrive whole. Pure
// of the runtime modules, so the self-test runs it with its own files.
import path from 'node:path';
import { launcherFor } from '../toolchains/tools/bash-launcher.js';

/** The longest command cmd.exe runs (learn.microsoft.com: "Command prompt line string limitation"). */
export const CMD_LINE_MAX = 8191;

/** What cmd.exe runs itself, whatever a file on PATH is called. */
const CMD_BUILTINS = new Set(
  (
    'assoc break call cd chdir cls color copy date del dir echo endlocal erase exit for ftype goto if md mkdir ' +
    'mklink move path pause popd prompt pushd rd rem ren rename rmdir set setlocal shift start time title type ver ' +
    'verify vol'
  ).split(' '),
);

export type IsFile = (file: string) => Promise<boolean>;

/** The file cmd.exe would run for `name`: looked for in the folder first, then along PATH, with PATHEXT. */
async function findOnPath(name: string, cwd: string, env: NodeJS.ProcessEnv, isFile: IsFile): Promise<string | null> {
  const value = (key: string): string => Object.entries(env).find(([k]) => k.toUpperCase() === key)?.[1] ?? '';
  const extensions = (value('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  // `python3.11` has a dot and still needs one of PATHEXT's extensions.
  const complete = extensions.some((e) => e.toLowerCase() === path.win32.extname(name).toLowerCase());
  const names = complete ? [name] : extensions.map((e) => name + e.toLowerCase());
  const folders = /[\\/:]/.test(name) ? [''] : ['', ...value('PATH').split(';').filter(Boolean)];
  for (const folder of folders) {
    for (const candidate of names) {
      const file = path.win32.resolve(cwd, folder.replaceAll('"', ''), candidate);
      if (await isFile(file)) return file;
    }
  }
  return null;
}

/**
 * The program to start for `name` without cmd.exe, or null when the command has to stay cmd's (which refuses a long
 * one, as on any Windows): a builtin, a batch file or another file only cmd runs, a name that is not found, and an
 * MSYS program, because one started with a long command line can hang the mapped folders. Git's bash and sh are MSYS
 * programs too, and go through the launcher that keeps their line short.
 */
export async function directProgram(
  name: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  isFile: IsFile,
): Promise<string | null> {
  if (CMD_BUILTINS.has(name.toLowerCase())) return null;
  const file = await findOnPath(name, cwd, env, isFile);
  if (!file || !/\.(exe|com)$/i.test(file)) return null;
  const launcher = launcherFor(file, env.AGENT_GIT_ROOT, env.CLAUDE_CODE_GIT_BASH_PATH);
  if (launcher) return (await isFile(launcher)) ? launcher : null;
  const msys = await isFile(path.win32.join(path.win32.dirname(file), 'msys-2.0.dll'));
  return msys ? null : file;
}
