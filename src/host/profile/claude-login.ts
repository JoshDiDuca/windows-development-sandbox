// A Claude login as files. Claude Code keeps three kinds (checked against Claude Code 2.1.296):
// - a subscription (/login with Claude Pro, Max, Team ...): `claudeAiOauth` in .credentials.json;
// - a Console login (/login with a Claude Console account): Claude makes an API key and keeps it as `primaryApiKey` in
//   .claude.json (not in .credentials.json), with the last 20 characters in `customApiKeyResponses.approved`;
// - an API key of your own (ANTHROPIC_API_KEY): goes where a Console key goes, so Claude uses it without asking.
// Plus the `oauthAccount` block of .claude.json (the e-mail). Claude uses a subscription over a `primaryApiKey`, so a
// key login goes in with no `claudeAiOauth` next to it, and a subscription goes in with no `primaryApiKey`.
// The sandbox's copies are guest-written: read without following links and size-capped; links are replaced, never
// written through. A key read from the sandbox must have the shape of an API key.
import fs from 'node:fs';
import path from 'node:path';
import {
  anthropicKeyProblem,
  CLAUDE_LOGIN_FILE,
  CLAUDE_PAIR_SETTLE_MS,
  CLAUDE_STATE_FILE,
  claudeOwner,
  compareOwner,
  MAX_CLAUDE_LOGIN_BYTES,
  MAX_CLAUDE_STATE_BYTES,
  usableLogin,
} from '../../shared/accounts/index.js';
import { assertTestWritable } from '../test-guard.js';
import { hostDataFolder, hostDataRoot } from '../storage/index.js';
import { readBoundedFile } from '../../shared/io/index.js';
import { assertNoLinks, fail, fileExists, isLink, removeLink, tryReadJson, writeJson } from '../../core/util/index.js';

/** subscription: claude.ai OAuth; console: the key a Console login made; api-key: a key you gave. */
export type LoginKind = 'subscription' | 'console' | 'api-key';
export const LOGIN_KINDS = ['subscription', 'console', 'api-key'] as const satisfies readonly LoginKind[];

export interface Login {
  readonly kind: LoginKind;
  /** The text of .credentials.json (a subscription); null for a key. */
  readonly credentials: unknown;
  readonly oauthAccount: unknown;
  /** The API key (console and api-key). */
  readonly apiKey?: string;
}

/** How a login is looked for. */
export interface CaptureOptions {
  /** Only an API key (skip a subscription found next to it). */
  readonly keyOnly?: boolean;
  /** ANTHROPIC_API_KEY of this PC: the last place looked at (--from-host only). */
  readonly envKey?: string | null;
}

/** What is wrong with a typed or found API key (any Claude Console key), or null. Never quotes the key. */
export const apiKeyProblem = anthropicKeyProblem;

/** The most of a key that is ever shown: its prefix (sk-ant-...abcd, skt-ant-...abcd), then its last 4 characters. */
export function maskApiKey(key: string): string {
  const prefix = /^[A-Za-z0-9]{1,8}-[A-Za-z]{1,8}-/.exec(key)?.[0] ?? '';
  return prefix + '...' + key.slice(-4);
}

/** What Claude Code records in customApiKeyResponses for a key it may use (its last 20 characters). */
function approvalOf(key: string): string {
  return key.trim().slice(-20);
}

/** A subscription login: .credentials.json with a token in `claudeAiOauth` (a refused renewal blanks them). */
export function hasSubscription(credentials: unknown): boolean {
  return usableLogin(credentials) !== null;
}

export interface LoginFiles {
  readonly claudeDir: string;
  readonly globalStateFile: string;
}

export const MAX_LOGIN_BYTES = MAX_CLAUDE_LOGIN_BYTES;
/** .claude.json holds per-project state and can be large; still capped so a hostile file cannot exhaust memory. */
export const MAX_STATE_BYTES = MAX_CLAUDE_STATE_BYTES;
/** Caches tied to an account (Claude deletes these on /logout). */
const ACCOUNT_CACHES = ['remote-settings.json', 'policy-limits.json', 'policy-limits.json.stamp.json'] as const;

export function sandboxClaudeDir(dataPath: string): string {
  return path.join(hostDataFolder(dataPath, 'state'), 'claude');
}

export function emailOf(oauthAccount: unknown): string | null {
  const email = (oauthAccount as { emailAddress?: unknown } | null)?.emailAddress;
  return typeof email === 'string' ? email.slice(0, 200) : null;
}

const parseJson = (bytes: Buffer): unknown => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) as unknown;

/** Reads a JSON file that may be sandbox-written: no links, size-capped. */
export function readUntrusted(file: string, max: number): unknown {
  const bytes = readBoundedFile(file, max);
  if (!bytes) return null;
  try {
    return parseJson(bytes);
  } catch {
    return null; // not JSON: nothing in it can be used
  }
}

