// Your Claude settings from this PC, staged into the launch folder for the sandbox with secrets stripped.
import fs from 'node:fs';
import path from 'node:path';
import type { ClaudeProfileConfig, ProfileResult } from '../../core/types.js';
import { dirExists, ensureDir, fileExists, homeDir, readJson, writeJson } from '../../core/util/index.js';
import { stripMcpServers, stripSettings, type SecretsConfig } from './secrets.js';

const MAX_BYTES = 250 * 1024 * 1024;

/** One real file of a tree, relative to its root (with the times the sandbox's mirror compares). */
interface TreeFile {
  readonly rel: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly atime: Date;
  readonly mtime: Date;
}

/**
 * Every real file under `dir` that `keep` allows, in one walk. A link inside it (even a loop or a dead one) is neither
 * followed nor listed; `keep` sees folders too, so a refused folder is not entered.
 */
function listTree(dir: string, keep: (full: string) => boolean = () => true, base: string = dir): TreeFile[] {
  const files: TreeFile[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (!keep(full)) continue;
    if (entry.isDirectory()) files.push(...listTree(full, keep, base));
    else if (entry.isFile()) {
      const stat = fs.statSync(full);
      files.push({
        rel: path.relative(base, full),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        atime: stat.atime,
        mtime: stat.mtime,
      });
    }
  }
  return files;
}

const totalSize = (files: readonly TreeFile[]): number => files.reduce((sum, f) => sum + f.size, 0);

/** Plugin leftovers Claude never reads: interrupted clones (temp_*) and marketplace backups. */
function isPluginJunk(parts: readonly string[]): boolean {
  const top = parts[0]?.toLowerCase();
  const name = parts[1]?.toLowerCase() ?? '';
  return (
    parts.length >= 2 &&
    (top === 'cache' || top === 'marketplaces') &&
    (name.startsWith('temp_') || name.endsWith('.backup') || name.endsWith('.staging'))
  );
}

/**
 * Which parts of your plugins folder are staged, as a filter over full paths. Everything Claude needs to load a plugin
 * (installed_plugins.json, marketplaces, the plugin cache) is kept; when that is over the size cap, git history
 * (`.git`) and then `node_modules` are left out, and the guest's plugins restore what they need on first use.
 */
export function pluginFilter(source: string, level: 0 | 1 | 2): (full: string) => boolean {
  return (full: string): boolean => {
    if (full === source) return true;
    const parts = path.relative(source, full).split(path.sep);
    if (isPluginJunk(parts)) return false;
    if (level >= 1 && parts.includes('.git')) return false;
    if (level >= 2 && parts.includes('node_modules')) return false;
    return true;
  };
}

/** Whether a file (path relative to the plugins folder, junk already left out) is kept at this trim level. */
function keptAtLevel(rel: string, level: 0 | 1 | 2): boolean {
  const parts = rel.split(path.sep);
  return !(level >= 1 && parts.includes('.git')) && !(level >= 2 && parts.includes('node_modules'));
}

/** The least trimmed level at which these files (listed with pluginFilter level 0) fit the cap, or null. */
function trimLevelOf(files: readonly TreeFile[]): 0 | 1 | 2 | null {
  for (const level of [0, 1, 2] as const) {
    if (totalSize(files.filter((f) => keptAtLevel(f.rel, level))) <= MAX_BYTES) return level;
  }
  return null;
}

/** The least trimmed level at which the plugins folder fits the cap, or null when even the most trimmed does not. */
export function pluginTrimLevel(source: string): 0 | 1 | 2 | null {
  return trimLevelOf(listTree(source, pluginFilter(source, 0)));
}

/**
 * One file into the launch folder: a hard link to the same file of the previous launch when it is still the same
 * (size and time as on this PC, within a millisecond: copying a time rounds it), else a copy that keeps the times
 * (the sandbox's mirror copies only what changed).
 *
 * Linking is safe because the other end is never a file on this PC and never writable by the sandbox: launch folders
 * are written once by this host and mapped read-only into the sandbox (the sandbox mirrors them by copying), and no
 * code changes a staged file afterwards; pruning a launch folder removes one link and leaves the other's data. Never
 * link anything that is mapped writable (claude-mem stores, data folders): that would let the sandbox write into a PC
 * file. A link that fails (another drive, too many links) falls back to a copy.
 */
function stageFile(from: string, to: string, file: TreeFile, earlier: string | null): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (earlier) {
    const before = path.join(earlier, file.rel);
    try {
      const stat = fs.lstatSync(before);
      if (stat.isFile() && stat.size === file.size && Math.abs(stat.mtimeMs - file.mtimeMs) < 2) {
        fs.linkSync(before, to);
        return;
      }
    } catch {
      // Not there, or no link possible: copied below.
    }
  }
  fs.copyFileSync(from, to);
  fs.utimesSync(to, file.atime, file.mtime);
}

