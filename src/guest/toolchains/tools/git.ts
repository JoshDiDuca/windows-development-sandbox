// Full Git for Windows (with bash: Claude Code on Windows needs Git Bash). Copied from the host when installed there.
// provisioning.git.access decides what the agent gets: 'full' git, a 'readonly' guarded git, or 'none' (bash only).
import fs from 'node:fs';
import path from 'node:path';
import type { GitAccess } from '../../../core/types.js';
import { downloader, moveIntoPlace, stagingFolder } from '../../../shared/download/index.js';
import { JsonFile } from '../../../shared/io/index.js';
import { safeRemoveAsync } from '../../../shared/io/safe-remove.js';
import { z } from 'zod';
import {
  dataDir,
  dryRun,
  gitLocal,
  gitStore,
  hostToolsDir,
  launchDir,
  localDir,
  toolsDir,
} from '../../runtime/paths.js';
import { execAsync, execOutputAsync, execResultAsync, robocopyAsync } from '../../runtime/process.js';
import { exists, mkdirp } from '../../runtime/fs.js';
import { log, warn } from '../../runtime/log.js';
import { errMsg } from '../../../core/util/errors.js';
import { duration } from '../../boot/runner.js';
import { heavy } from '../../runtime/pools.js';
import { ensureCompiledAsync } from '../../runtime/csc.js';
import { arch, tool, type ToolEnv } from '../tool-env.js';
import { assertLocalRoom } from '../persisted.js';
import { GIT_COPY_BYTES, gitPlatformFile, localGit } from './git-local.js';
import { installBashLauncher } from './bash-launcher.js';
import { repairGitRuntime, restoreGitRuntime } from './git-runtime.js';
import { duringSession } from '../../runtime/project-context.js';
import { msysRuntimeOk, msysRuntimeOld, portableGitAsset, swapGit } from '../../../shared/git/index.js';

const BLOCKED_HOOKS = [
  'pre-commit',
  'commit-msg',
  'pre-merge-commit',
  'pre-push',
  'pre-rebase',
  'pre-applypatch',
  'applypatch-msg',
] as const;
const posix = (p: string): string => p.replace(/\\/g, '/');

const installPortableGit = async (root: string): Promise<void> => {
  const asset = portableGitAsset(arch);
  const sfx = tool(asset.name);
  log('Downloading Git for Windows (' + asset.name + ', ~60 MB once) ...');
  try {
    await downloader.file(asset.url, sfx, asset.sha256);
    await execAsync(sfx, ['-o' + root, '-y'], { stdio: 'ignore' });
  } finally {
    fs.rmSync(sfx, { force: true });
  }
};

/**
 * readonly / none: a `git` wrapper first on PATH and as a bash function (Git Bash would otherwise find the real
 * git.exe), plus git config from the environment (which repository config cannot override).
 */
const installGuard = async (env: ToolEnv, access: Exclude<GitAccess, 'full'>, realGit: string): Promise<void> => {
  const dir = mkdirp(tool('gitguard'));
  const guard = path.join(launchDir, 'runtime', 'gitguard.js');
  // A real git.exe (programs like Claude Code only look for .exe); a .cmd only if the C# compiler is unavailable.
  // A project added later reuses the boot's: sessions may be running it, and Windows cannot replace a running exe.
  if (duringSession() && (exists(path.join(dir, 'git.exe')) || exists(path.join(dir, 'git.cmd')))) {
    /* keep it */
  } else
    try {
      fs.copyFileSync(await ensureCompiledAsync('gitshim'), path.join(dir, 'git.exe'));
      fs.rmSync(path.join(dir, 'git.cmd'), { force: true });
    } catch (e) {
      warn('git guard: falling back to git.cmd (' + errMsg(e) + ')');
      fs.writeFileSync(path.join(dir, 'git.cmd'), '@"' + process.execPath + '" "' + guard + '" %*\r\n');
    }
  fs.writeFileSync(
    path.join(dir, 'bashenv.sh'),
    'git() { "' + posix(process.execPath) + '" "' + posix(guard) + '" "$@"; }\nexport -f git\n',
  );
  env.prepend.unshift(dir);
  Object.assign(env.vars, {
    AGENT_GIT_ACCESS: access,
    AGENT_REAL_GIT: access === 'readonly' ? realGit : '',
    AGENT_GUARD_NODE: process.execPath,
    AGENT_GUARD_SCRIPT: guard,
    BASH_ENV: posix(path.join(dir, 'bashenv.sh')),
  });
  if (access === 'readonly') {
    const hooks = mkdirp(path.join(dir, 'hooks'));
    for (const hook of BLOCKED_HOOKS)
      fs.writeFileSync(
        path.join(hooks, hook),
        '#!/bin/sh\necho "git is read-only in this sandbox: ' + hook + ' refused." >&2\nexit 1\n',
      );
    Object.assign(env.vars, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: posix(hooks),
    });
  } else {
    // Even a git.exe found some other way sees no repository.
    env.vars.GIT_DIR = path.join(dataDir, 'git-disabled');
  }
};

