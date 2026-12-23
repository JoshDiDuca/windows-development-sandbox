// The saved Claude logins inside the sandbox (docs/design/claude-saved-logins-2026-12.md): the list the PC handed over,
// the junction that leads each login to its one live .credentials.json, and what a claude-<name> tab starts with. Takes
// its places as arguments. No session or log import: the self-test imports this file.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  ClaudeLoginOwnerSchema,
  ClaudeLoginsSchema,
  usableLogin,
  withLogin,
  withoutLogin,
  type ClaudeLogin,
  type ClaudeLogins,
} from '../../shared/accounts/claude-logins.js';
import { errMsg } from '../../core/util/errors.js';
import { readGuestValidAsync } from '../../shared/io/bounded.js';
import { writeJsonAtomicAsync } from '../../shared/io/json.js';
import { noteTab, readJson, readRecord, SETTLE_MS, sha256, textOf, trackOwner } from './claude-owner.js';
import { dropView, type ViewPlaces } from './claude-view.js';

export interface LoginPlaces {
  readonly stateRoot: string; // state\claude-logins
  readonly mainDir: string; // state\claude
  readonly localRoot: string; // C:\nvm\claude-logins
  readonly warn: (message: string) => void;
  readonly settleMs?: number; // SETTLE_MS; tests settle at once
}

const CREDENTIALS = '.credentials.json';
const MAX_LOGIN_BYTES = 1024 * 1024;
const MAX_CONFIG_BYTES = 256 * 1024 * 1024;

const listFile = (p: LoginPlaces): string => path.join(p.localRoot, 'logins.json');
const ownFolder = (p: LoginPlaces, folder: string): string => path.join(p.stateRoot, folder);

export function linkOf(p: LoginPlaces, folder: string): string {
  return path.join(p.localRoot, 'links', folder);
}

export function viewOf(p: LoginPlaces, folder: string): ViewPlaces {
  return {
    mainDir: p.mainDir,
    viewDir: path.join(p.localRoot, 'views', folder),
    baseFile: path.join(p.localRoot, 'base', folder + '.json'),
    warn: p.warn,
  };
}

/** logins.json, or an empty list. */
export async function readClaudeLogins(p: LoginPlaces): Promise<ClaudeLogins> {
  const list = await readGuestValidAsync(ClaudeLoginsSchema, listFile(p), MAX_LOGIN_BYTES);
  return list ?? { active: null, logins: [], removed: [] };
}

