// Every saved Claude login as its own command, claude-<name> (docs/design/claude-saved-logins-2026-12.md): what the PC
// hands the sandbox, the command each login gets, and the login keys of Claude's .credentials.json. Pure, web-safe: no
// Node built-ins.
import { z } from 'zod';
import { anthropicKeyProblem } from './anthropic.js';

export const CLAUDE_LOGINS_FOLDER = 'claude-logins'; // below state\, and below C:\nvm\
export const MAX_CLAUDE_LOGINS = 64;
/**
 * A login is a pair of files in one folder: the token, and Claude's state file, whose `oauthAccount` says whose it is.
 * The main login's folder is state\claude; every other subscription's is state\claude-logins\<folder>.
 */
export const CLAUDE_LOGIN_FILE = '.credentials.json';
export const CLAUDE_STATE_FILE = '.claude.json';
/**
 * state\claude-logins\main-tab.json, written by the sandbox: a claude-<name> tab may be using the main folder. Only its
 * presence counts. Without it a switch needs no answer from the sandbox.
 */
export const CLAUDE_MAIN_TAB_FILE = 'main-tab.json';
export const MAX_CLAUDE_LOGIN_BYTES = 1024 * 1024;
export const MAX_CLAUDE_STATE_BYTES = 256 * 1024 * 1024;
/** Claude writes the two files of a /login apart: a new token is attributed once both have been still this long. */
export const CLAUDE_PAIR_SETTLE_MS = 5000;
const Folder = z
  .string()
  .max(48)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);

export const ClaudeLoginSchema = z
  .strictObject({
    /** The saved login's name, as the owner typed it. */
    name: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
    command: z
      .string()
      .max(48)
      .regex(/^claude-[a-z0-9]+(-[a-z0-9]+)*$/),
    /** Its folder below state\claude-logins (two names of one login share it). */
    folder: Folder,
    kind: z.enum(['subscription', 'console', 'api-key']),
    apiKey: z
      .string()
      .max(512)
      .refine((k) => anthropicKeyProblem(k) === null)
      .optional(),
    /** Whose a subscription is (ids only): a tab on another account's token can be told. */
    account: z
      .strictObject({ accountUuid: z.string().max(64).optional(), organizationUuid: z.string().max(64).optional() })
      .optional(),
  })
  .refine((l) => (l.kind === 'subscription') === (l.apiKey === undefined));
export type ClaudeLogin = z.output<typeof ClaudeLoginSchema>;

export const ClaudeLoginsSchema = z.strictObject({
  /**
   * The folder of the subscription the main Claude uses now. null: none is known, or the PC is about to change main:
   * every claude-<name> tab must be off the main folder before you answer.
   */
  active: Folder.nullable(),
  logins: z.array(ClaudeLoginSchema).max(MAX_CLAUDE_LOGINS),
  /** Folders whose login you removed. A folder that is only missing from `logins` has no command, no more. */
  removed: z.array(Folder).max(256).default([]),
});
export type ClaudeLogins = z.output<typeof ClaudeLoginsSchema>;

/**
 * state\claude-logins\<folder>\account.json, written by the sandbox. `refresh`: SHA-256 of the refresh token.
 * @deprecated removed in the last commit of the fix
 */
export const ClaudeLoginOwnerSchema = z.strictObject({
  refresh: z.string().regex(/^[0-9a-f]{64}$/),
  oauthAccount: z.looseObject({}),
});

export type LoginCommand = { readonly command: string } | { readonly problem: string };

/** Commands other things already answer to; so is everything below claude-user- (`agent-account` logins). */
const RESERVED = new Set(['claude-mem', 'claude-code', 'claude-user', 'claude-desktop']);

function commandFor(name: string): LoginCommand {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  if (!slug) return { problem: 'The name has no letter or digit to make a command of: rename the login.' };
  const command = 'claude-' + slug;
  if (RESERVED.has(command) || command.startsWith('claude-user-'))
    return { problem: command + ' is reserved: rename the login.' };
  return { command };
}

/** Section 4.6 for a whole list. Sorts the names itself, so the order given does not matter. */
export function loginCommands(names: readonly string[]): ReadonlyMap<string, LoginCommand> {
  const commands = new Map<string, LoginCommand>();
  const owners = new Map<string, string>();
  for (const name of [...names].sort()) {
    const result = commandFor(name);
    if ('problem' in result) {
      commands.set(name, result);
      continue;
    }
    const owner = owners.get(result.command);
    if (owner === undefined) owners.set(result.command, name);
    commands.set(
      name,
      owner === undefined
        ? result
        : { problem: result.command + ' already starts the login "' + owner + '": rename this one.' },
    );
  }
  return commands;
}

/** What of `.credentials.json` belongs to the login; the rest (MCP server sign-ins) stays where it is. */
const LOGIN_KEYS = ['claudeAiOauth', 'organizationUuid'] as const;

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const token = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** The login in a .credentials.json, or null when there is none or its tokens are blank. */
export function usableLogin(credentials: unknown): { refreshToken: string | null; expiresAt: number | null } | null {
  const oauth = record(record(credentials)?.claudeAiOauth);
  if (!oauth) return null;
  const refreshToken = token(oauth.refreshToken);
  if (refreshToken === null && token(oauth.accessToken) === null) return null;
  const expiresAt = typeof oauth.expiresAt === 'number' && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : null;
  return { refreshToken, expiresAt };
}

export type ClaudeOwner = NonNullable<ClaudeLogin['account']>;
export type OwnerMatch = 'same' | 'different' | 'unknown';

/** Whose a pair is, from its state file; null: not known (no file, no oauthAccount, no account id in it). */
export function claudeOwner(state: unknown): ClaudeOwner | null {
  const given = record(record(state)?.oauthAccount);
  const id = (v: unknown): string | undefined => (typeof v === 'string' && v && v.length <= 64 ? v : undefined);
  const accountUuid = id(given?.accountUuid);
  const organizationUuid = id(given?.organizationUuid);
  if (!accountUuid) return null;
  return { accountUuid, ...(organizationUuid ? { organizationUuid } : {}) };
}

/** The same person in another organization is another account. */
export function compareOwner(a: ClaudeOwner | null | undefined, b: ClaudeOwner | null | undefined): OwnerMatch {
  if (!a?.accountUuid || !b?.accountUuid) return 'unknown';
  if (a.organizationUuid && b.organizationUuid && a.organizationUuid !== b.organizationUuid) return 'different';
  return a.accountUuid === b.accountUuid ? 'same' : 'different';
}

/** `saved`'s login keys put into `current`; everything else in `current` stays. Without a readable one, `saved`. */
export function withLogin(current: unknown, saved: unknown): unknown {
  const kept = record(current);
  if (!kept) return saved;
  const next = { ...kept };
  for (const key of LOGIN_KEYS) {
    delete next[key];
    const value = record(saved)?.[key];
    if (value !== undefined) next[key] = value;
  }
  return next;
}

/** `current` without its login keys; null when nothing is left. */
export function withoutLogin(current: unknown): Record<string, unknown> | null {
  const next = { ...record(current) };
  for (const key of LOGIN_KEYS) delete next[key];
  return Object.keys(next).length ? next : null;
}
