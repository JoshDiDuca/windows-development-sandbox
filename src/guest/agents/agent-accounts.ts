// Named second logins for agents (claude-personal, codex-work ...): which agents can have them and how, the
// saved accounts, their commands and the environment they start with. Tokens are secrets: never printed or logged.
// No side effects on import: the self-test imports this file.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Harness } from '../../core/types.js';
import type { ClaudeLogin } from '../../shared/accounts/claude-logins.js';
import { readBoundedFileAsync } from '../../shared/io/bounded.js';
import { writeJsonAtomicAsync } from '../../shared/io/json.js';
import { agentCommand, posixPath } from './agent-files.js';

/** A token account: the credential goes in one variable and the agent's folder stays shared. */
export interface TokenKind {
  readonly kind: 'token';
  readonly variable: string;
  /** What a valid token starts with (null: any). */
  readonly prefix: string | null;
  /** Shown by `add`: where the owner gets the token (null: the command runs `<agent> setup-token`). */
  readonly howTo: string | null;
  readonly clear: readonly string[];
  readonly shared: string;
}
/** A home account: the agent's whole folder moves to the account's own folder. */
export interface HomeKind {
  readonly kind: 'home';
  /** Variable -> folder below the account's `home` ('' = home itself). */
  readonly homes: Readonly<Record<string, string>>;
  /** Variable -> folder below the account's folder on the sandbox's disk (SQLite). */
  readonly local?: Readonly<Record<string, string>>;
  /** True: the harness's bootReset paths, below the first home variable's folder, are deleted at the first start
   *  of each sandbox. */
  readonly resetMachineBound?: boolean;
  readonly clear: readonly string[];
  /** Shown by `add`: how the first start signs in. */
  readonly signIn: string;
}
export type AccountKind = TokenKind | HomeKind;

export const ACCOUNT_KINDS = {
  claude: {
    kind: 'token',
    variable: 'CLAUDE_CODE_OAUTH_TOKEN',
    prefix: 'sk-ant-oat',
    howTo: null,
    // A claude-<login> tab moves the login file elsewhere: a token account belongs to the main one.
    clear: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'],
    shared: 'conversations, settings and MCP servers',
  },
  amp: {
    kind: 'token',
    variable: 'AMP_API_KEY',
    prefix: null,
    howTo: 'Create an access token at https://ampcode.com/settings, signed in with that account.',
    clear: [],
    shared: 'settings',
  },
  codex: {
    kind: 'home',
    homes: { CODEX_HOME: '' },
    local: { CODEX_SQLITE_HOME: 'sqlite' },
    resetMachineBound: true,
    clear: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    signIn: 'Codex asks you to sign in.',
  },
  gemini: {
    kind: 'home',
    homes: { GEMINI_CLI_HOME: '' },
    clear: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'],
    signIn: 'Gemini asks how to sign in: pick Sign in with Google.',
  },
  copilot: {
    kind: 'home',
    homes: { COPILOT_HOME: '' },
    clear: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
    signIn: 'Type /login in Copilot.',
  },
  crush: {
    kind: 'home',
    homes: { CRUSH_GLOBAL_CONFIG: 'config', CRUSH_GLOBAL_DATA: 'data' },
    clear: [],
    signIn: 'Crush asks for a provider and its key.',
  },
  continue: {
    kind: 'home',
    homes: { CONTINUE_GLOBAL_DIR: '' },
    clear: ['CONTINUE_API_KEY'],
    signIn: 'Continue asks you to sign in.',
  },
  cline: { kind: 'home', homes: { CLINE_DIR: '' }, clear: [], signIn: 'Cline asks you to sign in.' },
  kimi: { kind: 'home', homes: { KIMI_CODE_HOME: '' }, clear: [], signIn: 'Type /login in Kimi.' },
  reasonix: {
    kind: 'home',
    homes: { REASONIX_HOME: '' },
    clear: [],
    signIn: 'Reasonix asks for your provider key.',
  },
} as const satisfies Readonly<Record<string, AccountKind>>;
export type AccountAgent = keyof typeof ACCOUNT_KINDS;

