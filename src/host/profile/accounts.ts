// Several Claude logins for the sandbox. Each account is a saved copy of Claude's .credentials.json (a subscription) or
// an Anthropic API key (one a Console login made, or one you gave), plus the `oauthAccount` block of .claude.json, kept
// in host-only storage (<storage>\accounts, never mapped into a sandbox) and encrypted with Windows DPAPI
// (host/secrets): only the name, e-mail, date, kind and a key's last 4 characters are readable in the file. Accounts
// saved before that were plain; they are encrypted the first time they are read.
// Switching writes them into the sandbox's persistent Claude state, where Claude itself keeps that kind of login
// (claude-login.ts); when the sandbox is running the agent is then restarted in place with --continue so the
// conversation carries on.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ANTHROPIC_KEY_HINT } from '../../shared/accounts/index.js';
import { isSafeFileName } from '../../shared/paths/index.js';
import { JsonFile } from '../../shared/io/index.js';
import { storageOf } from '../storage/index.js';
import { errMsg, fail, fileExists, isLink } from '../../core/util/index.js';
import { SecretStore } from '../secrets/index.js';
import { PluginShare } from './plugin-share.js';
import { claudeMarks, compareClaude, isOlder, KEPT_PREFIX, keptName, preferred } from './login-identity.js';
import {
  apiKeyProblem,
  clearAccountCaches,
  dropSubscription,
  emailOf,
  keyState,
  LOGIN_KINDS,
  maskApiKey,
  MAX_STATE_BYTES,
  readLogin,
  sandboxClaudeDir,
  readUntrusted,
  sandboxLogin,
  subscriptionState,
  writeSandboxJson,
  hasSubscription,
  MAX_LOGIN_BYTES,
  type CaptureOptions,
  type Login,
  type LoginFiles,
  type LoginKind,
} from './claude-login.js';

export interface Account {
  readonly name: string;
  readonly savedAt: string;
  readonly email: string | null;
  readonly kind: LoginKind;
  /** sk-ant-...abcd for a key; null for a subscription. */
  readonly keyHint: string | null;
  readonly credentials: unknown;
  readonly oauthAccount: unknown;
  readonly apiKey?: string;
}
export interface AccountRow {
  readonly name: string;
  readonly email: string | null;
  readonly isDefault: boolean;
  readonly isActive: boolean;
  readonly savedAt: string;
  /** Claude accounts only. */
  readonly kind?: LoginKind;
  readonly keyHint?: string | null;
  /** Agents with a providers file (opencode): the provider ids the login holds, never a value. */
  readonly providers?: string[];
}

const NAME = /^[A-Za-z0-9_-]{1,40}$/;
/** A plain file from before accounts were encrypted (always a subscription). */
const AccountSchema = z.object({
  name: z.string().regex(NAME),
  savedAt: z.string().max(64),
  email: z.string().max(200).nullable(),
  credentials: z.looseObject({}),
  oauthAccount: z.unknown(),
});
const IndexSchema = z.object({
  default: z.string().regex(NAME).optional(),
  active: z.record(z.string().max(200), z.string().regex(NAME)).optional(),
});
type Index = z.output<typeof IndexSchema>;
/** On disk: the readable details and the sealed login ({ credentials, oauthAccount, apiKey }). */
const SealedSchema = z.object({
  name: z.string().regex(NAME),
  savedAt: z.string().max(64),
  email: z.string().max(200).nullable(),
  /** Missing in accounts saved before keys could be: a subscription. */
  kind: z.enum(LOGIN_KINDS).optional(),
  keyHint: z.string().regex(ANTHROPIC_KEY_HINT).optional(),
  sealed: z.string().max(200000),
});
type Stored = z.output<typeof SealedSchema> | z.output<typeof AccountSchema>;
const StoredSchema = z.union([SealedSchema, AccountSchema]) as unknown as z.ZodType<Stored>;
const isSealed = (s: Stored): s is z.output<typeof SealedSchema> => 'sealed' in s;
/** What the sealed part holds. */
const LoginSchema = z.object({
  credentials: z.unknown(),
  oauthAccount: z.unknown(),
  apiKey: z.string().max(512).optional(),
});
/** What lists need: no decryption. */
export interface AccountMeta {
  readonly name: string;
  readonly savedAt: string;
  readonly email: string | null;
  readonly kind: LoginKind;
  readonly keyHint: string | null;
}

