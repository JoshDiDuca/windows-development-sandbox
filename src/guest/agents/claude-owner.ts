// Whose the live token of a .credentials.json is. Several config folders can share one such file (the main folder
// and the view of the main login): a /login writes the token and that config's oauthAccount, a renewal the token
// only. So the identities are compared with what each config said before the token changed, and nothing is named
// until token and identities have stayed the same. No session or log import: the self-test imports this file.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { ClaudeLoginOwnerSchema, usableLogin } from '../../shared/accounts/claude-logins.js';
import { readBoundedFileAsync, readGuestValidAsync } from '../../shared/io/bounded.js';
import { writeJsonAtomicAsync } from '../../shared/io/json.js';
import { replaceAccount, stampOf, type Stamp } from './claude-view.js';

/** How long a token and the identities must stay as they are: Claude writes the two files of a /login apart. */
export const SETTLE_MS = 5000;
const MAX_LOGIN_BYTES = 1024 * 1024;
const MAX_CONFIG_BYTES = 256 * 1024 * 1024;
const STAMP_SETTLED_MS = 2000;

type Block = Record<string, unknown>;

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
export const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** The parsed file, undefined when it is not there or blank; throws when it cannot be read. */
export async function readJson(file: string, max: number): Promise<unknown> {
  try {
    await fs.promises.lstat(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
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

/** Which account an oauthAccount block names, or null. */
function idOf(block: unknown): string | null {
  const o = (block ?? {}) as { accountUuid?: unknown; organizationUuid?: unknown };
  const account = textOf(o.accountUuid);
  return account ? account + '/' + (textOf(o.organizationUuid) ?? '') : null;
}

const Ids = z.record(z.string(), z.string().nullable());
type Ids = z.output<typeof Ids>;
/** Kept in the state folder, so that closing the sandbox forgets nothing: hashes and account ids only. */
const RecordSchema = z.object({
  refresh: z.string(),
  /** What each config said at the last round before this token. */
  before: Ids,
  /** Whose the token before this one was. */
  prior: z.string().nullable(),
  /** What each config said at the last round; a view that is gone or blank still counts as saying it. */
  last: Ids,
  /** The last observation, and since when it has been the same. */
  seen: z.string(),
  since: z.number(),
  /** Set once this token was decided: its owner, or null for held. */
  owner: z.string().nullable().optional(),
  settled: Ids,
  /** The identity each config had before it was corrected to the owner: going back to it proves no /login. */
  replaced: Ids,
  /** The token hash of the account.json written from here. */
  wrote: z.string().nullable(),
  /** The sandbox run that made the last observation. */
  boot: z.string(),
  /** A tab's view shared the file in that run, so a /login could have happened unseen. */
  tabbed: z.boolean(),
  /** This token appeared while a view shared the file: it is not the one the PC put there. */
  foreign: z.boolean(),
});
export type TokenRecord = z.output<typeof RecordSchema>;

/** The record; `broken` when something is there that is not one (a write cut off). */
export async function readRecord(file: string): Promise<{ record: TokenRecord | null; broken: boolean }> {
  try {
    const parsed = RecordSchema.safeParse(await readJson(file, MAX_LOGIN_BYTES));
    if (parsed.success) return { record: parsed.data, broken: false };
  } catch {
    return { record: null, broken: true };
  }
  return { record: null, broken: await exists(file) };
}

/** Written in place: the state folder is on the share, and a half-written record counts as none. */
async function writeRecord(file: string, record: TokenRecord): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, JSON.stringify(record));
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.promises.lstat(file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/** The same for as long as this sandbox runs: its file is on the sandbox disk. */
async function bootId(file: string): Promise<string> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.promises.writeFile(file, randomUUID(), { flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  return fs.promises.readFile(file, 'utf8');
}

/** How often a config file was opened; an unchanged one is not (the main one is large and on the share). */
export const configReads = { count: 0 };
const blocks = new Map<string, { readonly stamp: Stamp; readonly block: Block | undefined }>();

async function blockOf(file: string, stamp: Stamp | null): Promise<Block | undefined> {
  const known = blocks.get(file);
  if (known && isDeepStrictEqual(known.stamp, stamp)) return known.block;
  configReads.count++;
  const state = (await readJson(file, MAX_CONFIG_BYTES)) as { oauthAccount?: unknown } | undefined;
  const block = idOf(state?.oauthAccount) === null ? undefined : (state!.oauthAccount as Block);
  // A file just written is read once more, rather than trusted by a stamp another write may share.
  if (stamp && Date.now() - stamp.mtimeMs >= STAMP_SETTLED_MS) blocks.set(file, { stamp, block });
  else blocks.delete(file);
  return block;
}

export interface TrackedToken {
  readonly recordFile: string;
  /** The folder holding the .credentials.json. */
  readonly tokenDir: string;
  /** Every config that shares it, by a name that stays. */
  readonly configs: ReadonlyMap<string, string>;
  /** account.json files that may already say whose the token is. */
  readonly knownFiles: readonly string[];
  /** account.json files to write. */
  readonly outFiles: readonly string[];
  /** A file on the sandbox disk that tells one run of the sandbox from the next. */
  readonly bootFile: string;
  /** The file's link was just moved here: what the configs say now was learnt from another token. */
  readonly repointed?: boolean;
  readonly settleMs: number;
  readonly warn: (message: string) => void;
}

interface Config {
  readonly file: string;
  readonly stamp: Stamp | null;
  readonly block: Block | undefined;
}

const agreed = (ids: Ids): boolean => new Set(Object.values(ids).filter((id) => id !== null)).size <= 1;

/** The rule, for a token whose observation has stayed the same: its owner's id, or null to hold it. */
function judge(record: TokenRecord, ids: Ids): string | null {
  const present = Object.keys(ids).filter((k) => ids[k] !== null);
  const back = present.filter((k) => ids[k] === record.replaced[k]);
  const changed = present.filter((k) => k in record.before && ids[k] !== record.before[k] && !back.includes(k));
  const named = new Set(changed.map((k) => ids[k]));
  const login = named.size === 1 ? ([...named][0] ?? null) : null;
  if (record.owner !== undefined) return changed.length ? login : record.owner;
  // Configs that disagreed, or one that went back, make a change of token ambiguous: only agreement resolves it.
  if (!agreed(record.before) || back.length) return changed.length && agreed(ids) ? login : null;
  return changed.length ? login : record.prior;
}

interface Note {
  readonly file: string;
  readonly refresh: string;
  readonly block: Block;
}

async function readNotes(files: readonly string[]): Promise<Note[]> {
  const notes: Note[] = [];
  for (const file of new Set(files)) {
    const owner = await readGuestValidAsync(ClaudeLoginOwnerSchema, file, MAX_LOGIN_BYTES);
    if (owner) notes.push({ file, refresh: owner.refresh, block: owner.oauthAccount });
  }
  return notes;
}

/**
 * Writes down that a tab is about to start on these configs, with or without a token to look at: a /login in it that
 * nothing sees before the sandbox closes must not be taken for the account from before.
 */
export async function noteTab(t: Pick<TrackedToken, 'recordFile' | 'bootFile' | 'configs'>): Promise<void> {
  const boot = await bootId(t.bootFile);
  const { record } = await readRecord(t.recordFile);
  const ids: Ids = {};
  for (const [name, file] of t.configs) ids[name] = idOf(await blockOf(file, await stampOf(file)));
  const blank = { refresh: '', before: ids, prior: null, last: ids, seen: '', since: 0, owner: null, settled: ids };
  const known: TokenRecord = record ?? { ...blank, replaced: {}, wrote: null, boot, tabbed: true, foreign: false };
  // A config that shares the file from now on is compared with what it says before the tab runs.
  await writeRecord(t.recordFile, {
    ...known,
    before: { ...ids, ...known.before },
    settled: { ...ids, ...known.settled },
    last: { ...ids, ...known.last },
    boot,
    tabbed: true,
  });
}

/**
 * One round for one token. True while it is not decided yet. A decided owner is written to the account.json files and
 * into every config that names another account, so that the next /login in any of them shows.
 */
export async function trackOwner(t: TrackedToken): Promise<boolean> {
  const boot = await bootId(t.bootFile);
  const { record, broken } = await readRecord(t.recordFile);
  let refresh: string;
  let organization: string | undefined;
  const configs = new Map<string, Config>();
  try {
    const credentials = await readJson(path.join(t.tokenDir, '.credentials.json'), MAX_LOGIN_BYTES);
    const live = usableLogin(credentials);
    if (!live?.refreshToken) return false;
    refresh = sha256(live.refreshToken);
    organization = textOf((credentials as { organizationUuid?: unknown }).organizationUuid);
    for (const [name, file] of t.configs) {
      const stamp = await stampOf(file);
      configs.set(name, { file, stamp, block: await blockOf(file, stamp) });
    }
  } catch (e) {
    // Nothing is named from a half-read picture.
    t.warn('Whose a Claude login is cannot be read just now: ' + (e as Error).message);
    return true;
  }
  const isView = (name: string): boolean => name.startsWith('view');
  // Views are on the sandbox disk: what one said is remembered after it is gone, or made anew without an account.
  const ids: Ids = Object.fromEntries(
    [...configs].map(([name, c]) => [name, idOf(c.block) ?? (isView(name) ? (record?.last[name] ?? null) : null)]),
  );
  const viewThere = [...configs].some(([name, c]) => isView(name) && c.stamp !== null);
  const tabbed = viewThere || (record?.boot === boot && record.tabbed);
  const seen = JSON.stringify([refresh, ids]);
  const notes = await readNotes([...t.knownFiles, ...t.outFiles]);
  const said = notes.filter((n) => n.refresh === refresh && t.knownFiles.includes(n.file));
  // What was written from here proves nothing anew: only the PC's own note is taken at its word.
  const known = record?.wrote === refresh && !t.repointed ? undefined : said[0]?.block;
  const retract = async (): Promise<void> => {
    if (record?.wrote !== refresh) return;
    for (const note of notes) {
      if (note.refresh === refresh && t.outFiles.includes(note.file)) await fs.promises.rm(note.file, { force: true });
    }
  };
  const fresh = { refresh, before: ids, last: ids, seen, since: Date.now(), settled: ids, boot, tabbed };

  let current: TokenRecord;
  if (t.repointed) {
    // The tab read another token until now, so what its view says is no news about this one.
    const prior = idOf(known);
    current = { ...fresh, prior, owner: prior, replaced: record?.replaced ?? {}, wrote: null, foreign: false };
  } else if (!record) {
    // Main's own identity is taken at its word only on the first start: no record, and never a note.
    const first = !broken && !(await exists(t.outFiles[0]!));
    const prior = idOf(known) ?? (first ? (Object.values(ids)[0] ?? null) : null);
    current = { ...fresh, prior, replaced: {}, wrote: null, foreign: false };
    if (!known) {
      await writeRecord(t.recordFile, current);
      return true;
    }
  } else if (record.seen !== seen) {
    await retract();
    current = { ...record, last: ids, seen, since: Date.now(), boot, tabbed, wrote: null };
    if (record.refresh === refresh) {
      current.wrote = record.wrote;
    } else if (record.boot !== boot && record.tabbed) {
      // Another token than the last run saw, and a tab of that run could have signed in unseen.
      current = { ...current, refresh, before: ids, prior: null, owner: null, settled: ids, foreign: true };
    } else {
      // A token nobody decided about leaves the baseline and the owner before it as they were.
      const decided = record.owner !== undefined;
      const before = decided ? record.settled : record.before;
      const prior = decided ? (record.owner ?? null) : record.prior;
      current = { ...current, refresh, before, prior, owner: undefined, foreign: tabbed };
    }
    if (!known) {
      await writeRecord(t.recordFile, current);
      return true;
    }
  } else {
    if (!known && Date.now() - record.since < t.settleMs) return true;
    current = { ...record, boot, tabbed };
  }

  let owner = known ? idOf(known) : t.repointed ? (current.owner ?? null) : judge(current, ids);
  const blockFor = (id: string): Block | undefined =>
    [known, ...[...configs.values()].map((c) => c.block), ...notes.map((n) => n.block)].find((b) => idOf(b) === id);
  const block = owner ? blockFor(owner) : undefined;
  const named = textOf(block?.organizationUuid);
  if (!block || (organization && named && organization !== named)) owner = null;
  const next: TokenRecord = { ...current, owner, settled: ids, replaced: known ? {} : { ...current.replaced } };
  if (!owner) {
    await retract();
    next.wrote = null;
  } else {
    const value = { refresh, oauthAccount: block! };
    for (const file of t.outFiles) {
      const before = await readGuestValidAsync(ClaudeLoginOwnerSchema, file, MAX_LOGIN_BYTES);
      if (!isDeepStrictEqual(before, value)) await writeJsonAtomicAsync(file, value);
    }
    next.wrote = refresh;
    for (const [name, c] of configs) {
      const id = idOf(c.block);
      if (id === null || id === owner) continue;
      if (await replaceAccount(c.file, c.stamp, block!)) {
        next.replaced[name] = id;
        next.settled = { ...next.settled, [name]: owner };
      }
    }
    // What this round wrote is not news to the next one.
    next.last = next.settled;
    next.seen = JSON.stringify([refresh, next.settled]);
  }
  if (!isDeepStrictEqual(next, record)) await writeRecord(t.recordFile, next);
  return false;
}
