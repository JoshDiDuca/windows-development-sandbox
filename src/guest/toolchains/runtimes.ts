// Bun, uv and Deno: single-binary tools from GitHub releases (claude-mem needs Bun and uv).
import fs from 'node:fs';
import path from 'node:path';
import { dryRun, gitRoot, localDir } from '../runtime/paths.js';
import { exists, mkdirp } from '../runtime/fs.js';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { log, warn } from '../runtime/log.js';
import { duringSession } from '../runtime/project-context.js';
import { errMsg } from '../../core/util/errors.js';
import { arch, tool, versionOfAsync, type ToolEnv } from './tool-env.js';
import { installFromGithub } from './install.js';

export interface SingleExeOptions {
  /** Download again even when installed (provisioning.refresh). */
  refresh?: boolean;
  /** Keep the whole archive and put this folder inside it on PATH (default: keep only the folder holding the exe). */
  subdir?: string;
  versionArgs?: string[];
  /** Appended to the summary line, e.g. " (PowerShell 7)". */
  note?: string;
  /** Rough download size for the progress line, e.g. "35 MB". */
  size?: string;
}

/** A tool from one GitHub release archive, into `dir` (atomically), on PATH. */
export async function setupSingleExe(
  env: ToolEnv,
  name: string,
  repo: string,
  pattern: RegExp,
  exeName: string,
  dir: string,
  options: SingleExeOptions = {},
): Promise<void> {
  if (dryRun) {
    log('(dry run) would provision ' + name);
    return;
  }
  const bin = options.subdir ? path.join(dir, options.subdir) : dir;
  const exe = path.join(bin, exeName);
  if (!exists(exe) || options.refresh) {
    const size = options.size ? ', ~' + options.size : '';
    await installFromGithub(repo, pattern, {
      dest: dir,
      what: (a) => name + ' (' + a.name + size + ' once)',
      ...(options.subdir ? {} : { locate: exeName }),
    });
  }
  if (!exists(exe)) throw new Error(exeName + ' missing after installing ' + name);
  env.prepend.push(bin);
  env.summary.push(name + ': ' + (await versionOfAsync(exe, options.versionArgs)) + (options.note ?? ''));
}

export async function setupBun(env: ToolEnv): Promise<void> {
  await setupSingleExe(
    env,
    'bun',
    'oven-sh/bun',
    arch === 'arm64' ? /^bun-windows-aarch64\.zip$/ : /^bun-windows-x64\.zip$/,
    'bun.exe',
    tool('bun', 'bin'),
    { size: '35 MB' },
  );
  // Bun cannot keep its cache or temp files on a mapped folder (EINVAL); they go to the sandbox's own disk. The temp
  // folder must exist: programs compiled with Bun (opencode) unpack their DLLs there and fail when it is missing.
  const cache = path.join(localDir, 'bun-cache');
  const temp = path.join(localDir, 'bun-tmp');
  if (!dryRun) [cache, temp].forEach((dir) => mkdirp(dir));
  Object.assign(env.vars, { BUN_INSTALL: tool('bun'), BUN_INSTALL_CACHE_DIR: cache, BUN_TMPDIR: temp });
  await bunShim(env);
}

/**
 * tools\shims\bun\bun.exe and bunx.exe in front of the real Bun (sandbox/csharp/BunShim.cs): Bun cannot write its
 * lockfile into a mapped folder, so the shim resolves it on the sandbox's disk and copies it back (AGENT_BUN_SHIM=0
 * turns it off).
 */
async function bunShim(env: ToolEnv): Promise<void> {
  const real = tool('bun', 'bin', 'bun.exe');
  if (dryRun || !exists(real)) return;
  try {
    const dir = mkdirp(tool('shims', 'bun'));
    const compiled = await ensureCompiledAsync('bunshim');
    for (const name of ['bun.exe', 'bunx.exe']) fs.copyFileSync(compiled, path.join(dir, name));
    env.prepend.unshift(dir);
    env.vars.AGENT_REAL_BUN = real;
    // bun.exe in front of the BunShim: an install in a workspace first gets a bound node_modules (NodePmShim), then
    // the BunShim runs as before. NodePmShim calls BunShim rather than absorbing it: its mirror logic and tests stay.
    await nodePmShims(env, ['bun'], { AGENT_BUN_SHIM_EXE: path.join(dir, 'bun.exe') });
  } catch (e) {
    warn('bun shim not installed: bun cannot save bun.lock in mapped folders (' + errMsg(e) + ')');
  }
}

