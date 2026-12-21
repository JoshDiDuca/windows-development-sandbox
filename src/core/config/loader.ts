import fs from 'node:fs';
import path from 'node:path';
import _ from 'lodash';
import type { Config, LoadedConfig } from '../types.js';
import { ConfigSchema, describeIssues } from '../schema/index.js';
import { expandVariables, fail, homeDir, readJsonc } from '../util/index.js';
import { DEFAULTS } from './defaults.js';
import { dropRetired } from './retired.js';

/** Per-user folder for config and hooks. Survives reinstalling the npm package. */
export function userDir(): string {
  return process.env.AGENT_SANDBOX_HOME ?? path.join(homeDir(), '.agent-sandbox');
}
export function userConfigPath(): string {
  return path.join(userDir(), 'config.json');
}

/** Per-machine folder of an all-users install: %ProgramData%\AgentSandbox, or AGENT_SANDBOX_MACHINE_HOME (tests). */
export function machineRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_SANDBOX_MACHINE_HOME ?? path.join(env.ProgramData ?? 'C:\\ProgramData', 'AgentSandbox');
}
export function machineConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(machineRoot(env), 'config.json');
}

/**
 * The machine file, merged over the defaults and validated like a user file. Every user of the PC reads it, so the
 * folders in it must be full paths (after %VARIABLES% expand), never relative to someone's folder.
 */
function readMachineConfig(file: string): { config: Config; ignored: string[] } | null {
  // existsSync says false on "access denied": a user not yet in the group would silently get the defaults.
  try {
    fs.accessSync(file, fs.constants.R_OK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'EACCES' || code === 'EPERM')
      fail(
        'Cannot read the settings for this PC in ' + file + '.',
        'Sign out of Windows and in again after being added to the Agent Sandbox Users group.',
      );
    throw e;
  }
  const raw = readJsonc<unknown>(file);
  const { config, ignored } = validateConfigLenient(mergeConfig(DEFAULTS, raw), file);
  const folders: [string, string][] = config.mappings.map((m, i) => ['mappings[' + i + '].host', m.host]);
  if (_.has(raw, 'storage.root')) folders.push(['storage.root', config.storage.root]);
  const relative = folders.find(([, value]) => !path.isAbsolute(expandVariables(value)));
  if (relative)
    fail(
      file +
        ' is not valid:\n  - ' +
        relative[0] +
        ': "' +
        relative[1] +
        '" must be a full path (e.g. C:\\ProgramData\\...).',
      'Give the full path in the machine config.',
    );
  return { config, ignored };
}

/**
 * Deep merge where arrays (and anything that is not a plain object) replace instead of merging element by element.
 * The retired settings of `extra` are dropped here, so every settings file that is read goes through one place.
 */
export function mergeConfig<T>(base: T, extra: unknown): T {
  return _.mergeWith(_.cloneDeep(base), dropRetired(extra), (_target: unknown, source: unknown) =>
    Array.isArray(source) ? source : undefined,
  );
}

/** Validates a full config; throws one readable error listing every problem. */
export function validateConfig(config: unknown, source: string): Config {
  const parsed = ConfigSchema.safeParse(config);
  if (!parsed.success) fail(source + ' is not valid:\n  - ' + describeIssues(parsed.error).join('\n  - '));
  return parsed.data;
}

/**
 * The settings the schema does not know, and the config without them. Only when EVERY problem is an unknown key: any
 * other problem leaves the config as it is (and fails as always). Newer versions add settings; an older version must
 * still start with a file that has them, so it ignores them instead of refusing the whole file.
 */