/**
 * A file the sandbox writes: null when there is none (missing, a link, oversized, or unreadable while nothing can be
 * writing it). Throws when it is there and cannot be read now, so it is not taken for "none".
 */
export function readLive(file: string, running: () => boolean, max = MAX_LOGIN_BYTES): unknown {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > max) return null;
    const bytes = readBoundedFile(file, max);
    if (bytes) return parseJson(bytes);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
  }
  // Half written by a running Claude, or damaged: only the second may be written over.
  if (running()) throw new Error('A login file in the sandbox cannot be read yet.');
  return null;
}

/** A login in one folder: the token, and Claude's state file, which says whose it is. */
export interface Pair {
  readonly credentials: unknown;
  readonly login: ReturnType<typeof usableLogin>;
  /** The oauthAccount block of the state file, read on each call (that file is large); null when it names nobody. */
  oauthAccount(): unknown;
  /**
   * Claude writes the two files of a /login apart: how long until both have been still long enough to belong together
   * (0: they do, or nothing is writing them). Ask after reading both.
   */
  unsettledMs(): number;
}

export function pairAt(dir: string, running: () => boolean): Pair {
  const credentials = readLive(path.join(dir, CLAUDE_LOGIN_FILE), running);
  return {
    credentials,
    login: usableLogin(credentials),
    oauthAccount: () => {
      const state = readLive(path.join(dir, CLAUDE_STATE_FILE), running, MAX_STATE_BYTES);
      return (state as { oauthAccount?: unknown } | null)?.oauthAccount ?? null;
    },
    unsettledMs: () => {
      if (!running()) return 0;
      let left = 0;
      for (const name of [CLAUDE_LOGIN_FILE, CLAUDE_STATE_FILE])
        try {
          const age = Date.now() - fs.lstatSync(path.join(dir, name)).mtimeMs;
          left = Math.max(left, Math.min(CLAUDE_PAIR_SETTLE_MS, CLAUDE_PAIR_SETTLE_MS - age));
        } catch {
          // A file that is not there is not being written.
        }
      return left;
    },
  };
}

/**
 * The login currently in a Claude config folder (+ its global state file), whichever kind it is: a subscription first
 * (Claude uses it over a key), then a Console or API key in `primaryApiKey`, then `envKey`.
 */
export function readLogin(claudeDir: string, globalStateFile: string, how: CaptureOptions = {}): Login {
  const credentials = readUntrusted(path.join(claudeDir, '.credentials.json'), MAX_LOGIN_BYTES);
  const state = readUntrusted(globalStateFile, MAX_STATE_BYTES) as {
    oauthAccount?: unknown;
    primaryApiKey?: unknown;
  } | null;
  const oauthAccount = state?.oauthAccount ?? null;
  if (!how.keyOnly && hasSubscription(credentials)) return { kind: 'subscription', credentials, oauthAccount };
  const managed = typeof state?.primaryApiKey === 'string' ? state.primaryApiKey.trim() : null;
  if (managed !== null && apiKeyProblem(managed) === null)
    return { kind: oauthAccount ? 'console' : 'api-key', credentials: null, oauthAccount, apiKey: managed };
  const envKey = how.envKey?.trim();
  if (envKey && apiKeyProblem(envKey) === null)
    return { kind: 'api-key', credentials: null, oauthAccount: null, apiKey: envKey };
  return how.keyOnly
    ? fail(
        'No Claude API key found in ' + claudeDir + (how.envKey === undefined ? '.' : ' or in ANTHROPIC_API_KEY.'),
        'Sign in to Claude with a Claude Console account first, or save a key you type: sandbox account save <name> --api-key',
      )
    : fail(
        'No Claude login found in ' + claudeDir + '.',
        'Sign in to Claude first (inside the sandbox, or on this PC with --from-host), then save it again.',
      );
}

/** customApiKeyResponses with `add` approved, or `remove` taken off the approved list (Claude's own shape). */
function approvals(state: Record<string, unknown>, change: { add?: string; remove?: string }): Record<string, unknown> {
  const given = (state.customApiKeyResponses ?? {}) as { approved?: unknown; rejected?: unknown };
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const add = change.add === undefined ? undefined : approvalOf(change.add);
  const remove = change.remove === undefined ? undefined : approvalOf(change.remove);
  if (add === undefined && !strings(given.approved).includes(remove ?? '')) return state;
  const approved = strings(given.approved).filter((k) => k !== add && k !== remove);
  return {
    ...state,
    customApiKeyResponses: {
      approved: add === undefined ? approved : [...approved, add],
      rejected: strings(given.rejected).filter((k) => k !== add),
    },
  };
}

/** The sandbox's .claude.json for a subscription: no `primaryApiKey` (Claude would ask about it), its e-mail block. */
export function subscriptionState(state: Record<string, unknown>, oauthAccount: unknown): Record<string, unknown> {
  const { primaryApiKey, ...rest } = state;
  const cleaned = typeof primaryApiKey === 'string' ? approvals(rest, { remove: primaryApiKey }) : rest;
  return oauthAccount ? { ...cleaned, oauthAccount } : cleaned;
}

