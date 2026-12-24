// The saved Claude logins inside the sandbox (docs/design/claude-saved-logins-2026-12.md): the list the PC handed over,
// and what a claude-<name> tab starts with. A login is a pair of files in one kept folder: the token, and Claude's
// state file naming its owner. The main login's pair is in the main folder, every other's in its own. Two junctions per
// login say where it is now: links\<folder> (the token) and configs\<folder> (the config folder). Takes its places as
// arguments. No session or log import: the self-test imports this file.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CLAUDE_LOGIN_FILE,
  CLAUDE_MAIN_TAB_FILE,
  CLAUDE_STATE_FILE,
  claudeOwner,
  ClaudeLoginsSchema,
  compareOwner,
  MAX_CLAUDE_LOGIN_BYTES,
  MAX_CLAUDE_STATE_BYTES,
  usableLogin,
  withLogin,
  withoutLogin,
  type ClaudeLogin,
  type ClaudeLogins,
  type ClaudeOwner,
} from '../../shared/accounts/claude-logins.js';
import { errMsg } from '../../core/util/errors.js';
import { readBoundedFileAsync, readGuestValidAsync } from '../../shared/io/bounded.js';
import { writeJsonAtomicAsync } from '../../shared/io/json.js';
import { prepareView, seedState, syncView, type Json, type ViewPlaces } from './claude-view.js';

export interface LoginPlaces {
  readonly stateRoot: string; // state\claude-logins
  readonly mainDir: string; // state\claude
  readonly localRoot: string; // C:\nvm\claude-logins
  readonly warn: (message: string) => void;
}

/** Claude's own lock on a renewal, beside the token; one nobody touched for this long is left over. */
const RENEWAL_LOCK = '.oauth_refresh.lock';
const RENEWAL_STALE_MS = 60_000;
const RENEWAL_WAIT_MS = 15_000;
/** How often the main token may change under a copy of it before the copy is given up. */
const COPY_ROUNDS = 3;

const listFile = (p: LoginPlaces): string => path.join(p.localRoot, 'logins.json');
const mainTabFile = (p: LoginPlaces): string => path.join(p.stateRoot, CLAUDE_MAIN_TAB_FILE);
const ownFolder = (p: LoginPlaces, folder: string): string => path.join(p.stateRoot, folder);

export function linkOf(p: LoginPlaces, folder: string): string {
  return path.join(p.localRoot, 'links', folder);
}

export function configOf(p: LoginPlaces, folder: string): string {
  return path.join(p.localRoot, 'configs', folder);
}

export function viewOf(p: LoginPlaces, login: Pick<ClaudeLogin, 'folder' | 'kind'>): ViewPlaces {
  const viewDir = path.join(p.localRoot, 'views', login.folder);
  const kept = login.kind === 'subscription' ? ownFolder(p, login.folder) : viewDir;
  return {
    mainDir: p.mainDir,
    viewDir,
    baseFile: path.join(p.localRoot, 'base', login.folder + '.json'),
    stateFile: path.join(kept, CLAUDE_STATE_FILE),
    warn: p.warn,
  };
}

/** logins.json; null before the first list of this sandbox. */
async function readList(p: LoginPlaces): Promise<ClaudeLogins | null> {
  return readGuestValidAsync(ClaudeLoginsSchema, listFile(p), MAX_CLAUDE_LOGIN_BYTES);
}

/** logins.json, or an empty list. */
export async function readClaudeLogins(p: LoginPlaces): Promise<ClaudeLogins> {
  return (await readList(p)) ?? { active: null, logins: [], removed: [] };
}

async function lstatOrNull(file: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** The parsed file, undefined when it is not there or blank; throws when it cannot be read. */
async function readJson(file: string, max: number): Promise<unknown> {
  if (!(await lstatOrNull(file))) return undefined;
  const bytes = await readBoundedFileAsync(file, max);
  if (!bytes) throw new Error('Cannot read ' + file);
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '');
  if (!text.trim()) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // The parser's own message quotes the text, which here holds tokens.
    throw new Error('Not valid JSON: ' + file);
  }
}

/** Where a file that is itself a link leads (a view's settings.json and .claude.json are); else the file. */
async function followLink(file: string): Promise<string> {
  const stat = await lstatOrNull(file);
  return stat?.isSymbolicLink() ? path.resolve(path.dirname(file), await fs.promises.readlink(file)) : file;
}