/** Why an agent cannot have accounts (shown by `add` and `agents`). */
export const NOT_SUPPORTED: Readonly<Record<string, string>> = {
  opencode: 'it keeps its sign-in in its conversations database',
  kilo: 'it keeps its sign-in in its conversations database',
  qwen: 'its sign-in folder cannot be moved',
  deepseek: 'its sign-in folder cannot be moved',
  aider: 'it has no account sign-in: give a second key its own agent under harnesses instead',
};

/** The kind of account an agent can have, or null (own entries only: `toString` is not an agent). */
export function accountKind(agent: string): AccountKind | null {
  return Object.hasOwn(ACCOUNT_KINDS, agent) ? (ACCOUNT_KINDS as Readonly<Record<string, AccountKind>>)[agent]! : null;
}

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_NAME = 32;
/** Words a name cannot be: the command's verbs and the agents' own subcommand words. */
export const RESERVED_NAMES = [
  'add',
  'list',
  'remove',
  'run',
  'agents',
  'help',
  'login',
  'logout',
  'auth',
  'update',
  'upgrade',
  'install',
  'uninstall',
  'setup',
  'config',
  'mcp',
  'doctor',
  'version',
  'user',
  'users',
  'account',
  'accounts',
  'code',
  'mem',
  'desktop',
  'cli',
  'exec',
  'resume',
  'serve',
  'server',
  'acp',
] as const;
/** Commands that exist apart from any account (a name making one of these is refused). */
export const KNOWN_COMMANDS = [
  'claude-mem',
  'claude-code',
  'claude-user',
  'claude-desktop',
  'agent-account',
  'sbx-agent',
  'sbx-db',
] as const;

/** Why a name cannot be an account name, or null. */
export function nameProblem(name: string): string | null {
  if (!NAME.test(name) || name.length > MAX_NAME)
    return 'An account name is up to 32 lowercase letters, digits and single hyphens, like personal or work-2.';
  if ((RESERVED_NAMES as readonly string[]).includes(name))
    return '"' + name + '" is a command word: pick another name.';
  return null;
}

/** The command that starts the account: `<agent command>-<name>` (claude-personal, cn-work). */
export function accountCommand(agent: string, harness: Harness, name: string): string {
  return agentCommand(agent, harness).toLowerCase() + '-' + name;
}

/** Why this command cannot be made, or null. `taken` = every command word that exists apart from account shims
 *  (lowercase, no extension): KNOWN_COMMANDS, the configured agents' commands, files found on PATH. */
export function commandProblem(command: string, taken: ReadonlySet<string>): string | null {
  const c = command.toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(c)) return '"' + command + '" is not a command word that can be made.';
  if (taken.has(c)) return '"' + command + '" is already a command here: pick another name.';
  return null;
}

/**
 * A pasted answer as one line: a token wrapped by the terminal it was copied from arrives as several, indented. Lines
 * are trimmed and joined; spaces inside a line stay (and then fail the token check).
 */
export function joinPasted(text: string): string {
  return text
    .replace(/\u001b\[20[01]~/g, '')
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .join('');
}

/** The token as typed or pasted, trimmed; null when it is not one for this kind. */
export function cleanToken(kind: TokenKind, text: string): string | null {
  const t = text.trim();
  if (t.length < 20 || t.length > 500 || /\s/.test(t)) return null;
  return kind.prefix === null || t.startsWith(kind.prefix) ? t : null;
}

export const AccountFileSchema = z.strictObject({
  agent: z
    .string()
    .regex(/^[a-z0-9]+$/)
    .max(40),
  name: z.string().regex(NAME).max(MAX_NAME),
  savedAt: z.string().max(40),
  token: z.string().min(20).max(500).regex(/^\S+$/).optional(),
});
export type AccountFile = z.output<typeof AccountFileSchema>;
export interface Account extends AccountFile {
  readonly kind: AccountKind;
}

const MAX_FILE_BYTES = 64 * 1024;

/** How an old `<state>\claude-users\<name>.json` looked (1.32 - 1.35). */
const LegacyUserSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  token: z.string().max(500).startsWith('sk-ant-oat'),
  savedAt: z.string().max(40),
});

