import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnAsync } from '../../shared/download/index.js';
import { dryRun, gitRoot, gitStore, launchDir } from '../runtime/paths.js';
import { exists } from '../runtime/fs.js';
import { execOutputAsync } from '../runtime/process.js';
import { session } from '../runtime/session.js';
import { sandboxScriptsDir } from '../../shared/scripts.js';
import { gitPlatformFile } from '../toolchains/tools/git-local.js';
import { hasConfigHooks, writeGitHooks } from './attribution.js';

/**
 * Your Git identity from this PC (name/email only), plus safe.directory for the mapped workspace (its owner SID
 * differs in the sandbox). Uses the real git.exe directly: the read-only guard would rightly refuse `config --add`.
 */
export async function setupGitConfig(env: NodeJS.ProcessEnv): Promise<void> {
  // A dry run (the self-test) must not touch the real ~/.gitconfig: it once replaced the sandbox's own, safe.directory
  // included, so git refused the workspace until the next boot.
  if (dryRun) return;
  const source = path.join(launchDir, 'home', '.gitconfig');
  if (exists(source)) fs.copyFileSync(source, path.join(os.homedir(), '.gitconfig'));
  const git = path.join(gitRoot(), 'cmd', 'git.exe');
  if (!exists(git)) return;
  const { GIT_DIR: _gitDir, ...rest } = env;
  // In series: git locks .gitconfig, so parallel writes fail. A git that cannot start is ignored, as before.
  const config = async (args: string[]): Promise<void> => {
    try {
      await spawnAsync(git, args, { env: rest, stdio: 'ignore' });
    } catch {
      // The setting stays at git's default.
    }
  };
  await config(['config', '--global', '--add', 'safe.directory', '*']);
  // Windows long paths are on in the sandbox, but git skips files over 260 characters unless told.
  await config(['config', '--global', 'core.longpaths', 'true']);
  // Git for Windows' system config says autocrlf=true: checkouts made in the sandbox (worktrees, clones) got CRLF and
  // tools that want LF (rustfmt, shellcheck, prettier) failed on every file. "input" keeps the line endings the repo
  // has, and a checkout from your PC (CRLF in the folder) still shows as unchanged.
  await config(['config', '--global', 'core.autocrlf', 'input']);
  // The local copy of Git leaves the manual out: `git help <command>` opens the store's.
  const manual = gitPlatformFile(gitStore, path.join('share', 'doc', 'git-doc'));
  if (manual && gitRoot() !== gitStore)
    await config(['config', '--global', 'help.htmlPath', manual.replace(/\\/g, '/')]);
  await installAttributionHooks(git, config);
}

/**
 * provisioning.git.attribution = false: every repo in the sandbox gets a commit-msg hook that removes AI attribution
 * lines (the one thing that works whatever agent wrote the commit), through the global git config (writeGitHooks). The
 * repo's own hooks keep running. The global config is copied again at every boot, so allowing attribution needs no
 * clean-up.
 */
async function installAttributionHooks(git: string, config: (args: string[]) => Promise<void>): Promise<void> {
  if (session.provisioning.git.attribution === true) return;
  try {
    const dir = path.join(os.homedir(), '.sandbox-githooks');
    const configHooks = hasConfigHooks(await execOutputAsync(git, ['--version']));
    const settings = await writeGitHooks(dir, path.join(sandboxScriptsDir(), 'githooks'), configHooks);
    for (const [key, value] of settings) await config(['config', '--global', key, value]);
  } catch {
    // Without the hooks the agents' own switches (Claude, Aider) still apply.
  }
}