async function lstatOrNull(file: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** The live login a folder's .credentials.json holds now, or null. */
export async function liveLogin(folder: string): Promise<ReturnType<typeof usableLogin>> {
  return usableLogin(await readJson(path.join(folder, CREDENTIALS), MAX_LOGIN_BYTES));
}

/** Removes a link itself; anything else stays. */
async function unlinkLink(entry: string): Promise<void> {
  if ((await lstatOrNull(entry))?.isSymbolicLink()) await fs.promises.unlink(entry);
}

/** Makes the junction `link` lead to `target`; true when it led elsewhere before. */
async function point(link: string, target: string): Promise<boolean> {
  const stat = await lstatOrNull(link);
  if (stat?.isSymbolicLink()) {
    const to = (await fs.promises.readlink(link)).replace(/^\\\\\?\\/, '');
    if (path.resolve(to).toLowerCase() === path.resolve(target).toLowerCase()) return false;
    await fs.promises.unlink(link);
  } else if (stat) {
    // A real folder here may hold a login: it is put aside (a folder name has no dot), never deleted.
    await fs.promises.rename(link, link + '.held-' + Date.now());
  }
  await fs.promises.mkdir(path.dirname(link), { recursive: true });
  await fs.promises.symlink(path.resolve(target), link, 'junction');
  return stat?.isSymbolicLink() === true;
}

type AccountIds = NonNullable<ClaudeLogin['account']>;
export type Match = 'same' | 'different' | 'unknown';

function idsOf(oauthAccount: unknown): AccountIds {
  const o = (oauthAccount ?? {}) as { accountUuid?: unknown; organizationUuid?: unknown };
  return { accountUuid: textOf(o.accountUuid), organizationUuid: textOf(o.organizationUuid) };
}

/** Whether an oauthAccount block is the account a saved login is (another organization is another account). */
export function compareAccount(oauthAccount: unknown, expected: AccountIds | undefined): Match {
  const a = idsOf(oauthAccount);
  if (a.organizationUuid && expected?.organizationUuid && a.organizationUuid !== expected.organizationUuid) {
    return 'different';
  }
  if (!a.accountUuid || !expected?.accountUuid) return 'unknown';
  return a.accountUuid === expected.accountUuid ? 'same' : 'different';
}

async function oauthAccountIn(dir: string): Promise<unknown> {
  const config = await readJson(path.join(dir, '.claude.json'), MAX_CONFIG_BYTES);
  return (config as { oauthAccount?: unknown } | undefined)?.oauthAccount;
}

/**
 * The account the config files name for the main login's token, before it has been tracked: when main and the view of
 * the login disagree, nobody is named.
 */
async function namedAccount(p: LoginPlaces, folder: string): Promise<unknown> {
  const view = await oauthAccountIn(viewOf(p, folder).viewDir);
  const main = await oauthAccountIn(p.mainDir);
  return view && idsOf(view).accountUuid !== idsOf(main).accountUuid ? undefined : main;
}

const accountFile = (p: LoginPlaces, folder: string): string => path.join(ownFolder(p, folder), 'account.json');

/** account.json of the main login's token; a folder name has a hyphen and a suffix, never this. */
const mainAccountFile = (p: LoginPlaces): string => path.join(p.stateRoot, 'main-account.json');

/** Whose an account.json says this very token is, or undefined. */
async function ownerOf(file: string, refreshToken: string | null): Promise<unknown> {
  const owner = await readGuestValidAsync(ClaudeLoginOwnerSchema, file, MAX_LOGIN_BYTES);
  return owner && refreshToken && owner.refresh === sha256(refreshToken) ? owner.oauthAccount : undefined;
}

/** The record of a login's token: the main one's while it is the main login, else its own folder's. */
const recordFile = (p: LoginPlaces, folder: string, active: boolean): string =>
  active ? path.join(p.stateRoot, 'main-record.json') : path.join(ownFolder(p, folder), 'record.json');

const deliveredFile = (p: LoginPlaces, folder: string): string => path.join(p.localRoot, 'delivered', folder + '.json');
const DeliveredSchema = z.object({ refresh: z.string() });

/**
 * Remembers the token the PC delivered for a login it could give no account ids for: there is nothing to compare, so
 * that token is what such a login is. A token a tab could have made is not taken for it.
 */
async function noteDelivered(p: LoginPlaces, login: ClaudeLogin, active: boolean): Promise<void> {
  if (login.kind !== 'subscription' || login.account) return;
  const live = await liveLogin(linkOf(p, login.folder));
  if (!live?.refreshToken) return;
  const refresh = sha256(live.refreshToken);
  const { record, broken } = await readRecord(recordFile(p, login.folder, active));
  if (broken || (record && (record.refresh === refresh ? record.foreign : record.tabbed))) return;
  await writeJsonAtomicAsync(deliveredFile(p, login.folder), { refresh });
}

/** Whether the token a tab of this login would use is proven to be the login's account. */
export async function tabAccount(login: ClaudeLogin, p: LoginPlaces): Promise<Match> {
  const live = await liveLogin(linkOf(p, login.folder));
  if (!login.account && live?.refreshToken) {
    const file = deliveredFile(p, login.folder);
    const delivered = await readGuestValidAsync(DeliveredSchema, file, MAX_LOGIN_BYTES);
    if (delivered?.refresh === sha256(live.refreshToken)) return 'same';
  }
  const active = (await readClaudeLogins(p)).active === login.folder;
  const file = active ? mainAccountFile(p) : accountFile(p, login.folder);
  return compareAccount(await ownerOf(file, live?.refreshToken ?? null), login.account);
}

/** Where a file that is itself a link leads (a view's settings.json and .claude.json are); else the file. */
async function followLink(file: string): Promise<string> {
  const stat = await lstatOrNull(file);
  return stat?.isSymbolicLink() ? path.resolve(path.dirname(file), await fs.promises.readlink(file)) : file;
}

/**
 * The settings file entry that would sign a tab of this login in as something else (settings beat what the tab is
 * started with), or null. A file that cannot be read says nothing, so it counts as one.
 */
export async function otherSignIn(login: ClaudeLogin, files: readonly string[]): Promise<string | null> {
  for (const file of files) {
    let settings: { env?: Record<string, unknown>; apiKeyHelper?: unknown };
    try {
      settings = ((await readJson(await followLink(file), MAX_LOGIN_BYTES)) ?? {}) as typeof settings;
    } catch {
      return file + ' (cannot be read)';
    }
    const env = settings.env ?? {};
    const set = ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'].find((name) => env[name]);
    if (set) return file + ' (env ' + set + ')';
    // For a key login the two can be compared here without either being shown.
    if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_API_KEY !== login.apiKey) return file + ' (env ANTHROPIC_API_KEY)';
    if (settings.apiKeyHelper && !login.apiKey) return file + ' (apiKeyHelper)';
  }
  return null;
}

