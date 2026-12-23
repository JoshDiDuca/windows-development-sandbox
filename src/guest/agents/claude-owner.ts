// Whose the live token of a .credentials.json is. Several config folders can share one such file (the main folder
// and the view of the main login): a /login writes the token and that config's oauthAccount, a renewal the token
// only. So the identities are compared with what each config said before the token changed, and nothing is named
// until token and identities have stayed the same. No session or log import: the self-test imports this file.
import { createHash } from 'node:crypto';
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
const RecordSchema = z.object({
  refresh: z.string(),
  /** What each config said at the last round before this token. */
  before: Ids,
  /** Whose the token before this one was. */
  prior: z.looseObject({}).nullable(),
  /** The last observation, and since when it has been the same. */
  seen: z.string(),
  since: z.number(),
  /** Set once this token was decided: its owner, or null for held. */
  owner: z.looseObject({}).nullable().optional(),
  settled: Ids,
  /** The identity each config had before it was corrected to the owner: going back to it proves no /login. */
  replaced: Ids,
  /** The token hash of the account.json written from here. */
  wrote: z.string().nullable(),
});
type TokenRecord = z.output<typeof RecordSchema>;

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
  readonly settleMs: number;
  readonly warn: (message: string) => void;
}

interface Config {
  readonly file: string;
  readonly stamp: Stamp | null;
  readonly block: Block | undefined;
}

const agreed = (ids: Ids): boolean => new Set(Object.values(ids).filter((id) => id !== null)).size <= 1;

/** The rule, for a token whose observation has stayed the same: its owner, or null to hold it. */
function judge(record: TokenRecord, ids: Ids, blocks: ReadonlyMap<string, Config>): Block | null {
  const present = Object.keys(ids).filter((k) => ids[k] !== null);
  const back = present.filter((k) => ids[k] === record.replaced[k]);
  const changed = present.filter((k) => k in record.before && ids[k] !== record.before[k] && !back.includes(k));
  const named = new Set(changed.map((k) => ids[k]));
  const login = named.size === 1 ? (blocks.get(changed[0]!)?.block ?? null) : null;
  if (record.owner !== undefined) return changed.length ? login : record.owner;
  // Configs that disagreed, or one that went back, make a change of token ambiguous: only agreement resolves it.
  if (!agreed(record.before) || back.length) return changed.length && agreed(ids) ? login : null;
  return changed.length ? login : record.prior;
}

/**
 * One round for one token. True while it is not decided yet. A decided owner is written to the account.json files and
 * into every config that names another account, so that the next /login in any of them shows.
 */
export async function trackOwner(t: TrackedToken): Promise<boolean> {
  const record = await readGuestValidAsync(RecordSchema, t.recordFile, MAX_LOGIN_BYTES);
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
      const state = (await readJson(file, MAX_CONFIG_BYTES)) as { oauthAccount?: unknown } | undefined;
      const block = state?.oauthAccount;
      configs.set(name, { file, stamp, block: idOf(block) === null ? undefined : (block as Block) });
    }
  } catch (e) {
    // Nothing is named from a half-read picture.
    t.warn('Whose a Claude login is cannot be read just now: ' + (e as Error).message);
    return true;
  }
  const ids: Ids = Object.fromEntries([...configs].map(([name, c]) => [name, idOf(c.block)]));
  const seen = JSON.stringify([refresh, ids]);
  const retract = async (): Promise<void> => {
    if (record?.wrote !== refresh) return;
    for (const file of t.outFiles) {
      const owner = await readGuestValidAsync(ClaudeLoginOwnerSchema, file, MAX_LOGIN_BYTES);
      if (owner?.refresh === refresh) await fs.promises.rm(file, { force: true });
    }
  };
  let known: Block | undefined;
  for (const file of record?.wrote === refresh ? [] : t.knownFiles) {
    const owner = await readGuestValidAsync(ClaudeLoginOwnerSchema, file, MAX_LOGIN_BYTES);
    if (owner?.refresh === refresh) known ??= owner.oauthAccount;
  }

  if (!record) {
    // Nothing has been seen change yet: the first config is the one the token was made in.
    const first = [...configs.values()][0]?.block;
    const prior = known ?? first ?? null;
    const start = { refresh, before: ids, prior, seen, since: Date.now(), settled: ids, replaced: {}, wrote: null };
    await writeJsonAtomicAsync(t.recordFile, start);
    return true;
  }
  if (record.seen !== seen) {
    await retract();
    let next: TokenRecord = { ...record, seen, since: Date.now(), wrote: null };
    if (record.refresh !== refresh) {
      // A token nobody decided about leaves the baseline and the owner before it as they were.
      const decided = record.owner !== undefined;
      const before = decided ? record.settled : record.before;
      const prior = decided ? (record.owner ?? null) : record.prior;
      next = { ...next, refresh, before, prior, owner: undefined };
    } else next.wrote = record.wrote;
    await writeJsonAtomicAsync(t.recordFile, next);
    return true;
  }
  if (Date.now() - record.since < t.settleMs) return true;

  let owner = known ?? judge(record, ids, configs);
  const named = textOf(owner?.organizationUuid);
  if (organization && named && organization !== named) owner = null;
  const next: TokenRecord = { ...record, owner, settled: ids, replaced: known ? {} : { ...record.replaced } };
  if (!owner) {
    await retract();
    next.wrote = null;
  } else {
    const value = { refresh, oauthAccount: owner };
    for (const file of t.outFiles) {
      const before = await readGuestValidAsync(ClaudeLoginOwnerSchema, file, MAX_LOGIN_BYTES);
      if (!isDeepStrictEqual(before, value)) await writeJsonAtomicAsync(file, value);
    }
    next.wrote = refresh;
    for (const [name, c] of configs) {
      const id = idOf(c.block);
      if (id === null || id === idOf(owner)) continue;
      if (await replaceAccount(c.file, c.stamp, owner)) {
        next.replaced[name] = id;
        next.settled = { ...next.settled, [name]: idOf(owner) };
      }
    }
    // What this round wrote is not news to the next one.
    next.seen = JSON.stringify([refresh, next.settled]);
  }
  if (!isDeepStrictEqual(next, record)) await writeJsonAtomicAsync(t.recordFile, next);
  return false;
}