export function accountsDir(storageRoot: string): string {
  return path.join(storageRoot, 'accounts');
}
function dataName(dataPath: string): string {
  return path.basename(dataPath);
}
function indexFile(storageRoot: string): JsonFile<Index> {
  return new JsonFile(IndexSchema, path.join(accountsDir(storageRoot), 'index.json'));
}
function readIndex(storageRoot: string): Index {
  return indexFile(storageRoot).read() ?? {};
}
function updateIndex(storageRoot: string, change: (index: Index) => Index): void {
  indexFile(storageRoot).write(change(readIndex(storageRoot)));
}

function setActive(dataPath: string, name: string): void {
  updateIndex(storageOf(dataPath), (i) => ({ ...i, active: { ...i.active, [dataName(dataPath)]: name } }));
}

/** A file name of its own: not "index" (the index file), not a Windows device name such as con or nul. */
function validName(name: string): boolean {
  return NAME.test(name) && name.toLowerCase() !== 'index' && isSafeFileName(name + '.json');
}
function assertName(name: string): void {
  if (!validName(name))
    fail('Invalid account name "' + name + '".', 'Use letters, numbers, - and _ only (max 40), e.g. work or personal.');
}
/** What of `.credentials.json` belongs to the account; the rest (MCP server logins) stays with the sandbox. */
const LOGIN_KEYS = ['claudeAiOauth', 'organizationUuid'] as const;

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** The account's login keys put into the sandbox's `.credentials.json`; without a readable one, the saved file. */
function withLogin(current: unknown, saved: unknown): unknown {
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

/** What became of the login the sandbox held before a switch. */
interface Kept {
  /** The saved account it belongs to, or null when it was nobody's and is now kept as a new one. */
  readonly owner: string | null;
}

/** The saved Claude logins under <storage>\accounts, and which one each sandbox data folder uses. */
export class AccountStore {
  /** What the last activate() did with the shared plugins (a problem there never stops the switch). */
  pluginNote: string | null = null;
  /** What the last activate() has to say about the login it replaced. */
  loginNotes: string[] = [];

  /** @param sharePlugins claudeProfile.sharePluginsAcrossAccounts: carry Claude plugins to the account switched to */
  constructor(
    private readonly storageRoot: string,
    private readonly sharePlugins = false,
    private readonly secrets: SecretStore = SecretStore.standard(storageRoot),
  ) {}

  /** With the setting on: refreshes the shared plugin set from this data set, or fills this data set from it. */
  syncPlugins(dataPath: string): void {
    this.shareStep(dataPath, sandboxClaudeDir(dataPath));
  }

  private shareStep(dataPath: string, claudeDir: string): void {
    this.pluginNote = null;
    if (!this.sharePlugins) return;
    try {
      const result = PluginShare.in(this.storageRoot).sync(dataPath, claudeDir);
      if (result === 'restored') this.pluginNote = 'Claude plugins were copied in from your other accounts.';
    } catch (e) {
      this.pluginNote = 'Claude plugins were not copied: ' + errMsg(e);
    }
  }

  private file(name: string): JsonFile<Stored> {
    return new JsonFile(StoredSchema, path.join(accountsDir(this.storageRoot), name + '.json'));
  }

  private seal(account: Account): z.output<typeof SealedSchema> {
    const { name, savedAt, email, kind, keyHint, credentials, oauthAccount, apiKey } = account;
    return {
      name,
      savedAt,
      email,
      kind,
      ...(keyHint ? { keyHint } : {}),
      sealed: this.secrets.sealJson({ credentials, oauthAccount, ...(apiKey ? { apiKey } : {}) }),
    };
  }

  private store(name: string, login: Login): Account {
    const account: Account = {
      name,
      savedAt: new Date().toISOString(),
      email: emailOf(login.oauthAccount),
      keyHint: login.apiKey ? maskApiKey(login.apiKey) : null,
      ...login,
    };
    this.file(name).write(this.seal(account));
    return account;
  }

  /** The saved account's name, date, e-mail and kind (nothing is decrypted). */
  meta(name: string): AccountMeta | null {
    const stored = validName(name) ? this.file(name).read() : null;
    if (!stored) return null;
    const sealed = isSealed(stored) ? stored : null;
    return {
      name: stored.name,
      savedAt: stored.savedAt,
      email: stored.email,
      kind: sealed?.kind ?? 'subscription',
      keyHint: sealed?.keyHint ?? null,
    };
  }

  /**
   * The saved account with its login decrypted. A plain file from an older version is encrypted on the spot (it stays
   * readable when that fails).
   */
  read(name: string): Account | null {
    const stored = validName(name) ? this.file(name).read() : null;
    if (!stored) return null;
    if (isSealed(stored)) {
      const login = LoginSchema.parse(this.secrets.openJson(stored.sealed));
      const kind = stored.kind ?? 'subscription';
      if (kind !== 'subscription' && (login.apiKey === undefined || apiKeyProblem(login.apiKey) !== null))
        fail('The saved account "' + name + '" holds no usable API key.', 'Remove it and save the key again.');
      return {
        name: stored.name,
        savedAt: stored.savedAt,
        email: stored.email,
        kind,
        keyHint: stored.keyHint ?? null,
        credentials: login.credentials,
        oauthAccount: login.oauthAccount,
        ...(kind === 'subscription' ? {} : { apiKey: login.apiKey }),
      };
    }
    const plain: Account = { ...stored, kind: 'subscription', keyHint: null };
    try {
      this.file(name).write(this.seal(plain));
    } catch {
      // Could not encrypt now (DPAPI unavailable): the old plain file stays and is tried again next time.
    }
    return plain;
  }

  /** Encrypts every account still saved as plain text (older versions); returns how many it did. */
  sealLegacy(): number {
    const dir = accountsDir(this.storageRoot);
    if (!fs.existsSync(dir)) return 0;
    let done = 0;
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json') && x !== 'index.json')) {
      const name = f.slice(0, -5);
      const stored = validName(name) ? this.file(name).read() : null;
      if (!stored || isSealed(stored)) continue;
      this.read(name);
      const after = this.file(name).read();
      if (after && isSealed(after)) done++;
    }
    return done;
  }

  defaultName(): string | null {
    return readIndex(this.storageRoot).default ?? null;
  }

  /** The account a data folder uses (kept in the index of the storage folder that data folder is in). */
  activeFor(dataPath: string): string | null {
    return readIndex(storageOf(dataPath)).active?.[dataName(dataPath)] ?? null;
  }

  list(dataPath: string): AccountRow[] {
    const dir = accountsDir(this.storageRoot);
    if (!fs.existsSync(dir)) return [];
    this.sealLegacy();
    const def = this.defaultName();
    const active = this.activeFor(dataPath);
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json') && f !== 'index.json')
      .map((f) => this.meta(f.slice(0, -5)))
      .filter((a): a is AccountMeta => a !== null)
      .map((a) => ({
        name: a.name,
        email: a.email,
        isDefault: a.name === def,
        isActive: a.name === active,
        savedAt: a.savedAt,
        kind: a.kind,
        keyHint: a.keyHint,
      }));
  }

  /**
   * Saves the sandbox's current login (or this PC's, with fromHost) under `name`, whichever kind it is (`how.keyOnly`:
   * only an API key; `how.envKey`: this PC's ANTHROPIC_API_KEY when nothing else is found).
   */
  save(dataPath: string, name: string, fromHost: LoginFiles | null, how: CaptureOptions = {}): Account {
    assertName(name);
    const source = fromHost ?? sandboxLogin(dataPath);
    return this.keep(dataPath, name, readLogin(source.claudeDir, source.globalStateFile, how), !fromHost);
  }

  /** Saves an API key you gave (typed in) under `name`. */
  saveApiKey(dataPath: string, name: string, apiKey: string): Account {
    assertName(name);
    const key = apiKey.trim();
    const problem = apiKeyProblem(key);
    if (problem) fail('That is not an Anthropic API key.', problem);
    return this.keep(dataPath, name, { kind: 'api-key', credentials: null, oauthAccount: null, apiKey: key }, false);
  }

  private keep(dataPath: string, name: string, login: Login, fromSandbox: boolean): Account {
    const account = this.store(name, login);
    if (fromSandbox) setActive(dataPath, name);
    if (!this.defaultName()) this.setDefault(name);
    return account;
  }

  /** Every saved account that can be opened (one that cannot is left alone). */
  private saved(): Account[] {
    const dir = accountsDir(this.storageRoot);
    if (!fs.existsSync(dir)) return [];
    const accounts: Account[] = [];
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json') || f === 'index.json') continue;
      try {
        const account = this.read(f.slice(0, -5));
        if (account) accounts.push(account);
      } catch {
        // Sealed for another Windows user or damaged: it matches nothing and is not touched.
      }
    }
    return accounts;
  }

  /** Saves a login nobody had saved under a new name: a switch never destroys it. */
  private aside(login: Login): string {
    const name = keptName((n) => fs.existsSync(this.file(n).file));
    this.store(name, login);
    return name;
  }

  /**
   * Saves the sandbox's subscription back where it belongs, before it is replaced: to the account with the same
   * tokens or the same identity (never over a newer copy), else as a new account. Claude rotates the tokens while it
   * runs, so the saved copy may no longer work.
   */
  private keepSubscription(live: Login, active: string | null): Kept {
    const marks = claudeMarks(live.credentials, live.oauthAccount);
    const saved = this.saved().filter((a) => a.kind === 'subscription');
    const marksOf = (a: Account): ReturnType<typeof claudeMarks> => claudeMarks(a.credentials, a.oauthAccount);
    let owners = saved.filter((a) => [...marksOf(a).secrets].some((s) => marks.secrets.has(s)));
    if (!owners.length) owners = saved.filter((a) => compareClaude(marks, marksOf(a)) === 'same');
    const owner = preferred(owners, active);
    if (!owner) return { owner: null };
    const oauthAccount = marks.ids.size ? live.oauthAccount : owner.oauthAccount;
    const changed =
      JSON.stringify([live.credentials, oauthAccount]) !== JSON.stringify([owner.credentials, owner.oauthAccount]);
    if (changed && !isOlder(marks, marksOf(owner)))
      this.store(owner.name, { kind: 'subscription', credentials: live.credentials, oauthAccount });
    return { owner: owner.name };
  }

  /** An API key made or approved inside the sandbox that no account holds is kept too. */
  private keepKey(state: Record<string, unknown>): void {
    const key = typeof state.primaryApiKey === 'string' ? state.primaryApiKey.trim() : null;
    if (key === null || apiKeyProblem(key) !== null || this.saved().some((a) => a.apiKey === key)) return;
    const oauthAccount = state.oauthAccount ?? null;
    const name = this.aside({
      kind: oauthAccount ? 'console' : 'api-key',
      credentials: null,
      oauthAccount,
      apiKey: key,
    });
    this.loginNotes.push('The API key the sandbox used was not saved yet. It is kept as "' + name + '".');
  }

  /**
   * Keeps the sandbox's login before `target` replaces it. True: leave the sandbox's login as it is, because
   * `target` is already the active account and nothing says whether the live login is it (the saved copy may be
   * older).
   */
  private keepLive(
    credentials: unknown,
    state: Record<string, unknown>,
    target: Account,
    active: string | null,
  ): boolean {
    this.keepKey(state);
    if (!hasSubscription(credentials)) return false;
    const live: Login = { kind: 'subscription', credentials, oauthAccount: state.oauthAccount ?? null };
    const marks = claudeMarks(live.credentials, live.oauthAccount);
    const { owner } = this.keepSubscription(live, active);
    const unclear =
      target.name === active &&
      target.kind === 'subscription' &&
      (owner === null || owner.startsWith(KEPT_PREFIX)) &&
      owner !== target.name &&
      compareClaude(marks, claudeMarks(target.credentials, target.oauthAccount)) === 'unknown';
    if (owner !== null) {
      if (owner !== target.name && owner !== active)
        this.loginNotes.push('The sandbox was signed in as "' + owner + '": its login is saved there.');
      return unclear;
    }
    const name = this.aside(live);
    const email = emailOf(live.oauthAccount);
    if (unclear)
      this.loginNotes.push(
        'The sandbox\'s login could not be identified, so it was left as it is (a copy is kept as "' +
          name +
          '"). To put the saved "' +
          target.name +
          '" login back, type /logout in the sandbox, then switch again.',
      );
    else if (marks.ids.size)
      this.loginNotes.push(
        'The sandbox was signed in to an account that is not saved' +
          (email ? ' (' + email + ')' : '') +
          '. It is kept as "' +
          name +
          '"; rename it with: sandbox account rename ' +
          name +
          ' <name>',
      );
    else
      this.loginNotes.push(
        'The sandbox\'s login could not be matched to a saved account, so none was overwritten. It is kept as "' +
          name +
          '". If it is one of yours: sandbox account remove <name>, then sandbox account rename ' +
          name +
          ' <name>',
      );
    return unclear;
  }

  /**
   * Makes `name` the sandbox's login. Whatever login the sandbox holds is saved first (see keepLive), so no switch
   * loses one. Only the login keys are replaced; MCP server logins and the rest of the state stay.
   */
  activate(dataPath: string, name: string): Account {
    this.loginNotes = [];
    const unknown = (): never =>
      fail(
        'Unknown account "' + name + '".',
        'Saved accounts: ' +
          (this.list(dataPath)
            .map((a) => a.name)
            .join(', ') || 'none yet; save one with sandbox account save <name>'),
      );
    const target = this.read(name) ?? unknown();
    const { claudeDir, globalStateFile } = sandboxLogin(dataPath);
    const credentialsFile = path.join(claudeDir, '.credentials.json');
    const state = record(readUntrusted(globalStateFile, MAX_STATE_BYTES));
    // A state file that is there but cannot be read (too big, not JSON) is not replaced: it holds the projects' state.
    const writable = state !== null || !fileExists(globalStateFile) || isLink(globalStateFile);
    if (target.kind !== 'subscription' && !writable)
      fail(
        "The sandbox's Claude state (" + globalStateFile + ') cannot be read, so the API key cannot be put in.',
        'Delete that file (Claude makes a new one), then switch again.',
      );
    const current = readUntrusted(credentialsFile, MAX_LOGIN_BYTES);
    const leave = this.keepLive(current, state ?? {}, target, this.activeFor(dataPath));
    // Read again: the save-back above may have just renewed this account.
    const account = this.read(name) ?? unknown();
    fs.mkdirSync(claudeDir, { recursive: true });
    clearAccountCaches(claudeDir);
    if (account.kind === 'subscription') {
      if (!leave) {
        const { oauthAccount, ...anonymous } = state ?? {};
        // The old account block goes before the new tokens arrive: a switch cut off in between then leaves a login
        // that is nobody's, never one that looks like the old account's.
        if (writable && oauthAccount !== undefined) writeSandboxJson(globalStateFile, anonymous);
        writeSandboxJson(credentialsFile, withLogin(current, account.credentials));
        if (writable && (state !== null || account.oauthAccount))
          writeSandboxJson(globalStateFile, subscriptionState(anonymous, account.oauthAccount));
      }
    } else {
      dropSubscription(claudeDir);
      writeSandboxJson(globalStateFile, keyState(state ?? {}, account.apiKey ?? '', account.oauthAccount));
    }
    this.shareStep(dataPath, claudeDir);
    setActive(dataPath, name);
    return account;
  }

  setDefault(name: string | null): void {
    if (name !== null && !this.meta(name))
      fail('Unknown account "' + name + '".', 'See your accounts with: sandbox account list');
    updateIndex(this.storageRoot, (i) => ({ ...i, default: name ?? undefined }));
  }

  rename(name: string, to: string): void {
    assertName(to);
    const account =
      this.read(name) ?? fail('Unknown account "' + name + '".', 'See your accounts with: sandbox account list');
    if (this.meta(to)) fail('There is an account "' + to + '" already.', 'Pick another name.');
    this.file(to).write(this.seal({ ...account, name: to }));
    fs.rmSync(this.file(name).file);
    updateIndex(this.storageRoot, (i) => ({
      ...i,
      default: i.default === name ? to : i.default,
      active: Object.fromEntries(Object.entries(i.active ?? {}).map(([k, n]) => [k, n === name ? to : n])),
    }));
  }

  remove(name: string): void {
    if (!this.meta(name)) fail('Unknown account "' + name + '".', 'See your accounts with: sandbox account list');
    fs.rmSync(this.file(name).file);
    if (this.defaultName() === name) this.setDefault(null);
  }
}