/**
 * The main login has its one live file in the main folder: a later copy in its own folder (a tab renewed while the
 * PC switched) moves there, and its own folder keeps none. Only a copy proven to be this login's account moves, and
 * only over a login that is too; anything else stays where it is, for the PC to take back.
 */
async function settleActive(p: LoginPlaces, login: ClaudeLogin): Promise<void> {
  const ownFile = path.join(ownFolder(p, login.folder), CREDENTIALS);
  const mainFile = path.join(p.mainDir, CREDENTIALS);
  const own = await readJson(ownFile, MAX_LOGIN_BYTES);
  if (own === undefined) return;
  const found = usableLogin(own);
  if (found) {
    const main = await readJson(mainFile, MAX_LOGIN_BYTES);
    const current = usableLogin(main);
    if (current?.refreshToken !== found.refreshToken) {
      const mine = compareAccount(await ownerOf(accountFile(p, login.folder), found.refreshToken), login.account);
      if (mine !== 'same') return;
      const theirs = current && (await ownerOf(mainAccountFile(p), current.refreshToken));
      if (current && compareAccount(theirs ?? (await namedAccount(p, login.folder)), login.account) !== 'same') return;
    }
    if (!current || (found.expiresAt ?? 0) > (current.expiresAt ?? 0)) {
      await writeJsonAtomicAsync(mainFile, withLogin(main, own));
    }
  }
  const rest = withoutLogin(own);
  if (rest) await writeJsonAtomicAsync(ownFile, rest);
  else await fs.promises.rm(ownFile, { force: true });
}

const ViewMarkSchema = z.object({
  kind: z.string(),
  account: z.string().nullable(),
  organization: z.string().nullable(),
  key: z.string().nullable(),
});

/** Which account a view was made for. */
function markOf(login: ClaudeLogin): z.output<typeof ViewMarkSchema> {
  return {
    kind: login.kind,
    account: login.account?.accountUuid ?? null,
    organization: login.account?.organizationUuid ?? null,
    key: login.apiKey ? sha256(login.apiKey) : null,
  };
}