/**
 * Git copied from this PC keeps its installer's absolute paths in etc\gitconfig, e.g. http.sslCAInfo =
 * C:/Program Files/Git/ucrt64/etc/ssl/certs/ca-bundle.crt (mingw64 in older releases), which does not exist here:
 * every HTTPS clone/fetch failed with "error setting certificate file". Point it at the bundle inside this copy.
 */
const pointAtOwnCertificates = (root: string): void => {
  const config = path.join(root, 'etc', 'gitconfig');
  const bundle = gitPlatformFile(root, path.join('etc', 'ssl', 'certs', 'ca-bundle.crt'));
  if (!exists(config) || !bundle) return;
  const text = fs.readFileSync(config, 'utf8');
  const fixed = text.replace(/^(\s*sslCAInfo\s*=\s*).*$/gim, (_m, key: string) => key + posix(bundle));
  if (fixed !== text) fs.writeFileSync(config, fixed);
};

/**
 * Coreutils' link.exe (hard links) next to MSVC's linker: Git Bash puts its own /usr/bin first on PATH, whatever the
 * Windows PATH says, so a msvc Rust build ran the wrong `link` (os error 1392). Renamed; nobody needs it here.
 */
const hideCoreutilsLink = (usrBin: string): void => {
  const link = path.join(usrBin, 'link.exe');
  if (!exists(link)) return;
  try {
    fs.rmSync(path.join(usrBin, 'link-coreutils.exe'), { force: true });
    fs.renameSync(link, path.join(usrBin, 'link-coreutils.exe'));
  } catch (e) {
    warn("Could not rename Git's coreutils link.exe (MSVC link may be shadowed in Git Bash): " + errMsg(e));
  }
};

const msysRelease = (root: string): Promise<string> =>
  execOutputAsync(path.join(root, 'usr', 'bin', 'uname.exe'), ['-r']).catch(() => '');

/** What `uname -r` said for one Git build (its msys-2.0.dll's size and time); an empty answer is kept too. */
const MsysCacheSchema = z.object({ size: z.number(), mtimeMs: z.number(), release: z.string() });

/** The MSYS release of this Git, asked once per build: a boot that changed nothing starts no MSYS process. */
async function cachedMsysRelease(root: string): Promise<{ release: string; probed: boolean }> {
  const dll = await fs.promises.stat(path.join(root, 'usr', 'bin', 'msys-2.0.dll')).catch(() => null);
  const cache = new JsonFile(MsysCacheSchema, path.join(toolsDir, 'git.msys.json'));
  const known = cache.read();
  if (dll && known?.release && known.size === dll.size && known.mtimeMs === dll.mtimeMs)
    return { release: known.release, probed: false };
  const release = await msysRelease(root);
  // An empty answer (uname blocked once, by a scanner or load) is not kept: the next boot asks again.
  if (dll && release) {
    // Written in place, not by the atomic rename (a mapped folder refuses rename-over); a torn file reads as absent.
    await fs.promises
      .writeFile(cache.file, JSON.stringify({ size: dll.size, mtimeMs: dll.mtimeMs, release }))
      .catch(() => undefined); // the answer is only a shortcut for the next boot
  }
  return { release, probed: true };
}