export function withoutUnknownKeys(
  config: unknown,
  parsedBefore: ReturnType<typeof ConfigSchema.safeParse> = ConfigSchema.safeParse(config),
): { config: unknown; ignored: string[] } {
  const parsed = parsedBefore;
  if (
    parsed.success ||
    !parsed.error.issues.every((issue) => issue.code === 'unrecognized_keys') ||
    !newerVersionHere()
  )
    return { config, ignored: [] };
  const copy = _.cloneDeep(config);
  const ignored: string[] = [];
  for (const issue of parsed.error.issues) {
    if (issue.code !== 'unrecognized_keys') continue;
    for (const key of issue.keys) {
      const at = [...issue.path.map(String), key];
      _.unset(copy, at);
      ignored.push(at.join('.'));
    }
  }
  return { config: copy, ignored };
}

/** validateConfig, except that settings this version does not know are ignored and listed (never rewritten). */
export function validateConfigLenient(config: unknown, source: string): { config: Config; ignored: string[] } {
  const parsed = ConfigSchema.safeParse(config);
  // The happy path parses once.
  if (parsed.success) return { config: parsed.data, ignored: [] };
  const { config: known, ignored } = withoutUnknownKeys(config, parsed);
  if (ignored.length) {
    const again = ConfigSchema.safeParse(known);
    if (again.success) return { config: again.data, ignored };
  }
  // Anything else (or a file with other problems too) reports all of them, the unknown keys included.
  return { config: validateConfig(config, source), ignored: [] };
}

let newerCheck: () => boolean = () => false;
let newerAnswer: boolean | null = null;

/**
 * Whether a NEWER version has been on this PC (the CLI sets it from the install record and the settings snapshots;
 * core does not read the install). Only then are settings this version does not know ignored: they are the newer
 * version's. Otherwise an unknown setting is a typo and the file is refused, as before. Asked once, and only when a
 * file has an unknown key.
 */
export function setNewerVersionCheck(check: () => boolean): void {
  newerCheck = check;
  newerAnswer = null;
}

function newerVersionHere(): boolean {
  newerAnswer ??= newerCheck();
  return newerAnswer;
}

/**
 * Layers, lowest first: built-in defaults, the machine file (%ProgramData%\AgentSandbox\config.json, when present), the
 * user file (--config, %AGENT_SANDBOX_CONFIG%, else ~/.agent-sandbox/config.json). Each file (JSON with comments) only
 * needs the keys it changes; the user file wins.
 */
export function loadConfig(explicitPath?: string): LoadedConfig {
  const requested = explicitPath ?? process.env.AGENT_SANDBOX_CONFIG;
  const full = path.resolve(requested ?? userConfigPath());
  const userFile = fs.existsSync(full) ? full : null;
  if (!userFile && requested)
    fail(
      'Config file not found: ' + full,
      'Check the --config path or AGENT_SANDBOX_CONFIG, or create one with: sandbox config init',
    );
  const machineFile = machineConfigPath();
  const machineRead = readMachineConfig(machineFile);
  const machine = machineRead?.config ?? null;
  const lowest = machine ?? structuredClone(DEFAULTS);
  const layers = { machine: machine ? machineFile : null, user: userFile };
  const machineIgnored = machineRead?.ignored ?? [];
  if (!userFile) return { config: lowest, configPath: null, base: userDir(), layers, ignoredKeys: machineIgnored };
  const user = validateConfigLenient(mergeConfig(lowest, readJsonc<unknown>(userFile)), userFile);
  return {
    config: user.config,
    configPath: userFile,
    base: path.dirname(userFile),
    layers,
    ignoredKeys: [...machineIgnored, ...user.ignored],
  };
}

export function assertNoGuestOverlap(mappings: { guest: string }[]): void {
  const normal = mappings.map((m) => m.guest.replace(/\\+$/, '').toLowerCase());
  normal.forEach((a, i) =>
    normal.slice(i + 1).forEach((b, j) => {
      if (a === b || a.startsWith(b + '\\') || b.startsWith(a + '\\'))
        fail(
          'Two folders map to overlapping places in the sandbox: ' +
            mappings[i].guest +
            ' and ' +
            mappings[i + 1 + j].guest +
            '.',
          'Give each mapping its own guest folder (one must not be inside the other).',
        );
    }),
  );
}