/** A view goes with its login: one the owner removed, or a folder that is another account's now. */
async function dropViews(logins: ClaudeLogins, p: LoginPlaces): Promise<void> {
  const listed = new Set(logins.logins.map((l) => l.folder));
  const gone = logins.removed.filter((folder) => !listed.has(folder));
  const marks = new Map(logins.logins.map((l) => [l.folder, markOf(l)] as const));
  const markFile = (folder: string): string => path.join(p.localRoot, 'base', folder + '.account.json');
  for (const folder of [...gone, ...listed]) {
    const now = marks.get(folder);
    try {
      const was = await readGuestValidAsync(ViewMarkSchema, markFile(folder), MAX_LOGIN_BYTES);
      const other = (a: string | null, b: string | null): boolean => a !== null && b !== null && a !== b;
      const changed =
        was &&
        now &&
        (was.kind !== now.kind ||
          other(was.account, now.account) ||
          other(was.organization, now.organization) ||
          other(was.key, now.key));
      if (!now || changed) await dropView(viewOf(p, folder));
      if (!now) await fs.promises.rm(markFile(folder), { force: true });
      else if (!isDeepStrictEqual(was, now)) await writeJsonAtomicAsync(markFile(folder), now);
    } catch (e) {
      // Kept with its mark, so the next list tries again.
      p.warn('Could not remove the view of the saved login folder ' + folder + ': ' + errMsg(e));
    }
  }
}

