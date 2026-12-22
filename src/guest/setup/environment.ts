// The environment every agent session, hook and terminal tab in the sandbox gets.
import fs from 'node:fs';
import path from 'node:path';
import type { ToolEnv } from '../toolchains/index.js';
import { claudeDir, session, stateDir, workspace } from '../runtime/session.js';
import { dataDir, dryRun, isWin, localDir, testMode, toolsDir } from '../runtime/paths.js';
import { exists, mkdirp } from '../runtime/fs.js';
import { execOutputAsync, runScriptWithJson, runScriptWithJsonAsync } from '../runtime/process.js';
import { SYSTEM } from '../../shared/system.js';
import { warn } from '../runtime/log.js';
import { errMsg } from '../../core/util/errors.js';
import { machineLocalStateVars } from '../agents/local-state.js';
import { agentPaths } from '../agents/agent-files.js';
import {
  appendMissing,
  compactPath,
  expandVars,
  isPinnedNodeDir,
  parseRegPath,
  pathContributors,
  PATH_WARN_CHARS,
  pathKey,
  planPath,
  remainingDirs,
  splitPath,
  sessionPath,
} from './path-plan.js';

/** PATH folders (as pathKey) this process already wrote to the machine PATH: adding them again is a no-op. */
const persistedDirs = new Set<string>();

/** Older launch folders have no agentHomes: these two were always set. */
const LEGACY_HOMES: Record<string, string> = { CODEX_HOME: 'codex', GEMINI_CLI_HOME: 'gemini' };

/** Every agent's home variable (CODEX_HOME ...) with the folder it points to in the persistent state. */
const agentHomes = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(session.agentHomes ?? LEGACY_HOMES)
      .filter(([name]) => name !== 'CLAUDE_CONFIG_DIR')
      .map(([name, sub]) => [name, path.join(stateDir, sub)]),
  );

/** Variables agent-sandbox itself sets (besides the toolchains' own). */
const AGENT_VARS = [
  'CLAUDE_CONFIG_DIR',
  'npm_config_cache',
  'npm_config_update_notifier',
  'AGENT_WORKSPACE',
  'AGENT_DATA',
  'AGENT_TOOLS',
  'AGENT_PROJECT',
  'AGENT_SANDBOX',
  'AGENT_SANDBOX_WORKSPACE',
];

/** Whose environment: the launch folder's at boot, or a project registered later (with the boot's base environment). */
export interface EnvTarget {
  workspace: string;
  project: string;
  base: NodeJS.ProcessEnv;
}

export function agentEnv(
  tools: Pick<ToolEnv, 'vars' | 'prepend' | 'append'>,
  target: EnvTarget = { workspace, project: session.project, base: process.env },
): NodeJS.ProcessEnv {
  const homes = agentHomes();
  const env: NodeJS.ProcessEnv = {
    ...target.base,
    ...tools.vars,
    CLAUDE_CONFIG_DIR: claudeDir,
    ...homes,
    ...machineLocalStateVars(),
    npm_config_cache: path.join(toolsDir, 'npm-cache'),
    npm_config_update_notifier: 'false',
    AGENT_WORKSPACE: target.workspace,
    AGENT_DATA: dataDir,
    AGENT_TOOLS: toolsDir,
    AGENT_PROJECT: target.project,
    // For project scripts: "am I in the sandbox, and where is the project?" (stable names; documented).
    AGENT_SANDBOX: '1',
    AGENT_SANDBOX_WORKSPACE: target.workspace,
  };
  const local = Object.keys(machineLocalStateVars());
  for (const dir of [
    env.CLAUDE_CONFIG_DIR,
    ...Object.keys(homes).map((n) => env[n]),
    env.npm_config_cache,
    ...local.map((n) => env[n]),
  ])
    mkdirp(dir as string);
  // The runner's own Node (bootstrap.ps1 puts it first on PATH) is not exposed: `node` is whatever nvm selected.
  const runners = [path.join(toolsDir, 'node'), path.dirname(process.execPath)].map((d) => d.toLowerCase());
  const base = (target.base.PATH ?? '').split(path.delimiter).filter((d) => d && !runners.includes(d.toLowerCase()));
  // The sandbox's commands (agent shims, sbx-db) first; MSVC's link.exe before Git's coreutils link.exe.
  env.PATH = sessionPath({
    commands: path.join(localDir, 'bin'),
    prepend: tools.prepend,
    base,
    append: tools.append,
  }).join(path.delimiter);
  return env;
}

/** Makes the agent environment machine-wide, so new terminal tabs and anything the agent starts see the same tools. */
export async function persistEnvironment(env: NodeJS.ProcessEnv, toolVars: string[], additive = false): Promise<void> {
  if (!isWin || dryRun || testMode) return;
  const vars = Object.fromEntries(
    [...toolVars, ...AGENT_VARS, ...Object.keys(agentHomes()), ...Object.keys(machineLocalStateVars())]
      .filter((n) => env[n] !== undefined)
      .map((n) => [n, env[n] as string]),
  );
  try {
    // Visual Studio done (additive): variables not set yet, new folders at the end of the machine PATH.
    const planned = planPath({
      entries: additive ? (env.PATH ?? '').split(path.delimiter) : [env.PATH ?? '', ...installedAgentDirs()],
      exists,
      drop: (dir) => isPinnedNodeDir(dir, nvmHome()),
    });
    await runScriptWithJsonAsync('set-machine-environment.ps1', 'SettingsFile', {
      vars,
      ...(additive ? { path: null, add: planned } : { path: planned.join(path.delimiter), add: [] }),
      additive,
    });
    for (const dir of planned) persistedDirs.add(pathKey(dir));
  } catch (e) {
    warn('Could not persist the environment machine-wide: ' + errMsg(e));
  }
}

