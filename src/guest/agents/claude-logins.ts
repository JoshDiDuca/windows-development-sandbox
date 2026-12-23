// The saved Claude logins inside the sandbox (docs/design/claude-saved-logins-2026-12.md): the list the PC handed over,
// the junction that leads each login to its one live .credentials.json, and what a claude-<name> tab starts with. Takes
// its places as arguments. No session or log import: the self-test imports this file.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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
import { readBoundedFileAsync, readGuestValidAsync } from '../../shared/io/bounded.js';
import { writeJsonAtomicAsync } from '../../shared/io/json.js';
import type { ViewPlaces } from './claude-view.js';

export interface LoginPlaces {
  readonly stateRoot: string; // state\claude-logins
  readonly mainDir: string; // state\claude
  readonly localRoot: string; // C:\nvm\claude-logins
  readonly warn: (message: string) => void;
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
  return list ?? { active: null, logins: [] };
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

/** The live login a folder's .credentials.json holds now, or null. */
export async function liveLogin(folder: string): Promise<ReturnType<typeof usableLogin>> {
  return usableLogin(await readJson(path.join(folder, CREDENTIALS), MAX_LOGIN_BYTES));
}

/** Removes a link itself, or a real folder with what is in it; neither follows a link. */
async function removeEntry(entry: string): Promise<void> {
  const stat = await lstatOrNull(entry);
  if (!stat) return;
  if (stat.isSymbolicLink()) await fs.promises.unlink(entry);
  else await fs.promises.rm(entry, { recursive: true, force: true });
}

/** Makes the junction `link` lead to `target`. */
async function point(link: string, target: string): Promise<void> {
  const stat = await lstatOrNull(link);
  if (stat?.isSymbolicLink()) {
    const to = (await fs.promises.readlink(link)).replace(/^\\\\\?\\/, '');
    if (path.resolve(to).toLowerCase() === path.resolve(target).toLowerCase()) return;
  }
  // A real folder here was made by a tab whose login had been removed: it goes too.
  await removeEntry(link);
  await fs.promises.mkdir(path.dirname(link), { recursive: true });
  await fs.promises.symlink(path.resolve(target), link, 'junction');
}

/**
 * The main login has its one live file in the main folder: a later copy in its own folder (a tab renewed while the
 * PC switched) moves there, and its own folder keeps none.
 */
async function settleActive(p: LoginPlaces, folder: string): Promise<void> {
  const ownFile = path.join(ownFolder(p, folder), CREDENTIALS);
  const mainFile = path.join(p.mainDir, CREDENTIALS);
  const own = await readJson(ownFile, MAX_LOGIN_BYTES);
  if (own === undefined) return;
  const found = usableLogin(own);
  if (found) {
    const main = await readJson(mainFile, MAX_LOGIN_BYTES);
    const current = usableLogin(main);
    if (!current || (found.expiresAt ?? 0) > (current.expiresAt ?? 0)) {
      await writeJsonAtomicAsync(mainFile, withLogin(main, own));
    }
  }
  const rest = withoutLogin(own);
  if (rest) await writeJsonAtomicAsync(ownFile, rest);
  else await fs.promises.rm(ownFile, { force: true });
}

async function apply(logins: ClaudeLogins, p: LoginPlaces): Promise<void> {
  await writeJsonAtomicAsync(listFile(p), logins);
  const folders = new Set(logins.logins.map((l) => l.folder));
  for (const folder of folders) await fs.promises.mkdir(ownFolder(p, folder), { recursive: true });
  for (const folder of folders) {
    await point(linkOf(p, folder), folder === logins.active ? p.mainDir : ownFolder(p, folder));
  }
  if (logins.active && folders.has(logins.active)) {
    try {
      await settleActive(p, logins.active);
    } catch (e) {
      // The copy stays where it is; the rest of the list is still taken over.
      p.warn('Could not move the main Claude login into the main folder: ' + errMsg(e));
    }
  }
  for (const root of [path.join(p.localRoot, 'links'), p.stateRoot]) {
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    for (const name of names) if (!folders.has(name)) await removeEntry(path.join(root, name));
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

/** Writes account.json for a folder from its view's oauthAccount and live refresh token, when it changed. */
export async function noteOwner(login: ClaudeLogin, p: LoginPlaces): Promise<void> {
  if (login.kind !== 'subscription') return;
  const folder = ownFolder(p, login.folder);
  if (!(await lstatOrNull(folder))) return;
  const live = await liveLogin(linkOf(p, login.folder));
  if (!live?.refreshToken) return;
  const config = await readJson(path.join(viewOf(p, login.folder).viewDir, '.claude.json'), MAX_CONFIG_BYTES);
  const owner = ClaudeLoginOwnerSchema.safeParse({
    refresh: createHash('sha256').update(live.refreshToken).digest('hex'),
    oauthAccount: (config as { oauthAccount?: unknown } | undefined)?.oauthAccount,
  });
  if (!owner.success) return;
  const file = path.join(folder, 'account.json');
  if (isDeepStrictEqual(await readGuestValidAsync(ClaudeLoginOwnerSchema, file, MAX_LOGIN_BYTES), owner.data)) return;
  await writeJsonAtomicAsync(file, owner.data);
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