/** Takes over a list. No login folder and no file of one is deleted here: only the PC does, after a take-back. */
async function apply(logins: ClaudeLogins, p: LoginPlaces): Promise<void> {
  await dropViews(logins, p);
  await writeJsonAtomicAsync(listFile(p), logins);
  const folders = new Set(logins.logins.map((l) => l.folder));
  for (const folder of folders) await fs.promises.mkdir(ownFolder(p, folder), { recursive: true });
  const moved = new Set<string>();
  for (const folder of folders) {
    const target = folder === logins.active ? p.mainDir : ownFolder(p, folder);
    if (await point(linkOf(p, folder), target)) moved.add(folder);
  }
  const active = logins.logins.find((l) => l.folder === logins.active);
  if (active) {
    try {
      await settleActive(p, active);
    } catch (e) {
      // The copy stays where it is; the rest of the list is still taken over.
      p.warn('Could not move the main Claude login into the main folder: ' + errMsg(e));
    }
  }
  for (const login of logins.logins) {
    try {
      await noteDelivered(p, login, login.folder === logins.active);
      // Moved off the main login: what its view learnt there says nothing about the login's own token.
      if (moved.has(login.folder) && login.folder !== logins.active) await noteOwner(login, p, true);
    } catch (e) {
      p.warn('Saved Claude login "' + login.name + '": ' + errMsg(e));
    }
  }
  // The first round: what is there now is what later changes are compared with.
  await noteMain(p).catch((e: unknown) => p.warn('Could not look at the main Claude login: ' + errMsg(e)));
  // A login with no command keeps its link, to its own folder: an open tab of it must not follow the main login.
  let links: string[] = [];
  try {
    links = await fs.promises.readdir(path.join(p.localRoot, 'links'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  for (const name of links) {
    if (folders.has(name) || name.includes('.')) continue;
    if (await lstatOrNull(ownFolder(p, name))) await point(linkOf(p, name), ownFolder(p, name));
    else await unlinkLink(linkOf(p, name));
  }
}

let applying: Promise<void> = Promise.resolve();

/** Takes over what the PC delivered. Calls run one after another. */
export async function applyClaudeLogins(logins: ClaudeLogins, p: LoginPlaces): Promise<void> {
  const next = applying.then(() => apply(logins, p));
  // A failed call is its caller's to report; the next one still runs.
  applying = next.catch(() => undefined);
  return next;
}

/** Section 4.3. Never changes `base`; names are compared in any case. */
export function loginEnv(base: NodeJS.ProcessEnv, login: ClaudeLogin, p: LoginPlaces): NodeJS.ProcessEnv {
  const own: Record<string, string> = {
    CLAUDE_CONFIG_DIR: viewOf(p, login.folder).viewDir,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: linkOf(p, login.folder),
    ...(login.apiKey ? { ANTHROPIC_API_KEY: login.apiKey } : {}),
  };
  const drop = new Set([
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
    'ANTHROPIC_API_KEY',
    ...Object.keys(own),
  ]);
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!drop.has(k.toUpperCase())) env[k] = v;
  if (!Object.keys(env).some((k) => k.toUpperCase() === 'CLAUDE_CODE_PLUGIN_CACHE_DIR')) {
    own.CLAUDE_CODE_PLUGIN_CACHE_DIR = path.join(p.mainDir, 'plugins');
  }
  return Object.assign(env, own);
}

/** One round for the main login's token, which the main folder shares with the view of the active login. */
export async function noteMain(p: LoginPlaces): Promise<boolean> {
  const list = await readClaudeLogins(p);
  const configs = new Map([['main', path.join(p.mainDir, '.claude.json')]]);
  const outFiles = [mainAccountFile(p)];
  if (list.active) {
    configs.set('view:' + list.active, path.join(viewOf(p, list.active).viewDir, '.claude.json'));
    // A copy still held in the active login's own folder keeps the account.json that names it.
    const own = ownFolder(p, list.active);
    if ((await lstatOrNull(own)) && !(await liveLogin(own))) outFiles.push(accountFile(p, list.active));
  }
  const folders = list.logins.filter((login) => login.kind === 'subscription').map((login) => login.folder);
  return trackOwner({
    recordFile: recordFile(p, '', true),
    bootFile: path.join(p.localRoot, 'boot'),
    tokenDir: p.mainDir,
    configs,
    // main-account.json too: what the PC writes there with a token it puts into the main folder is its tie.
    knownFiles: [mainAccountFile(p), ...new Set(folders.map((folder) => accountFile(p, folder)))],
    outFiles,
    settleMs: p.settleMs ?? SETTLE_MS,
    warn: p.warn,
  });
}

/**
 * One round of naming whose the login's live token is, in account.json: the only way the PC learns that a renewed
 * token is still this account's. True while it is not decided yet.
 */
export async function noteOwner(login: ClaudeLogin, p: LoginPlaces, repointed = false): Promise<boolean> {
  if (login.kind !== 'subscription') return false;
  if ((await readClaudeLogins(p)).active === login.folder) return noteMain(p);
  const folder = ownFolder(p, login.folder);
  if (!(await lstatOrNull(folder))) return false;
  return trackOwner({
    recordFile: recordFile(p, login.folder, false),
    bootFile: path.join(p.localRoot, 'boot'),
    repointed,
    tokenDir: folder,
    configs: new Map([['view', path.join(viewOf(p, login.folder).viewDir, '.claude.json')]]),
    knownFiles: [accountFile(p, login.folder)],
    outFiles: [accountFile(p, login.folder)],
    settleMs: p.settleMs ?? SETTLE_MS,
    warn: p.warn,
  });
}

/** Records the tab about to start, before it can change anything. */
export async function noteStart(login: ClaudeLogin, p: LoginPlaces): Promise<void> {
  if (login.kind !== 'subscription') return;
  const active = (await readClaudeLogins(p)).active === login.folder;
  const view = path.join(viewOf(p, login.folder).viewDir, '.claude.json');
  const configs = new Map([[active ? 'view:' + login.folder : 'view', view]]);
  if (active) configs.set('main', path.join(p.mainDir, '.claude.json'));
  await noteTab({ recordFile: recordFile(p, login.folder, active), bootFile: path.join(p.localRoot, 'boot'), configs });
}

/** `loggedIn` in the output of `claude auth status`. */
export function saysLoggedIn(output: string): boolean {
  try {
    return (JSON.parse(output.trim()) as { loggedIn?: unknown } | null)?.loggedIn === true;
  } catch {
    // Anything but the JSON it prints is not a yes.
    return false;
  }
}