const UPDATE_WARNING = (reason: string): string =>
  'Git for Windows could not be updated (' +
  reason +
  '); Git Bash rm, mv and sed -i fail on mapped folders until it is.';

/**
 * Replaces a Git whose MSYS runtime is too old for mapped folders (sed -i, rm, mv, rmdir fail there). Boot only:
 * sessions may run from it (when there is no local copy), and their shell snapshots name its usr\bin. The new copy is
 * built beside the old one and swapped by two renames, so a failure at any point leaves the old Git in place.
 */
async function upgradeGit(root: string, release: string, hostGit: string, hostCopy: boolean): Promise<void> {
  if (duringSession()) {
    warn(UPDATE_WARNING('sessions are using it; it is replaced at the next boot'));
    return;
  }
  const work = stagingFolder(root);
  const old = root + '.old-' + Date.now();
  try {
    const fromHost =
      hostCopy && exists(path.join(hostGit, 'bin', 'bash.exe')) && msysRuntimeOk(await msysRelease(hostGit));
    log(
      'Git for Windows ' +
        (release || 'unknown runtime') +
        ' has an old MSYS runtime that cannot delete, rename or edit files in place on mapped folders: replacing it with ' +
        (fromHost ? "this PC's copy" : 'the pinned PortableGit') +
        '.',
    );
    if (fromHost) await heavy.run(() => robocopyAsync(hostGit, work));
    else await installPortableGit(work);
    // The old copy is deleted by the prune task (leftovers.ts), not here: thousands of files on a mapped folder.
    await swapGit(root, work, old, async (candidate) => {
      if (!exists(path.join(candidate, 'bin', 'bash.exe'))) throw new Error('bash.exe missing in the new Git');
      if (!msysRuntimeOk(await msysRelease(candidate))) throw new Error('the new Git still has an old MSYS runtime');
    });
  } catch (e) {
    warn(UPDATE_WARNING(errMsg(e)));
  } finally {
    await safeRemoveAsync(work, toolsDir);
  }
}

const START_MS = 60_000;

/** Whether Git and its bash start from this folder, and bash can fork. A start that hangs is a no. */
const gitStarts = async (root: string): Promise<boolean> => {
  const check = async (): Promise<boolean> => {
    if ((await execResultAsync(path.join(root, 'cmd', 'git.exe'), ['--version'])).status !== 0) return false;
    const bash = await execResultAsync(path.join(root, 'bin', 'bash.exe'), ['-c', 'x=$(echo ok | cat); echo "$x"']);
    return bash.status === 0 && bash.stdout.trim() === 'ok';
  };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(resolve, START_MS, false)));
  return Promise.race([check(), late]).finally(() => clearTimeout(timer));
};

/** Repairs the runtime of a new copy (git-local.ts, `adapt`). Git works without the repair, so this never throws. */
async function repairCopy(work: string): Promise<((root: string) => Promise<void>) | null> {
  try {
    const runtime = await repairGitRuntime(path.join(launchDir, 'sandbox', 'git-runtime'), work);
    if (runtime) {
      log('Git Bash: its runtime ' + runtime + ' was replaced in the copy by our repaired build (long commands).');
      return async (root) => {
        warn("Git Bash: the repaired runtime does not start here, so this sandbox uses Git's own.");
        await restoreGitRuntime(root);
      };
    }
    warn('Git Bash: there is no repaired runtime for this version of Git, so it runs with its own.');
  } catch (e) {
    warn('Git Bash: its runtime could not be repaired, so it runs with its own (' + errMsg(e) + ').');
  }
  return null;
}

/** The folder Git runs from: this boot's copy on the sandbox's own disk, or the store (a summary line says why). */
async function runFrom(store: string, env: ToolEnv): Promise<string> {
  if (dryRun) return store;
  const began = Date.now();
  const git = await heavy.run(() =>
    localGit({
      store,
      local: gitLocal,
      inSession: duringSession(),
      assertRoom: () => assertLocalRoom(GIT_COPY_BYTES, "Git's local copy"),
      adapt: repairCopy,
      works: gitStarts,
    }),
  );
  if (git.copied) log("Git runs from the sandbox's own disk (copied in " + duration(Date.now() - began) + ').');
  if (git.problem)
    env.summary.push(
      "git: runs from the shared tools folder in this sandbox, with Git's own runtime (" + git.problem + ')',
    );
  return git.root;
}