/**
 * tools\shims\node-pm\<name>.exe in front of npm, pnpm, yarn or bun (sandbox/csharp/NodePmShim.cs): mapped folders
 * allow no symlinks, so on an install in a workspace project (or with a `file:` dependency) the root node_modules is
 * bound to a local folder first (the build disk, else C:\nvm\local-binds). `real` names the real tools
 * (AGENT_REAL_NPM ...); AGENT_NODE_BIND=0 turns the binding off.
 */
export async function nodePmShims(env: ToolEnv, names: readonly string[], real: Record<string, string>): Promise<void> {
  if (dryRun) return;
  try {
    const dir = mkdirp(tool('shims', 'node-pm'));
    const compiled = await ensureCompiledAsync('nodepmshim');
    for (const name of names) {
      const target = path.join(dir, name + '.exe');
      // A project added later keeps the shims made at boot: a running exe cannot be replaced.
      if (!(duringSession() && exists(target))) fs.copyFileSync(compiled, target);
    }
    if (!env.prepend.includes(dir)) env.prepend.unshift(dir);
    // The Git step sets its own value, which wins, once its copy on the sandbox's disk is made.
    const git = path.join(gitRoot(), 'cmd', 'git.exe');
    Object.assign(env.vars, real, {
      AGENT_BUILD_DISK_EXE: await ensureCompiledAsync('builddisk'),
      ...(exists(git) ? { AGENT_NODE_BIND_GIT: git } : {}),
    });
  } catch (e) {
    warn(
      'node package-manager shim not installed: workspaces and file: dependencies fail on mapped folders (' +
        errMsg(e) +
        ')',
    );
  }
}

export async function setupDeno(env: ToolEnv): Promise<void> {
  await setupSingleExe(
    env,
    'deno',
    'denoland/deno',
    arch === 'arm64' ? /^deno-aarch64-pc-windows-msvc[.]zip$/ : /^deno-x86_64-pc-windows-msvc[.]zip$/,
    'deno.exe',
    tool('deno', 'bin'),
    { size: '40 MB' },
  );
  // `deno install` puts commands in DENO_INSTALL_ROOT/bin: the folder deno.exe is in, already on PATH.
  Object.assign(env.vars, { DENO_DIR: tool('deno-cache'), DENO_INSTALL_ROOT: tool('deno'), DENO_NO_UPDATE_CHECK: '1' });
}

/** Where uv keeps its cache, Pythons and tools (persistent). */
export function uvVars(): Record<string, string> {
  return {
    UV_CACHE_DIR: tool('uv-cache'),
    // The cache is on the data disk, the project elsewhere: uv copied anyway, this only silences its hardlink warning.
    UV_LINK_MODE: 'copy',
    // The sandbox's own Python first; uv downloads one only for a version nothing installed satisfies.
    UV_PYTHON_PREFERENCE: 'system',
    UV_PYTHON_INSTALL_DIR: tool('uv-python'),
    UV_TOOL_DIR: tool('uv-tools'),
    UV_TOOL_BIN_DIR: tool('uv-bin'),
  };
}

export async function setupUv(env: ToolEnv): Promise<void> {
  await setupSingleExe(
    env,
    'uv',
    'astral-sh/uv',
    arch === 'arm64' ? /^uv-aarch64-pc-windows-msvc\.zip$/ : /^uv-x86_64-pc-windows-msvc\.zip$/,
    'uv.exe',
    tool('uv'),
    { size: '20 MB' },
  );
  Object.assign(env.vars, uvVars());
  env.prepend.push(mkdirp(tool('uv-bin')));
}
