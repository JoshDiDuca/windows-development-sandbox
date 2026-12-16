// Claude accounts for the sandbox: one saved long-lived token per account (`claude setup-token`), so several
// accounts can run at once in different tabs on the same Claude folder. The token is a secret: never printed, never
// logged. No side effects on import: the self-test imports this file.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedFile } from '../../shared/io/bounded.js';
import { writeJsonAtomic } from '../../shared/io/json.js';

const MAX_FILE_BYTES = 64 * 1024;
export const RESERVED_NAMES = ['add', 'list', 'remove', 'help'] as const;
const NAME = /^[A-Za-z0-9_-]{1,40}$/;

export const ClaudeUserSchema = z.object({
  name: z.string().regex(NAME),
  token: z.string().max(500).startsWith('sk-ant-oat'),
  savedAt: z.string().max(40),
});
export type ClaudeUser = z.output<typeof ClaudeUserSchema>;

/** Why a name cannot be an account, or null when it can. */
export function nameProblem(name: string): string | null {
  if (!NAME.test(name)) return 'An account name is 1 to 40 letters, digits, "-" or "_".';
  if ((RESERVED_NAMES as readonly string[]).includes(name.toLowerCase()))
    return '"' + name + '" is a command word: pick another name.';
  return null;
}

/** The token as typed or pasted, trimmed; null when it does not look like a `claude setup-token` token. */
export function cleanToken(text: string): string | null {
  const t = text.trim();
  return t.length <= 500 && t.startsWith('sk-ant-oat') && !/\s/.test(t) ? t : null;
}

/** Variable names that would override the account's token in Claude. */
const OVERRIDES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];

/** The environment for one Claude process of this account (the caller's, minus what would override the token). */
export function accountEnv(base: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!OVERRIDES.includes(k.toUpperCase())) env[k] = v;
  env.CLAUDE_CODE_OAUTH_TOKEN = token;
  return env;
}

/** The text of `claude-user-<name>.cmd`. */
export function accountShimText(name: string): string {
  return '@claude-user ' + name + ' %*\r\n';
}

/** The text of `claude-user.cmd`. */
export function claudeUserCommandText(install: { node: string; script: string }): string {
  return '@"' + install.node + '" "' + install.script + '" %*\r\n';
}

const SHIM = /^claude-user-[A-Za-z0-9_-]+\.cmd$/i;

/** Writes `claude-user-<name>.cmd` for every account and removes the ones whose account is gone. */
export function syncAccountShims(binDir: string, names: readonly string[]): void {
  const wanted = new Set(names.map((n) => 'claude-user-' + n.toLowerCase() + '.cmd'));
  let present: string[] = [];
  try {
    present = fs.readdirSync(binDir);
  } catch {
    // No folder yet: nothing stale to remove.
  }
  for (const file of present)
    if (SHIM.test(file) && !wanted.has(file.toLowerCase())) fs.rmSync(path.join(binDir, file), { force: true });
  for (const n of names) fs.writeFileSync(path.join(binDir, 'claude-user-' + n + '.cmd'), accountShimText(n));
}

/** The saved accounts: one `<name>.json` each in `dir` (next to Claude's own folder, never inside it). */
export class ClaudeUserStore {
  constructor(
    private readonly dir: string,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  list(): ClaudeUser[] {
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.toLowerCase().endsWith('.json'));
    } catch {
      return [];
    }
    const users: ClaudeUser[] = [];
    for (const file of files.sort()) {
      const bytes = readBoundedFile(path.join(this.dir, file), MAX_FILE_BYTES);
      let parsed: ClaudeUser | null = null;
      try {
        const r = ClaudeUserSchema.safeParse(bytes ? JSON.parse(bytes.toString('utf8')) : null);
        parsed = r.success ? r.data : null;
      } catch {
        parsed = null;
      }
      if (!parsed || parsed.name.toLowerCase() + '.json' !== file.toLowerCase())
        this.warn('Skipped an unreadable account file: ' + file);
      else users.push(parsed);
    }
    return users;
  }

  get(name: string): ClaudeUser | null {
    return this.list().find((u) => u.name.toLowerCase() === name.toLowerCase()) ?? null;
  }

  /** Saves (or replaces) an account; throws a message without the token when the name or token is not valid. */
  save(name: string, token: string): ClaudeUser {
    const problem = nameProblem(name);
    if (problem) throw new Error(problem);
    const clean = cleanToken(token);
    if (!clean) throw new Error('That is not a Claude token (it starts with sk-ant-oat).');
    const existing = this.get(name);
    const user: ClaudeUser = { name: existing?.name ?? name, token: clean, savedAt: new Date().toISOString() };
    writeJsonAtomic(path.join(this.dir, user.name.toLowerCase() + '.json'), user);
    return user;
  }

  /** True when the account existed. */
  remove(name: string): boolean {
    const user = this.get(name);
    if (!user) return false;
    fs.rmSync(path.join(this.dir, user.name.toLowerCase() + '.json'), { force: true });
    return true;
  }
}

/** The aligned `claude-user list` text. */
export function accountTable(users: readonly ClaudeUser[]): string {
  if (!users.length) return 'No accounts saved. Add one with: claude-user add <name>';
  const width = Math.max(4, ...users.map((u) => u.name.length)) + 2;
  return ['Name'.padEnd(width) + 'Saved', ...users.map((u) => u.name.padEnd(width) + u.savedAt.slice(0, 10))].join(
    '\n',
  );
}