/** The sandbox's .claude.json for a key: the key where a Console login keeps it, approved, with its e-mail block. */
export function keyState(
  state: Record<string, unknown>,
  apiKey: string,
  oauthAccount: unknown,
): Record<string, unknown> {
  const { primaryApiKey, oauthAccount: _outgoing, ...rest } = state;
  const cleaned = typeof primaryApiKey === 'string' ? approvals(rest, { remove: primaryApiKey }) : rest;
  return { ...approvals(cleaned, { add: apiKey }), primaryApiKey: apiKey, ...(oauthAccount ? { oauthAccount } : {}) };
}

/**
 * Takes the subscription out of the sandbox's .credentials.json (Claude would use it over the key); the rest of the
 * file (MCP server logins) stays. A file that cannot be read holds no login worth keeping and goes.
 */
export function dropSubscription(claudeDir: string): void {
  const file = path.join(claudeDir, '.credentials.json');
  assertTestWritable(file);
  if (isLink(file)) return removeLink(file);
  if (!fs.existsSync(file)) return;
  const credentials = readUntrusted(file, MAX_LOGIN_BYTES);
  if (typeof credentials !== 'object' || credentials === null || Array.isArray(credentials))
    return fs.rmSync(file, { force: true });
  const { claudeAiOauth: _login, ...rest } = credentials as Record<string, unknown>;
  if (Object.keys(rest).length) writeSandboxJson(file, rest);
  else fs.rmSync(file, { force: true });
}

/** The sandbox's Claude login files (refuses when the data folder holds a link on the way). */
export function sandboxLogin(dataPath: string): LoginFiles {
  assertNoLinks(hostDataRoot(dataPath), sandboxClaudeDir(dataPath));
  return {
    claudeDir: sandboxClaudeDir(dataPath),
    globalStateFile: path.join(sandboxClaudeDir(dataPath), '.claude.json'),
  };
}

/**
 * The sandbox is about to copy this PC's login into a main folder that holds none: main's state file is made to name
 * this PC's account first (nobody, when that is not known). False: it could not be, and it names another account or
 * cannot be read, so the login must not be handed over.
 */
export function ownPcLogin(dataPath: string, globalStateFile: string): boolean {
  let target: string | null = null;
  try {
    const files = sandboxLogin(dataPath);
    if (fileExists(path.join(files.claudeDir, CLAUDE_LOGIN_FILE))) return true;
    target = files.globalStateFile;
    const current = readUntrusted(target, MAX_STATE_BYTES) as Record<string, unknown> | null;
    if (current === null && fileExists(target) && !isLink(target)) return false;
    const { oauthAccount: before, ...rest } = current ?? {};
    const pc = tryReadJson<{ oauthAccount?: unknown }>(globalStateFile)?.oauthAccount;
    if (pc === undefined && before === undefined) return true;
    fs.mkdirSync(files.claudeDir, { recursive: true });
    writeSandboxJson(target, pc === undefined ? rest : { ...rest, oauthAccount: pc });
    return true;
  } catch {
    // Not written: only a state file that names nobody is harmless, Claude fills it in at its first start.
    if (target === null) return false;
    if (!fileExists(target)) return true;
    const current = readUntrusted(target, MAX_STATE_BYTES) as { oauthAccount?: unknown } | null;
    return current !== null && current.oauthAccount === undefined;
  }
}

/**
 * Makes the state file of `dir` name `oauthAccount` when it names nobody or somebody else; the rest of it stays. True
 * when it was written. A file that is there and cannot be read is not replaced.
 */
export function rightOwner(dir: string, oauthAccount: unknown, running: () => boolean): boolean {
  const owner = claudeOwner({ oauthAccount });
  if (!owner) return false;
  const file = path.join(dir, CLAUDE_STATE_FILE);
  const current = readLive(file, running, MAX_STATE_BYTES) as Record<string, unknown> | null;
  if (current === null && fs.existsSync(file) && !isLink(file)) return false;
  if (compareOwner(claudeOwner(current), owner) === 'same') return false;
  writeSandboxJson(file, { ...current, oauthAccount });
  return true;
}

/** Replaces a file that may be a sandbox-planted link instead of writing through it. */
export function writeSandboxJson(file: string, value: unknown): void {
  assertTestWritable(file);
  if (isLink(file)) removeLink(file);
  writeJson(file, value);
}

/** Removes the previous account's caches; otherwise its org policy could linger. A link is removed, not followed. */
export function clearAccountCaches(claudeDir: string): void {
  for (const cache of ACCOUNT_CACHES) {
    const file = path.join(claudeDir, cache);
    if (isLink(file)) removeLink(file);
    else fs.rmSync(file, { force: true });
  }
}