const loginFile = (dir: string): string => path.join(dir, CLAUDE_LOGIN_FILE);
const readCredentials = (dir: string): Promise<unknown> => readJson(loginFile(dir), MAX_CLAUDE_LOGIN_BYTES);
const readState = async (dir: string): Promise<unknown> =>
  readJson(await followLink(path.join(dir, CLAUDE_STATE_FILE)), MAX_CLAUDE_STATE_BYTES);

/** The live login a folder's .credentials.json holds now, or null. */
export async function liveLogin(folder: string): Promise<ReturnType<typeof usableLogin>> {
  return usableLogin(await readCredentials(folder));
}

/** Whose the pair in `dir` is, from its state file; null: not known. */
export async function pairOwner(dir: string): Promise<ClaudeOwner | null> {
  return claudeOwner(await readState(dir));
}

/** Section 2.5 of the fix. Reads through the two junctions, so it sees what the tab will use. */
export async function startCheck(
  login: ClaudeLogin,
  p: LoginPlaces,
): Promise<'ended' | 'start' | 'different' | 'unknown'> {
  try {
    if (!(await liveLogin(linkOf(p, login.folder)))) return 'ended';
    const owner = await pairOwner(configOf(p, login.folder));
    if (!login.account) return 'start';
    const match = compareOwner(owner, login.account);
    return match === 'same' ? 'start' : match;
  } catch (e) {
    p.warn('Saved Claude login "' + login.name + '": ' + errMsg(e));
    return 'unknown';
  }
}

/** Whether the junction `link` leads to the main folder. */
export async function leadsToMain(p: LoginPlaces, link: string): Promise<boolean> {
  if (!(await lstatOrNull(link))?.isSymbolicLink()) return false;
  return samePath(await fs.promises.readlink(link), p.mainDir);
}

const samePath = (a: string, b: string): boolean =>
  path.resolve(a.replace(/^\\\\\?\\/, '')).toLowerCase() === path.resolve(b).toLowerCase();

/**
 * Whether a tab of this login starting now uses the main folder. On it, the tab is noted first, and then any change of
 * the main login under way is waited for: the PC holds Claude's renewal lock there meanwhile, and may move the tab.
 */
export async function tabOnMain(p: LoginPlaces, folder: string): Promise<boolean> {
  const link = linkOf(p, folder);
  if (!(await leadsToMain(p, link))) return false;
  await markMainTab(p);
  await noRenewal(p.mainDir);
  return leadsToMain(p, link);
}

/** Notes that a claude-<name> tab may be using the main folder: a switch then asks the sandbox first. */
export async function markMainTab(p: LoginPlaces): Promise<void> {
  await writeJsonAtomicAsync(mainTabFile(p), {});
}

/** Makes the junction `link` lead to `target`; true when it led elsewhere before. */
async function point(link: string, target: string): Promise<boolean> {
  const stat = await lstatOrNull(link);
  if (stat?.isSymbolicLink()) {
    if (samePath(await fs.promises.readlink(link), target)) return false;
    await fs.promises.unlink(link);
  } else if (stat) {
    // A real folder here may hold a login: it is put aside (a folder name has no dot), never deleted.
    await fs.promises.rename(link, link + '.held-' + Date.now());
  }
  await fs.promises.mkdir(path.dirname(link), { recursive: true });
  await fs.promises.symlink(path.resolve(target), link, 'junction');
  return stat?.isSymbolicLink() === true;
}