export async function setupGit(env: ToolEnv, hostCopy: boolean, refresh: boolean, access: GitAccess): Promise<void> {
  await provideStore(gitStore, hostCopy, refresh, access);
  if (!exists(path.join(gitStore, 'bin', 'bash.exe'))) return; // a dry run without Git
  const root = await runFrom(gitStore, env);
  const gitExe = path.join(root, 'cmd', 'git.exe');
  // Git Bash must never get a long command line: it hangs, and takes the mapped folders with it.
  const launcher = await installBashLauncher({
    shipped: path.join(launchDir, 'sandbox', 'bash-launcher', 'bash.exe'),
    gitRoot: root,
    base: path.join(localDir, 'git-bash'),
  });
  Object.assign(env.vars, {
    CLAUDE_CODE_GIT_BASH_PATH: launcher.bash,
    AGENT_GIT_ROOT: root,
    AGENT_NODE_BIND_GIT: gitExe,
    // `git config --system` reads and writes the kept Git's file: a setting made there outlives this sandbox.
    GIT_CONFIG_SYSTEM: posix(path.join(gitStore, 'etc', 'gitconfig')),
  });
  // usr\bin is on PATH for Git's tools in cmd and PowerShell, last (path-plan.ts keeps MSVC before it).
  env.append.push(launcher.pathFolder, path.join(root, 'usr', 'bin'));
  const version = (await execOutputAsync(gitExe, ['--version'])).replace(/^git version /, '');
  if (access === 'full') {
    env.prepend.push(path.join(root, 'cmd'));
    env.summary.push('git: ' + version);
    return;
  }
  await installGuard(env, access, gitExe);
  env.summary.push(
    access === 'readonly'
      ? 'git: ' + version + ' READ-ONLY (status/log/diff/show/blame; no commit, push, checkout, ...)'
      : 'git: DISABLED (bash only; the agent cannot use git)',
  );
}

/** Installs, replaces or repairs the Git that is kept between sandboxes. */
async function provideStore(root: string, hostCopy: boolean, refresh: boolean, access: GitAccess): Promise<void> {
  const bash = path.join(root, 'bin', 'bash.exe');
  const hostGit = path.join(hostToolsDir, 'git');
  if (exists(root) && !exists(bash)) {
    log('Replacing the old MinGit (no bash) with full Git for Windows.');
    await safeRemoveAsync(root, toolsDir);
  }
  if (!exists(bash) || refresh) {
    if (dryRun) {
      log(
        '(dry run) would provision Git for Windows' + (hostCopy ? ' from this PC' : '') + ' (access: ' + access + ')',
      );
      return;
    }
    // Into a staging folder, then renamed: an interrupted copy/extraction must not leave a tools\git that has bash.exe
    // (so looks installed) but is missing the rest.
    const work = stagingFolder(root);
    try {
      // This PC's Git is copied only when its runtime is not known to be old (it would be replaced right after).
      const hostUsable =
        hostCopy && exists(path.join(hostGit, 'bin', 'bash.exe')) && !msysRuntimeOld(await msysRelease(hostGit));
      if (hostUsable) {
        log('Copying Git for Windows from this PC ...');
        await heavy.run(() => robocopyAsync(hostGit, work));
      } else await installPortableGit(work);
      if (!exists(path.join(work, 'bin', 'bash.exe'))) throw new Error('bash.exe missing after installing Git');
      moveIntoPlace(work, root);
    } finally {
      await safeRemoveAsync(work, toolsDir);
    }
  }
  if (!exists(bash)) throw new Error('bash.exe missing after installing Git');
  if (!dryRun) {
    const { release, probed } = await cachedMsysRelease(root);
    if (msysRuntimeOld(release)) await upgradeGit(root, release, hostGit, hostCopy);
    else if (probed && !msysRuntimeOk(release))
      warn("Git's MSYS runtime could not be read (uname failed), so Git was kept as it is.");
  }
  pointAtOwnCertificates(root);
  hideCoreutilsLink(path.join(root, 'usr', 'bin'));
}