/**
 * Adds variables and PATH folders machine-wide after boot (`sbx-db start`): new terminal tabs see them.
 * additive: for a project registered later. Only variables not set yet, and folders go to the END of PATH, so what
 * the boot project's terminals see never changes; the project's own sessions get its full environment anyway.
 */
export function addMachineEnvironment(vars: Record<string, string>, dirs: string[], additive = false): void {
  if (!isWin || dryRun || testMode) return;
  // Folders that do not exist stay out, and so does a pinned Node version (`nvm use` could not move it).
  const planned = planPath({ entries: dirs, exists, drop: (dir) => isPinnedNodeDir(dir, nvmHome()) });
  try {
    runScriptWithJson('set-machine-environment.ps1', 'SettingsFile', { vars, path: null, add: planned, additive });
  } catch (e) {
    warn('Could not add to the environment: ' + errMsg(e));
  }
}

/** addMachineEnvironment without blocking; folders this process already persisted (the boot's) are not sent again. */
export async function addMachineEnvironmentAsync(
  vars: Record<string, string>,
  dirs: string[],
  additive = false,
): Promise<void> {
  if (!isWin || dryRun || testMode) return;
  const planned = planPath({
    entries: remainingDirs(dirs, persistedDirs),
    exists,
    drop: (dir) => isPinnedNodeDir(dir, nvmHome()),
  });
  if (!Object.keys(vars).length && !planned.length) return;
  try {
    await runScriptWithJsonAsync('set-machine-environment.ps1', 'SettingsFile', {
      vars,
      path: null,
      add: planned,
      additive,
    });
    for (const dir of planned) persistedDirs.add(pathKey(dir));
  } catch (e) {
    warn('Could not add to the environment: ' + errMsg(e));
  }
}

const nvmHome = (): string => path.join(toolsDir, 'nvm');

/** The folder of every configured agent that is installed: its command works in any terminal. */
function installedAgentDirs(): string[] {
  return Object.entries(session.agents ?? {}).flatMap(([name, harness]) => {
    const p = agentPaths(toolsDir, name, harness);
    return (p.exe && exists(p.exe)) || (p.cmd && exists(p.cmd)) ? [p.dir] : [];
  });
}

const MACHINE_ENVIRONMENT_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
const USER_ENVIRONMENT_KEY = 'HKCU\\Environment';

const registryPathAsync = async (key: string): Promise<string> =>
  parseRegPath(await execOutputAsync(SYSTEM.reg(), ['query', key, '/v', 'Path']));

/** Folders found to exist stay known; a missing one is looked at again after this long (an install may add it). */
const MISSING_RECHECK_MS = 10_000;
const foundDirs = new Set<string>();
const missingDirs = new Map<string, number>();
let warnedLong = false;

/**
 * `env` with a compact PATH (compactPath): one async batch of stats for the folders not known yet. Tool folders are
 * never cut for length: over PATH_WARN_CHARS it only warns once, naming the longest folders.
 */
async function compactEnvPath(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const pathName = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const value = env[pathName] ?? '';
  const now = Date.now();
  const todo = [...new Set(splitPath(expandVars(value, env)))].filter((d) => {
    const key = pathKey(d);
    return !foundDirs.has(key) && now - (missingDirs.get(key) ?? 0) >= MISSING_RECHECK_MS;
  });
  await Promise.all(
    todo.map(async (d) => {
      const there = await fs.promises.stat(d).then(
        () => true,
        () => false, // not there: see compactPath for when such an entry is left out
      );
      if (there) foundDirs.add(pathKey(d));
      else missingDirs.set(pathKey(d), now);
    }),
  );
  const folders = compactPath(value, env, (d) => foundDirs.has(pathKey(d)));
  const joined = folders.join(path.delimiter);
  if (joined.length > PATH_WARN_CHARS && !warnedLong) {
    warnedLong = true;
    warn(
      'PATH is ' +
        joined.length +
        ' characters (cmd.exe stops finding programs past 8191). Longest folders: ' +
        pathContributors(folders).join('; '),
    );
  }
  return { ...env, [pathName]: joined };
}

/** `env` with every PATH folder of `registry` that it lacks added at the end (never changes `env`). */
function mergeRegistryPath(env: NodeJS.ProcessEnv, registry: string): NodeJS.ProcessEnv {
  const runner = pathKey(path.join(toolsDir, 'node'));
  const pathName = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  return {
    ...env,
    [pathName]: appendMissing(
      env[pathName] ?? '',
      registry,
      (dir) => pathKey(dir) === runner || isPinnedNodeDir(dir, nvmHome()),
    ),
  };
}

/**
 * The environment for a program the daemon starts (an agent session, `sandbox exec`): its own PATH, plus every machine
 * and user PATH folder added since the daemon started (python, cargo, other agents ...) at the end. Never changes
 * `env`; without Windows it is returned as it is. Not cached: the boot changes the machine PATH while installs finish.
 */
export async function withRegistryPathAsync(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  if (!isWin || dryRun || testMode) return env;
  try {
    const [machine, user] = await Promise.all([
      registryPathAsync(MACHINE_ENVIRONMENT_KEY),
      registryPathAsync(USER_ENVIRONMENT_KEY),
    ]);
    return await compactEnvPath(mergeRegistryPath(env, expandVars(machine + ';' + user, env)));
  } catch (e) {
    warn('Could not read the machine PATH (the session keeps the one it has): ' + errMsg(e));
    return env;
  }
}