/** A new mtime on both files: a running Claude looks at a file again only then. Missing files are skipped. */
async function touchPair(dir: string): Promise<void> {
  const now = new Date();
  for (const name of [CLAUDE_LOGIN_FILE, CLAUDE_STATE_FILE]) {
    try {
      await fs.promises.utimes(path.join(dir, name), now, now);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
}

/** Waits until no renewal is under way in `dir`; throws after a while. */
async function noRenewal(dir: string): Promise<void> {
  const lock = path.join(dir, RENEWAL_LOCK);
  const deadline = Date.now() + RENEWAL_WAIT_MS;
  for (;;) {
    const held = await lstatOrNull(lock);
    if (!held || Date.now() - held.mtimeMs > RENEWAL_STALE_MS) return;
    if (Date.now() > deadline) throw new Error('Claude is still renewing the login in ' + dir + '.');
    await delay(100);
  }
}

/** The main login's refresh token while the main pair is `login`'s account, else null. */
async function mainTokenOf(login: ClaudeLogin, p: LoginPlaces): Promise<string | null> {
  if (compareOwner(await pairOwner(p.mainDir), login.account) !== 'same') return null;
  return (await liveLogin(p.mainDir))?.refreshToken ?? null;
}

/**
 * Copies the main pair into the login's own folder, when it is proven to be that login's and not older than what is
 * there. The owner first, then the token: a copy cut in between is never a token beside another's name. Returns the
 * main token it saw, or null.
 */
async function copyOut(login: ClaudeLogin, p: LoginPlaces): Promise<string | null> {
  const credentials = await readCredentials(p.mainDir);
  const live = usableLogin(credentials);
  const main = (await readState(p.mainDir)) as (Json & { oauthAccount?: unknown }) | undefined;
  if (!main || compareOwner(claudeOwner(main), login.account) !== 'same') return null;
  const own = ownFolder(p, login.folder);
  // Unreadable throws here: it is never written over.
  const state = (await readState(own)) as Json | undefined;
  const next = state ? { ...state, oauthAccount: main.oauthAccount } : seedState(main, main.oauthAccount);
  await writeJsonAtomicAsync(path.join(own, CLAUDE_STATE_FILE), next);
  if (!live) return null;
  const kept = await readCredentials(own);
  const has = usableLogin(kept);
  if (!has || (live.expiresAt ?? 0) > (has.expiresAt ?? 0)) {
    await writeJsonAtomicAsync(loginFile(own), withLogin(kept ?? {}, credentials));
  }
  return live.refreshToken;
}

/**
 * Main stops being `login`'s: its pair goes to its own folder, and its tabs with it. A login you removed gets no copy:
 * it would be a second live one of the token main still has.
 */
async function moveOut(login: ClaudeLogin, p: LoginPlaces, removed: boolean): Promise<void> {
  const own = ownFolder(p, login.folder);
  await fs.promises.mkdir(own, { recursive: true });
  await noRenewal(p.mainDir);
  let copied = removed ? null : await copyOut(login, p);
  const view = viewOf(p, login);
  await prepareView(view);
  await point(linkOf(p, login.folder), own);
  await point(configOf(p, login.folder), view.viewDir);
  await touchPair(own);
  // A tab can have renewed in the main folder until the junctions moved.
  for (let round = 1; !removed; round++) {
    await noRenewal(p.mainDir);
    const now = await mainTokenOf(login, p);
    if (now === null || now === copied) break;
    if (round === COPY_ROUNDS) throw new Error('The login "' + login.name + '" is being renewed over and over.');
    copied = await copyOut(login, p);
    await touchPair(own);
  }
  await fs.promises.rm(mainTabFile(p), { force: true });
}

/**
 * The own folder's token into the main one, when it is another and the later. Throws when the two pairs are not proven
 * to be one account: both stay where they are. False: the own folder has no token.
 */
async function mergeIn(login: ClaudeLogin, p: LoginPlaces): Promise<boolean> {
  const own = ownFolder(p, login.folder);
  const credentials = await readCredentials(own);
  const found = usableLogin(credentials);
  if (!found) return false;
  const main = await readCredentials(p.mainDir);
  const current = usableLogin(main);
  if (current?.refreshToken === found.refreshToken) return true;
  if (compareOwner(await pairOwner(p.mainDir), await pairOwner(own)) !== 'same') {
    throw new Error('The main folder and the login "' + login.name + '" are not proven to be the same account.');
  }
  if (!current || (found.expiresAt ?? 0) > (current.expiresAt ?? 0)) {
    await writeJsonAtomicAsync(loginFile(p.mainDir), withLogin(main ?? {}, credentials));
  }
  return true;
}

/**
 * Whether an own folder's token can go: main holds it, or it is older than main's. Any other was renewed or signed in
 * since it was looked at, and stays.
 */
async function spent(p: LoginPlaces, credentials: unknown): Promise<boolean> {
  const found = usableLogin(credentials);
  if (!found) return true;
  const current = await liveLogin(p.mainDir);
  if (!current) return false;
  return current.refreshToken === found.refreshToken || (found.expiresAt ?? 0) < (current.expiresAt ?? 0);
}

/** `login` becomes main (the PC has written the main folder first): its tabs go there, its own folder keeps none. */
async function moveIn(login: ClaudeLogin, p: LoginPlaces): Promise<void> {
  const own = ownFolder(p, login.folder);
  await noRenewal(own);
  await mergeIn(login, p);
  const view = viewOf(p, login);
  await syncView(view);
  await point(configOf(p, login.folder), p.mainDir);
  await point(linkOf(p, login.folder), p.mainDir);
  await touchPair(p.mainDir);
  // A tab can have renewed in the own folder until the junctions moved.
  await noRenewal(own);
  if (await mergeIn(login, p)) await touchPair(p.mainDir);
  const credentials = await readCredentials(own);
  if (credentials !== undefined && (await spent(p, credentials))) {
    const rest = withoutLogin(credentials);
    if (rest) await writeJsonAtomicAsync(loginFile(own), rest);
    else await fs.promises.rm(loginFile(own), { force: true });
  }
  if (await lstatOrNull(view.viewDir)) await markMainTab(p);
}

/** Points the junctions of a login that is not main to its own folder and its view. */
async function pointAway(p: LoginPlaces, login: Pick<ClaudeLogin, 'folder' | 'kind'>): Promise<void> {
  const own = ownFolder(p, login.folder);
  const link = await point(linkOf(p, login.folder), own);
  const config = await point(configOf(p, login.folder), viewOf(p, login).viewDir);
  if (!link && !config) return;
  // An open tab was moved: its config folder has to be there, with the login's state file.
  await prepareView(viewOf(p, login));
  await touchPair(own);
}

/** Takes over a list. No login folder, view or file of a login is deleted here: only the PC does. */
async function apply(next: ClaudeLogins, p: LoginPlaces): Promise<void> {
  const prev = await readList(p);
  // No tab of this sandbox has started before its first list.
  if (!prev) await fs.promises.rm(mainTabFile(p), { force: true });
  if (prev?.active && !next.active) {
    const main = prev.logins.find((l) => l.folder === prev.active);
    if (main) await moveOut(main, p, next.removed.includes(main.folder));
  }
  const logins = new Map(next.logins.map((l) => [l.folder, l] as const));
  const failed: string[] = [];
  const attempt = async (what: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (e) {
      failed.push(what + ': ' + errMsg(e));
    }
  };
  for (const login of logins.values()) {
    await attempt(login.name, async () => {
      await fs.promises.mkdir(ownFolder(p, login.folder), { recursive: true });
      if (login.folder !== next.active) await pointAway(p, login);
    });
  }
  const main = next.active ? logins.get(next.active) : undefined;
  if (main?.kind === 'subscription') await attempt(main.name, () => moveIn(main, p));
  // A login with no command any more keeps its view and its tab; only off the main folder, if main is another now.
  await attempt('other folders', async () => {
    let links: string[] = [];
    try {
      links = await fs.promises.readdir(path.join(p.localRoot, 'links'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    for (const name of links) {
      if (logins.has(name) || name === next.active || name.includes('.')) continue;
      if (!(await leadsToMain(p, linkOf(p, name))) && !(await leadsToMain(p, configOf(p, name)))) continue;
      await fs.promises.mkdir(ownFolder(p, name), { recursive: true });
      // Its login is not listed: a key login has no pair to move, so this is a subscription's.
      await pointAway(p, { folder: name, kind: 'subscription' });
    }
  });
  await writeJsonAtomicAsync(listFile(p), next);
  if (failed.length) throw new Error('Saved Claude logins not all taken over. ' + failed.join('; '));
}

let applying: Promise<void> = Promise.resolve();

/** Takes over what the PC delivered. Calls run one after another. */
export async function applyClaudeLogins(logins: ClaudeLogins, p: LoginPlaces): Promise<void> {
  const next = applying.then(() => apply(logins, p));
  // A failed call is its caller's to report; the next one still runs.
  applying = next.catch(() => undefined);
  return next;
}

/**
 * The settings file entry that would sign a tab of this login in as something else (settings beat what the tab is
 * started with), or null. A file that cannot be read says nothing, so it counts as one.
 */
export async function otherSignIn(login: ClaudeLogin, files: readonly string[]): Promise<string | null> {
  for (const file of files) {
    let settings: { env?: Record<string, unknown>; apiKeyHelper?: unknown };
    try {
      settings = ((await readJson(await followLink(file), MAX_CLAUDE_LOGIN_BYTES)) ?? {}) as typeof settings;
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

/** Section 4.3. Never changes `base`; names are compared in any case. */
export function loginEnv(base: NodeJS.ProcessEnv, login: ClaudeLogin, p: LoginPlaces): NodeJS.ProcessEnv {
  const own: Record<string, string> = {
    CLAUDE_CONFIG_DIR: configOf(p, login.folder),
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

/** `loggedIn` in the output of `claude auth status`. */
export function saysLoggedIn(output: string): boolean {
  try {
    return (JSON.parse(output.trim()) as { loggedIn?: unknown } | null)?.loggedIn === true;
  } catch {
    // Anything but the JSON it prints is not a yes.
    return false;
  }
}
