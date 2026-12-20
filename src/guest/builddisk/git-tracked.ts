// Whether a folder holds files git tracks: those never go to the build disk (edits to tracked files must reach the PC).
// It fails closed: only "git ran and listed nothing", or "there is no repository here", means nothing is tracked.
// Pure of the guest runtime (the caller passes git's path): the self-test imports it.
import path from 'node:path';
import { execFile } from 'node:child_process';

const GIT_MS = 20_000;

/** The environment git runs in: the agent's own GIT_* variables (GIT_DIR under access "none") would mislead it. */
export function cleanGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!k.toUpperCase().startsWith('GIT_')) clean[k] = v;
  return clean;
}

/** `git ls-files -- <name>` in the folder's parent (a plugin that is its own repository is seen): true unless empty. */
export function hasTrackedFiles(git: string, folder: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      git,
      ['-c', 'safe.directory=*', '-C', path.dirname(folder), 'ls-files', '--', path.basename(folder)],
      { windowsHide: true, timeout: GIT_MS, maxBuffer: 1024 * 1024, encoding: 'utf8', env: cleanGitEnv(env) },
      (error, stdout, stderr) => {
        if (!error) return resolve(String(stdout).trim() !== '');
        // Not a repository at all: nothing is tracked. Anything else (a timeout, a crash, no git) means "cannot say".
        resolve(!/not a git repository/i.test(String(stderr)));
      },
    );
  });
}