async function readJsonBounded(file: string): Promise<unknown> {
  const bytes = await readBoundedFileAsync(file, MAX_FILE_BYTES);
  if (!bytes) return null;
  try {
    return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

async function subfolders(dir: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    // A link is never followed: only plain folders count.
    return entries
      .filter((e) => e.isDirectory() && !e.isSymbolicLink())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** The saved accounts: `<root>\<agent>\<name>\account.json` (+ `home\` for home kinds). */
export class AgentAccountStore {
  constructor(
    private readonly root: string,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  folder(agent: string, name: string): string {
    return path.join(this.root, agent, name);
  }

  homeDir(agent: string, name: string): string {
    return path.join(this.folder(agent, name), 'home');
  }

  async list(): Promise<Account[]> {
    const accounts: Account[] = [];
    for (const agent of await subfolders(this.root)) {
      const kind = accountKind(agent);
      if (!kind) continue;
      for (const folderName of await subfolders(path.join(this.root, agent))) {
        const parsed = AccountFileSchema.safeParse(
          await readJsonBounded(path.join(this.root, agent, folderName, 'account.json')),
        );
        const f = parsed.success ? parsed.data : null;
        const good =
          f !== null &&
          f.agent === agent &&
          f.name === folderName &&
          (kind.kind === 'token' ? f.token !== undefined : f.token === undefined);
        if (good) accounts.push({ ...f, kind });
        else this.warn('Skipped an unreadable account: ' + agent + '\\' + folderName);
      }
    }
    return accounts;
  }

  async get(agent: string, name: string): Promise<Account | null> {
    if (!accountKind(agent) || nameProblem(name) !== null) return null;
    return (await this.list()).find((a) => a.agent === agent && a.name === name) ?? null;
  }

  /** Saves (or replaces) an account; throws a message without the token when the name or token is not valid. */
  async save(agent: string, name: string, token: string | null): Promise<Account> {
    const kind = accountKind(agent);
    if (!kind) throw new Error(agent + ' cannot have accounts.');
    const problem = nameProblem(name);
    if (problem) throw new Error(problem);
    const clean = kind.kind === 'token' ? (token === null ? null : cleanToken(kind, token)) : null;
    if (kind.kind === 'token' && !clean) throw new Error('That is not a token for ' + agent + '.');
    const file: AccountFile = {
      agent,
      name,
      savedAt: new Date().toISOString(),
      ...(clean ? { token: clean } : {}),
    };
    const folder = this.folder(agent, name);
    await fs.promises.mkdir(folder, { recursive: true });
    if (kind.kind === 'home') {
      const home = this.homeDir(agent, name);
      await fs.promises.mkdir(home, { recursive: true });
      for (const sub of Object.values(kind.homes))
        if (sub) await fs.promises.mkdir(path.join(home, sub), { recursive: true });
    }
    await writeJsonAtomicAsync(path.join(folder, 'account.json'), file);
    return { ...file, kind };
  }

  /** True when the account existed; throws when its folder could not be deleted. */
  async remove(agent: string, name: string): Promise<boolean> {
    if (!accountKind(agent) || nameProblem(name) !== null) return false;
    const folder = this.folder(agent, name);
    try {
      if (!(await fs.promises.lstat(folder)).isDirectory()) return false;
    } catch {
      return false;
    }
    await fs.promises.rm(folder, { recursive: true, force: true });
    const stillThere = await fs.promises.access(folder).then(
      () => true,
      () => false,
    );
    // Git Bash `rm` can fail silently on the share: check.
    if (stillThere) throw new Error('Could not delete ' + folder + ': close the agent if it runs, then try again.');
    return true;
  }

  /** Moves old `claude-users\<name>.json` accounts into this layout; the ones that do not fit stay with a warning. */
  async migrateLegacy(legacyDir: string): Promise<void> {
    try {
      let files: string[];
      try {
        files = (await fs.promises.readdir(legacyDir)).filter((f) => f.toLowerCase().endsWith('.json')).sort();
      } catch {
        return;
      }
      for (const file of files) {
        try {
          await this.migrateOne(legacyDir, file);
        } catch (e) {
          this.warn('Claude account file ' + file + ' was not moved: ' + (e instanceof Error ? e.message : String(e)));
        }
      }
      // Empty now: the old folder goes (a folder with files left in it stays).
      await fs.promises.rmdir(legacyDir).catch(() => undefined);
    } catch (e) {
      this.warn('Could not move the old Claude accounts: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  private async migrateOne(legacyDir: string, file: string): Promise<void> {
    const full = path.join(legacyDir, file);
    const parsed = LegacyUserSchema.safeParse(await readJsonBounded(full));
    if (!parsed.success || parsed.data.name.toLowerCase() + '.json' !== file.toLowerCase()) {
      this.warn('Skipped an unreadable old account file: ' + file);
      return;
    }
    const { name, token } = parsed.data;
    const next = name.toLowerCase().replace(/_/g, '-');
    const existing = nameProblem(next) === null ? await this.get('claude', next) : null;
    // The same token already saved under that name: a leftover of an earlier move, nothing to keep.
    if (existing?.token === token) {
      await fs.promises.rm(full, { force: true });
      return;
    }
    if (nameProblem(next) || existing) {
      this.warn('Claude account "' + name + '" was not moved: add it again with agent-account add claude <name>.');
      return;
    }
    await this.save('claude', next, token);
    await fs.promises.rm(full, { force: true });
  }
}

/** The environment for one start of this account: the caller's, minus the variables that would outrank the
 *  account (any case), plus the account's own. Never mutates `base`. */
export function accountEnv(
  base: NodeJS.ProcessEnv,
  account: Account,
  dirs: { readonly home: string; readonly local: string },
): NodeJS.ProcessEnv {
  const own: Record<string, string> = {};
  const kind = account.kind;
  if (kind.kind === 'token') {
    if (account.token) own[kind.variable] = account.token;
  } else {
    for (const [v, sub] of Object.entries(kind.homes)) own[v] = sub ? path.join(dirs.home, sub) : dirs.home;
    for (const [v, sub] of Object.entries(kind.local ?? {})) own[v] = path.join(dirs.local, sub);
  }
  const drop = new Set([...kind.clear, ...Object.keys(own)].map((v) => v.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!drop.has(k.toUpperCase())) env[k] = v;
  return Object.assign(env, own);
}

/** The first line of every shim this file writes: how sync knows its own files. */
export const SHIM_MARKER = '@rem agent-account';
export interface Runner {
  readonly node: string;
  readonly script: string;
}

/** `<command>.cmd` for one account. */
export function accountShimText(agent: string, name: string, runner: Runner): string {
  return (
    SHIM_MARKER +
    ' ' +
    agent +
    ' ' +
    name +
    '\r\n@"' +
    runner.node +
    '" "' +
    runner.script +
    '" run ' +
    agent +
    ' ' +
    name +
    ' %*\r\n'
  );
}

/** `agent-account.cmd` and the `claude-user.cmd` alias. */
export function managerShimText(runner: Runner, legacy: boolean): string {
  return (
    SHIM_MARKER + '\r\n@"' + runner.node + '" "' + runner.script + '" ' + (legacy ? '--claude-user ' : '') + '%*\r\n'
  );
}

/**
 * The same command for Git Bash, which does not run a `.cmd` by its bare name: an sh file without extension, marked on
 * its second line.
 */
export function shellShim(command: string, runner: Runner, args: readonly string[]): ShimPlan {
  return {
    file: command,
    text: [
      '#!/bin/sh',
      SH_MARKER,
      'exec "' + posixPath(runner.node) + '" "' + runner.script + '" ' + args.map((a) => a + ' ').join('') + '"$@"',
      '',
    ].join('\n'),
  };
}
const SH_MARKER = '# agent-account';

export interface ShimPlan {
  readonly file: string;
  readonly text: string;
}

/** The commands of the logins saved on the PC: `<command>.cmd` and the Git Bash file, running `run-login <name>`. */
export function planLoginShims(
  logins: readonly ClaudeLogin[],
  taken: ReadonlySet<string>,
  runner: Runner,
): { shims: ShimPlan[]; skipped: { login: ClaudeLogin; reason: string }[] } {
  const shims: ShimPlan[] = [];
  const skipped: { login: ClaudeLogin; reason: string }[] = [];
  const used = new Set<string>();
  for (const login of logins) {
    const problem =
      commandProblem(login.command, taken) ?? (used.has(login.command) ? login.command + ' is used twice' : null);
    if (problem) {
      skipped.push({ login, reason: problem });
      continue;
    }
    used.add(login.command);
    shims.push({
      file: login.command + '.cmd',
      text:
        SHIM_MARKER +
        ' login ' +
        login.name +
        '\r\n@"' +
        runner.node +
        '" "' +
        runner.script +
        '" run-login ' +
        login.name +
        ' %*\r\n',
    });
    shims.push(shellShim(login.command, runner, ['run-login', login.name]));
  }
  return { shims, skipped };
}

/** Every shim the saved accounts need: `<command>.cmd`, and `claude-user-<name>.cmd` for Claude accounts. Accounts of
 *  agents that are not configured, or whose command is taken, are left out and returned in `skipped`. A command a
 *  saved login has (`loginCommands`) is the login's: such an account is only `claude-user-<name>`. */
export function planShims(
  accounts: readonly Account[],
  agents: Readonly<Record<string, Harness>>,
  taken: ReadonlySet<string>,
  runner: Runner,
  loginCommands: ReadonlySet<string> = new Set(),
): { shims: ShimPlan[]; skipped: { account: Account; reason: string }[] } {
  const shims: ShimPlan[] = [];
  const skipped: { account: Account; reason: string }[] = [];
  const used = new Set<string>();
  const legacy: Account[] = [];
  for (const account of accounts) {
    const harness = Object.hasOwn(agents, account.agent) ? agents[account.agent] : undefined;
    if (!harness) {
      skipped.push({ account, reason: account.agent + ' is not turned on' });
      continue;
    }
    const command = accountCommand(account.agent, harness, account.name);
    if (loginCommands.has(command)) {
      skipped.push({ account, reason: command + ' starts the login of that name saved on your PC' });
      if (account.agent === 'claude') legacy.push(account);
      continue;
    }
    const problem =
      commandProblem(command, taken) ?? (used.has(command) ? command + ' is used by another account' : null);
    if (problem) {
      skipped.push({ account, reason: problem });
      continue;
    }
    used.add(command);
    shims.push({ file: command + '.cmd', text: accountShimText(account.agent, account.name, runner) });
    shims.push(shellShim(command, runner, ['run', account.agent, account.name]));
    if (account.agent === 'claude') legacy.push(account);
  }
  // The old claude-user-<name> command: only where no account's own command or other command has that name.
  for (const account of legacy) {
    const command = 'claude-user-' + account.name;
    if (used.has(command) || taken.has(command)) continue;
    used.add(command);
    shims.push({ file: command + '.cmd', text: accountShimText(account.agent, account.name, runner) });
    shims.push(shellShim(command, runner, ['run', account.agent, account.name]));
  }
  return { shims, skipped };
}

/** True when the first bytes of a file in the bin folder show that this file wrote it (1.32's form included). */
export function isOwnShim(file: string, head: string): boolean {
  if (head.startsWith(SHIM_MARKER) && /^[ \r\n]/.test(head.slice(SHIM_MARKER.length))) return true;
  if (head.startsWith('#!/bin/sh\n' + SH_MARKER + '\n')) return true;
  return /^claude-user-[A-Za-z0-9_-]+\.cmd$/i.test(file) && head.startsWith('@claude-user ');
}

async function readHead(file: string): Promise<string | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(file, 'r');
    const buffer = Buffer.alloc(64);
    const { bytesRead } = await handle.read(buffer, 0, 64, 0);
    return buffer.subarray(0, bytesRead).toString('latin1');
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** The command words of the files in `binDir` that this file did not write (lowercase, no extension). */
export async function foreignCommands(binDir: string): Promise<string[]> {
  let files: string[] = [];
  try {
    files = await fs.promises.readdir(binDir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const f of files) {
    const head = await readHead(path.join(binDir, f));
    if (head === null || !isOwnShim(f, head)) out.push(path.parse(f).name.toLowerCase());
  }
  return out;
}

/** Writes the planned shims and deletes this file's old shims that are no longer planned. A file this code did not
 *  write is never deleted or overwritten (returned, so the caller can say so). */
export async function syncShims(binDir: string, shims: readonly ShimPlan[]): Promise<string[]> {
  await fs.promises.mkdir(binDir, { recursive: true });
  const planned = new Set(shims.map((s) => s.file.toLowerCase()));
  const kept: string[] = [];
  for (const f of await fs.promises.readdir(binDir)) {
    const extension = path.extname(f).toLowerCase();
    if ((extension !== '.cmd' && extension !== '') || planned.has(f.toLowerCase())) continue;
    const head = await readHead(path.join(binDir, f));
    if (head !== null && isOwnShim(f, head)) await fs.promises.rm(path.join(binDir, f), { force: true });
  }
  for (const s of shims) {
    const file = path.join(binDir, s.file);
    const head = await readHead(file);
    if (head !== null && !isOwnShim(s.file, head)) {
      kept.push(s.file);
      continue;
    }
    await fs.promises.writeFile(file, s.text);
  }
  return kept;
}

/** `agent-account list`: Agent, Name, Command, Saved (date, or the PC for `logins`). Never a token. */
export function accountTable(
  accounts: readonly Account[],
  commandOf: (a: Account) => string,
  logins: readonly ClaudeLogin[] = [],
): string {
  if (!accounts.length && !logins.length) return 'No accounts saved. Add one with: agent-account add <agent> <name>';
  const rows = [
    ...logins.map((l) => ['claude', l.name, l.command, 'saved on this PC']),
    ...accounts.map((a) => [a.agent, a.name, commandOf(a), a.savedAt.slice(0, 10)]),
  ];
  const head = ['Agent', 'Name', 'Command', 'Saved'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)) + 2);
  const line = (cells: readonly string[]): string => cells.map((c, i) => (i < 3 ? c.padEnd(widths[i]!) : c)).join('');
  return [line(head), ...rows.map(line)].join('\n');
}

/** `agent-account agents`: one line per supported agent, then the ones that cannot, with why. */
export function agentsTable(): string {
  const lines = ['Agents that can have accounts:'];
  for (const [agent, kind] of Object.entries(ACCOUNT_KINDS as Readonly<Record<string, AccountKind>>)) {
    const how =
      kind.kind === 'token'
        ? 'a login token; shares ' + kind.shared + ' with the main login'
        : 'its own folder; sign in once in its first start';
    lines.push('  ' + agent.padEnd(10) + how);
  }
  lines.push('', 'Agents that cannot:');
  for (const [agent, why] of Object.entries(NOT_SUPPORTED)) lines.push('  ' + agent.padEnd(10) + why);
  return lines.join('\n');
}

/** `claude-user ...` (1.32 grammar) as `agent-account ...` arguments. */
export function legacyArguments(argv: readonly string[]): string[] {
  const [verb, ...rest] = argv;
  if (verb === undefined || verb === 'list') return ['list', 'claude'];
  if (verb === 'add' || verb === 'remove') return [verb, 'claude', ...rest];
  if (verb === 'help' || verb === '--help') return ['help'];
  return ['run', 'claude', verb, ...rest];
}