function validJson(file: string): boolean {
  try {
    JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return true;
  } catch {
    return false;
  }
}

export function hostClaudeDir(settings: ClaudeProfileConfig): string {
  return settings.hostDir === 'auto'
    ? (process.env.CLAUDE_CONFIG_DIR ?? path.join(homeDir(), '.claude'))
    : settings.hostDir;
}

export function hostGlobalStateFile(settings: ClaudeProfileConfig): string {
  if (settings.globalStateFile !== 'auto') return settings.globalStateFile;
  return process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
    : path.join(homeDir(), '.claude.json');
}

/**
 * What of your .claude.json the sandbox gets: everything except secrets and other projects. API keys and the account
 * block stay on this PC (logins travel only through `sandbox account`), and of the per-project entries only
 * this workspace's (with its MCP servers) is kept; other projects' entries can hold their MCP servers' tokens.
 */
export function sandboxGlobalState(state: Record<string, unknown>, workspaceHost: string): Record<string, unknown> {
  const { primaryApiKey: _key, customApiKeyResponses: _responses, oauthAccount: _account, projects, ...rest } = state;
  const same = (key: string): boolean =>
    key.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() ===
    workspaceHost.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const own = Object.entries((projects ?? {}) as Record<string, unknown>).filter(([key]) => same(key));
  return { ...rest, projects: Object.fromEntries(own) };
}

/**
 * Copies SELECTED Claude settings from this PC into the launch folder. Conversation history is handled
 * separately by history.ts (it needs path translation), and the login only travels when copyCredentials is on.
 */
export function stageClaudeProfile(
  settings: ClaudeProfileConfig,
  launchPath: string,
  workspaceHost: string,
  secrets: SecretsConfig,
  /** The launch folder before this one (see previousLaunchPath in launch/generate.ts), or null. */
  previousLaunch: string | null = null,
): ProfileResult {
  const result: ProfileResult = { hostDir: null, staged: [], skipped: [], credentials: false, secretsRemoved: [] };
  if (!settings.enabled) return result;
  const hostDir = hostClaudeDir(settings);
  result.hostDir = hostDir;
  const target = path.join(launchPath, 'claude-profile');
  ensureDir(target);

  // The login goes only through copyCredentials (a project file asking for it is flagged); include never copies it.
  const items = settings.include.filter((name) => name.toLowerCase() !== '.credentials.json');
  if (settings.copyCredentials) items.push('.credentials.json');
  for (const name of items) {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') {
      result.skipped.push(name + ' (invalid name)');
      continue;
    }
    const source = path.join(hostDir, name);
    const destination = path.join(target, name);
    if (fileExists(source)) {
      if (name.toLowerCase().endsWith('.json') && !validJson(source)) {
        result.skipped.push(name + ' (invalid JSON on host; fix or remove it)');
        continue;
      }
      // Claude's settings can carry credentials in "env" and commands that fetch them; those stay here.
      if (/^settings(.local)?.json$/i.test(name))
        writeJson(
          destination,
          stripSettings(readJson<Record<string, unknown>>(source), secrets, result.secretsRemoved),
        );
      else fs.copyFileSync(source, destination);
    } else if (dirExists(source)) {
      const isPlugins = name === 'plugins';
      const listed = listTree(source, isPlugins ? pluginFilter(source, 0) : undefined);
      const level = isPlugins ? trimLevelOf(listed) : totalSize(listed) > MAX_BYTES ? null : 0;
      if (level === null) {
        result.skipped.push(name + ' (over 250 MB)');
        continue;
      }
      const staged = listed.filter((f) => keptAtLevel(f.rel, level));
      fs.mkdirSync(destination, { recursive: true });
      const earlier = previousLaunch ? path.join(previousLaunch, 'claude-profile', name) : null;
      for (const file of staged)
        stageFile(path.join(source, file.rel), path.join(destination, file.rel), file, earlier);
    } else {
      result.skipped.push(name + ' (not found)');
      continue;
    }
    result.staged.push(name);
    if (name === '.credentials.json') result.credentials = true;
  }

  if (settings.globalStateFile !== '') {
    const globalFile = hostGlobalStateFile(settings);
    if (!fileExists(globalFile)) result.skipped.push('.claude.json (not found)');
    else if (!validJson(globalFile)) result.skipped.push('.claude.json (invalid JSON on host)');
    else {
      writeJson(
        path.join(target, '.claude.json'),
        stripMcpServers(
          sandboxGlobalState(readJson<Record<string, unknown>>(globalFile), workspaceHost),
          secrets,
          result.secretsRemoved,
        ),
      );
      result.staged.push('.claude.json');
    }
  }
  return result;
}
