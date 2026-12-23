// The config folder of one saved Claude login (its "view"): links to everything in the main Claude folder, with its own
// .claude.json (a subscription's: a link to the one kept beside its token), merged with the main one both ways, so that
// running logins never see each other's account
// (docs/design/claude-saved-logins-2026-12.md, 4.4). The links lead to the owner's real settings, plugins and
// conversations: nothing here deletes through a link, deletes recursively, or deletes an entry of the main folder.
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { errMsg, fail } from '../../core/util/errors.js';
import { readBoundedFileAsync } from '../../shared/io/bounded.js';
import { writeJsonAtomicAsync } from '../../shared/io/json.js';
import { assertTestWritable } from '../../shared/test-guard.js';

export interface ViewPlaces {
  readonly mainDir: string; // state\claude
  readonly viewDir: string; // C:\nvm\claude-logins\views\<folder>
  readonly baseFile: string; // C:\nvm\claude-logins\base\<folder>.json
  /**
   * The login's real .claude.json: state\claude-logins\<folder>\.claude.json for a subscription (kept, the view has a
   * link to it), the view's own for a key. Nothing here writes through the link: a rename there would replace it.
   */
  readonly stateFile: string;
  readonly warn: (message: string) => void;
}

export type Json = Readonly<Record<string, unknown>>;

const CONFIG = '.claude.json';
const MAX_CONFIG_BYTES = 256 * 1024 * 1024;
/** Folders the main Claude folder must have before the links are made, or a login would make its own. */
const SHARED_FOLDERS = [
  'projects',
  'plugins',
  'skills',
  'agents',
  'commands',
  'todos',
  'plans',
  'file-history',
  'sessions',
  'shell-snapshots',
  'session-env',
  'paste-cache',
];
/** What every view has of its own: never linked, never moved to the main folder. */
const OWN_NAMES = new Set([
  '.credentials.json',
  'backups',
  'remote-settings.json',
  'policy-limits.json',
  'policy-limits.json.stamp.json',
  'mcp-needs-auth-cache.json',
]);
/** An entry changed this recently may still be being written: it is moved in a later round. */
const QUIET_MS = 5000;
/** A file this new is read again next time: a second write could leave its size and time as they are. */
const SETTLED_MS = 2000;
/** Claude's own lock on a config file: the folder `<file>.lock`, stale when not refreshed for this long. */
const LOCK_STALE_MS = 10_000;
const LOCK_REFRESH_MS = 2000;
const LOCK_WAIT_MS = 2000;

function isOwn(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith(CONFIG) || OWN_NAMES.has(lower) || /\.lock$|\.tmp$|\.tmp\./.test(lower);
}

function codeOf(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

async function lstatOrNull(file: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(file);
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null;
    throw e;
  }
}

/** Like lstatOrNull, following links: null also for a link whose target is gone. */
async function statOrNull(file: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(file);
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null;
    throw e;
  }
}

// --------------------------------------------------------------------------------------------------------------- links

async function ensureMain(mainDir: string): Promise<void> {
  for (const name of SHARED_FOLDERS) await fs.promises.mkdir(path.join(mainDir, name), { recursive: true });
  for (const [name, content] of [
    ['history.jsonl', ''],
    ['settings.json', '{}\n'],
  ] as const) {
    try {
      await fs.promises.writeFile(path.join(mainDir, name), content, { flag: 'wx' });
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') throw e;
    }
  }
}

const samePath = (a: string, b: string): boolean =>
  path.resolve(a.replace(/^\\\\\?\\/, '')).toLowerCase() === path.resolve(b).toLowerCase();

/** Makes `link` lead to `target`; a real entry in its place stays (it is waiting to be moved). */
async function linkTo(target: string, link: string): Promise<void> {
  const to = await statOrNull(target);
  if (!to) return;
  const there = await lstatOrNull(link);
  if (there && (!there.isSymbolicLink() || samePath(await fs.promises.readlink(link), target))) return;
  // unlink removes the link itself, a junction too, never what it leads to.
  if (there) await fs.promises.unlink(link);
  try {
    await fs.promises.symlink(path.resolve(target), link, to.isDirectory() ? 'junction' : 'file');
  } catch (e) {
    // EEXIST: another start of the same login made it first.
    if (codeOf(e) !== 'EEXIST') throw e;
  }
}

async function linkAll(p: ViewPlaces): Promise<void> {
  for (const name of await fs.promises.readdir(p.viewDir)) {
    const entry = path.join(p.viewDir, name);
    const stat = await lstatOrNull(entry);
    if (stat?.isSymbolicLink() && !(await statOrNull(entry))) await fs.promises.unlink(entry);
  }
  for (const name of await fs.promises.readdir(p.mainDir)) {
    if (!isOwn(name)) await linkTo(path.join(p.mainDir, name), path.join(p.viewDir, name));
  }
}

/**
 * Makes the view's .claude.json a link to the login's kept state file. A real file there (Claude replaced the link) is
 * written to the state file first.
 */
async function linkState(p: ViewPlaces): Promise<void> {
  const entry = path.join(p.viewDir, CONFIG);
  if (samePath(entry, p.stateFile)) return;
  const there = await lstatOrNull(entry);
  if (there?.isSymbolicLink()) {
    if (samePath(await fs.promises.readlink(entry), p.stateFile)) return;
    await fs.promises.unlink(entry);
  } else if (there) {
    let kept = false;
    await withConfigLock(entry, async () => {
      const state = await readObject(entry);
      if (state === 'broken') return p.warn('Not kept, because it cannot be read: ' + entry);
      if (state !== 'absent') await writeJsonAtomicAsync(p.stateFile, state);
      await fs.promises.rm(entry, { force: true });
      kept = true;
    });
    if (!kept) return;
  }
  await fs.promises.mkdir(path.dirname(p.stateFile), { recursive: true });
  try {
    await fs.promises.symlink(path.resolve(p.stateFile), entry, 'file');
  } catch (e) {
    // EEXIST: another start of the same login made it first.
    if (codeOf(e) !== 'EEXIST') throw e;
  }
}

// ------------------------------------------------------------------------------------------------------------ adoption

/** 'quiet' when nothing in it changed lately, 'busy' when something did, 'linked' when there is a link inside. */
async function stateOf(entry: string): Promise<'quiet' | 'busy' | 'linked'> {
  const stat = await fs.promises.lstat(entry);
  if (stat.isSymbolicLink()) return 'linked';
  if (Date.now() - stat.mtimeMs < QUIET_MS) return 'busy';
  if (!stat.isDirectory()) return 'quiet';
  for (const name of await fs.promises.readdir(entry)) {
    const state = await stateOf(path.join(entry, name));
    if (state !== 'quiet') return state;
  }
  return 'quiet';
}

const unchanged = async (file: string, before: fs.Stats): Promise<boolean> => {
  const now = await lstatOrNull(file);
  return now !== null && now.size === before.size && now.mtimeMs === before.mtimeMs;
};

/**
 * Puts a copy of `from` in the place of `to` in one step: written beside it, renamed over it (the view is on another
 * disk, so `from` itself cannot be renamed there). False when `from` changed while it was copied.
 */
async function replaceWithCopy(from: string, to: string, before: fs.Stats): Promise<boolean> {
  assertTestWritable(to);
  const temp = to + '.' + process.pid + '-' + Math.random().toString(36).slice(2) + '.tmp';
  try {
    await fs.promises.copyFile(from, temp, fs.constants.COPYFILE_EXCL);
    if (!(await unchanged(from, before))) return false;
    // As writeFileAtomicAsync does: antivirus or a reader can hold the target for a moment.
    for (let attempt = 1; ; attempt++) {
      try {
        await fs.promises.rename(temp, to);
        return true;
      } catch (e) {
        if (attempt >= 8 || !['EPERM', 'EBUSY', 'EACCES'].includes(codeOf(e) ?? '')) throw e;
        await delay(50 * attempt);
      }
    }
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
}

const CHUNK_BYTES = 1024 * 1024;

/** Whether `file` starts with everything `start` holds. */
async function startsWith(file: string, start: string): Promise<boolean> {
  const handles: fs.promises.FileHandle[] = [];
  try {
    for (const name of [file, start]) handles.push(await fs.promises.open(name, 'r'));
    const [whole, part] = handles as [fs.promises.FileHandle, fs.promises.FileHandle];
    const size = (await part.stat()).size;
    const buffers = [Buffer.alloc(CHUNK_BYTES), Buffer.alloc(CHUNK_BYTES)] as const;
    for (let at = 0; at < size; at += CHUNK_BYTES) {
      const length = Math.min(CHUNK_BYTES, size - at);
      const a = await whole.read(buffers[0], 0, length, at);
      const b = await part.read(buffers[1], 0, length, at);
      if (a.bytesRead !== length || b.bytesRead !== length) return false;
      if (!buffers[0].subarray(0, length).equals(buffers[1].subarray(0, length))) return false;
    }
    return true;
  } finally {
    for (const handle of handles) await handle.close();
  }
}

/**
 * Moves a real entry of the view into the main folder, file by file; where both have a file, the newer one is kept,
 * but a transcript (.jsonl, which only grows) only when it goes on from main's: else both stay.
 * Only files that arrived are removed from the view, and only folders that are empty by then.
 */
async function moveToMain(from: string, to: string, warn: ViewPlaces['warn']): Promise<void> {
  const source = await lstatOrNull(from);
  if (!source || source.isSymbolicLink()) return;
  const target = await statOrNull(to);
  if (target && target.isDirectory() !== source.isDirectory()) {
    warn('Not shared with the other Claude logins: ' + from + ' is a file in one place and a folder in the other.');
    return;
  }
  if (source.isDirectory()) {
    await fs.promises.mkdir(to, { recursive: true });
    for (const name of await fs.promises.readdir(from)) {
      await moveToMain(path.join(from, name), path.join(to, name), warn);
    }
    try {
      await fs.promises.rmdir(from);
    } catch (e) {
      // Something was written into it meanwhile: it goes in a later round.
      if (codeOf(e) !== 'ENOTEMPTY' && codeOf(e) !== 'ENOENT') throw e;
    }
    return;
  }
  const transcript = target !== null && to.toLowerCase().endsWith('.jsonl');
  if (transcript && !(await startsWith(from, to))) {
    warn('Not moved, the main folder has lines this file has not: ' + from);
    return;
  }
  if ((!target || transcript || source.mtimeMs > target.mtimeMs) && !(await replaceWithCopy(from, to, source))) return;
  if (await unchanged(from, source)) await fs.promises.unlink(from);
}

/** Every entry Claude made in the view that is not a link: moved to the main folder and linked. */
async function adopt(p: ViewPlaces): Promise<void> {
  for (const name of await fs.promises.readdir(p.viewDir)) {
    if (isOwn(name)) continue;
    const entry = path.join(p.viewDir, name);
    try {
      if ((await lstatOrNull(entry))?.isSymbolicLink() !== false) continue;
      const state = await stateOf(entry);
      if (state === 'linked') p.warn('Not shared with the other Claude logins: there is a link inside ' + entry + '.');
      if (state !== 'quiet') continue;
      const target = path.join(p.mainDir, name);
      await moveToMain(entry, target, p.warn);
      await linkTo(target, entry);
    } catch (e) {
      // ENOENT: it went away, or another start of the same login moved it first.
      if (codeOf(e) !== 'ENOENT') p.warn('Could not share ' + entry + ' with the other Claude logins: ' + errMsg(e));
    }
  }
}

// ------------------------------------------------------------------------------------------------------- .claude.json

const PROJECT_KEYS = [
  'hasTrustDialogAccepted',
  'hasCompletedProjectOnboarding',
  'allowedTools',
  'mcpServers',
  'mcpContextUris',
  'enabledMcpjsonServers',
  'disabledMcpjsonServers',
  'disabledMcpServers',
  'hasClaudeMdExternalIncludesApproved',
];
const ONBOARDING = 'hasCompletedOnboarding';
const TOP_KEYS = [
  'theme',
  'editorMode',
  'verbose',
  'autoCompactEnabled',
  'preferredNotifChannel',
  'diffTool',
  ONBOARDING,
];

function objectOf(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function valueAt(state: Json, keys: readonly string[]): unknown {
  let value: unknown = state;
  for (const key of keys) {
    const object = objectOf(value);
    value = Object.hasOwn(object, key) ? object[key] : undefined;
  }
  return value;
}

/** A copy of `state` with the value at `keys`; undefined removes it (and makes no parents on the way). */
function withValue(state: Json, keys: readonly string[], value: unknown): Json {
  const [key = '', ...rest] = keys;
  if (value === undefined && !Object.hasOwn(state, key)) return state;
  const next = rest.length ? withValue(objectOf(valueAt(state, [key])), rest, value) : value;
  if (next !== undefined) return { ...state, [key]: next };
  return Object.fromEntries(Object.entries(state).filter(([k]) => k !== key));
}

/** The places of every shared part that one of these states has. */
function unitsIn(...states: readonly Json[]): string[][] {
  const found = new Map<string, string[]>();
  const add = (...keys: string[]): void => void found.set(JSON.stringify(keys), keys);
  for (const state of states) {
    for (const name of Object.keys(objectOf(state.mcpServers))) add('mcpServers', name);
    for (const [project, settings] of Object.entries(objectOf(state.projects))) {
      for (const key of PROJECT_KEYS) if (Object.hasOwn(objectOf(settings), key)) add('projects', project, key);
    }
    for (const key of TOP_KEYS) if (Object.hasOwn(state, key)) add(key);
  }
  return [...found.values()];
}

/** Only the shared parts of `state`. */
function sharedParts(state: Json): Json {
  return unitsIn(state).reduce<Json>((out, keys) => withValue(out, keys, valueAt(state, keys)), {});
}

/** `state` without what belongs to the account: what a view's .claude.json starts from. */
export function withoutAccount(state: Json): Json {
  const named = ['primaryApiKey', 'customApiKeyResponses', 'cachedExtraUsageDisabledReason', 'passesEligibilityCache'];
  return Object.fromEntries(
    Object.entries(state).filter(([key]) => !named.includes(key) && !/^(cached|oauth)|Cache$/.test(key)),
  );
}

/** Pure three-way merge of the shared parts. */
export function mergeState(main: Json, view: Json, base: Json): { main: Json; view: Json; mainChanged: boolean } {
  let nextMain = main;
  let nextView = view;
  let mainChanged = false;
  for (const keys of unitsIn(main, view, base)) {
    const theirs = valueAt(main, keys);
    const ours = valueAt(view, keys);
    if (isDeepStrictEqual(theirs, ours)) continue;
    // The reset /logout makes belongs to the one login that signed out: it travels neither way.
    const fromView = !isDeepStrictEqual(ours, valueAt(base, keys));
    if (keys[0] === ONBOARDING && (fromView ? ours : theirs) === false) continue;
    if (!fromView) {
      nextView = withValue(nextView, keys, theirs);
    } else {
      nextMain = withValue(nextMain, keys, ours);
      mainChanged = true;
    }
  }
  return { main: nextMain, view: nextView, mainChanged };
}

const StampSchema = z.object({ size: z.number(), mtimeMs: z.number(), ctimeMs: z.number() });
type Stamp = z.output<typeof StampSchema>;
/** The base file: the shared parts at the last merge, and both files as they were then (null: read it again). */
const BaseSchema = z.object({
  units: z.record(z.string(), z.unknown()),
  /** identityOf the view's file, to know it again. */
  identity: z.array(z.unknown()),
  main: StampSchema.nullable(),
  view: StampSchema.nullable(),
});
type Base = z.output<typeof BaseSchema>;

/** What Claude writes once into a config file and keeps: another value means the file was made anew. */
const identityOf = (view: Json): unknown[] => [view.firstStartTime ?? null, view.machineID ?? null];

/**
 * Whether the view's file is not the one the base describes (Claude recreated it, empty or fresh): what it lacks was
 * then never removed by anyone.
 */
function madeAnew(view: Json, base: Base): boolean {
  const now = identityOf(view);
  // Only a value the file had before counts: Claude adds the missing one on a first run.
  if (base.identity.some((v, i) => v !== null && !isDeepStrictEqual(v, now[i]))) return true;
  // Claude's own removals leave the key behind, empty; a file made anew does not have it.
  return ['mcpServers', 'projects'].some((key) => Object.hasOwn(base.units, key) && !Object.hasOwn(view, key));
}

async function stampOf(file: string): Promise<Stamp | null> {
  const stat = await statOrNull(file);
  return stat && { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

/** The stamp to remember for a file that was read after `stamp` was taken. */
const settled = (stamp: Stamp | null): Stamp | null =>
  stamp && Date.now() - stamp.mtimeMs >= SETTLED_MS ? stamp : null;

/** The file's object; 'absent' when it is not there, 'broken' when it is there and cannot be read as one. */
async function readObject(file: string): Promise<Json | 'absent' | 'broken'> {
  if (!(await lstatOrNull(file))) return 'absent';
  const bytes = await readBoundedFileAsync(file, MAX_CONFIG_BYTES);
  if (!bytes) return 'broken';
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : 'broken';
  } catch {
    return 'broken';
  }
}

/** Runs `work` holding Claude's own lock on `file`; false when another holder kept it for the whole wait. */
async function withConfigLock(file: string, work: () => Promise<void>): Promise<boolean> {
  const lock = file + '.lock';
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await fs.promises.mkdir(lock);
      break;
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') throw e;
      const held = await statOrNull(lock);
      if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS) {
        // ENOENT: another waiter removed it first.
        await fs.promises.rmdir(lock).catch((gone: unknown) => {
          if (codeOf(gone) !== 'ENOENT') throw gone;
        });
      } else if (Date.now() > deadline) {
        return false;
      } else {
        await delay(100);
      }
    }
  }
  // A stalled mapped folder can make the work outlast the stale time: Claude would then take the lock over.
  const refresh = setInterval(() => {
    const now = new Date();
    // A failed refresh only ages the lock; the check before each write still holds.
    fs.promises.utimes(lock, now, now).catch(() => undefined);
  }, LOCK_REFRESH_MS);
  try {
    await work();
    return true;
  } finally {
    clearInterval(refresh);
    await fs.promises.rmdir(lock);
  }
}

/**
 * Writes unless the file changed since it was read: Claude writes without its lock when it cannot get it. False then,
 * and the next round merges again.
 */
async function writeIfUnchanged(file: string, value: Json, read: Stamp | null): Promise<boolean> {
  if (!isDeepStrictEqual(await stampOf(file), read)) return false;
  await writeJsonAtomicAsync(file, value);
  return true;
}

async function readBase(file: string): Promise<Base | null> {
  const value = await readObject(file);
  const parsed = BaseSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * What a login's .claude.json starts from: main's without its account, and `oauthAccount`, the login's own. An owner of
 * main is never copied.
 */
export function seedState(main: Json, oauthAccount?: unknown): Json {
  // A main login that is signed out right now says nothing about this one, which went through onboarding with it.
  const own = main[ONBOARDING] === false ? { ...withoutAccount(main), [ONBOARDING]: true } : withoutAccount(main);
  // Its first start, so that there is always a value a file made anew would not have (identityOf).
  return {
    firstStartTime: new Date().toISOString(),
    ...own,
    ...(oauthAccount === undefined ? {} : { oauthAccount }),
  };
}

/** Both .claude.json files held and read: seeds the login's, or merges the two, and remembers the result. */
async function mergeLocked(p: ViewPlaces, mainFile: string, viewFile: string, base: Base | null): Promise<void> {
  const mainStamp = await stampOf(mainFile);
  const viewStamp = await stampOf(viewFile);
  const main = await readObject(mainFile);
  const view = await readObject(viewFile);
  if (main === 'broken' || view === 'broken') {
    p.warn('Not merged, because it cannot be read: ' + (main === 'broken' ? mainFile : viewFile));
    return;
  }
  if (main === 'absent') return;
  // No base (first use in this sandbox), or a file made anew: seeded, never merged. The state file outlives the base,
  // so what it has and main has not may be what was removed in main since.
  if (view === 'absent' || !base || madeAnew(view, base)) {
    const seed = seedState(main, view === 'absent' ? undefined : view.oauthAccount);
    if (!(await writeIfUnchanged(viewFile, seed, viewStamp))) return;
    const first: Base = { units: sharedParts(seed), identity: identityOf(seed), main: settled(mainStamp), view: null };
    await writeJsonAtomicAsync(p.baseFile, first);
    return;
  }
  const merged = mergeState(main, view, base.units);
  if (merged.mainChanged && !(await writeIfUnchanged(mainFile, merged.main, mainStamp))) return;
  const viewChanged = !isDeepStrictEqual(merged.view, view);
  if (viewChanged && !(await writeIfUnchanged(viewFile, merged.view, viewStamp))) return;
  let units = sharedParts(merged.view);
  // A reset that was held back stays "changed in the view", or the next merge would take it back from main.
  if (merged.view[ONBOARDING] === false) units = withValue(units, [ONBOARDING], merged.main[ONBOARDING]);
  const next: Base = {
    units,
    identity: identityOf(merged.view),
    // A file just written is read once more next time, rather than trusted by a stamp another write may share.
    main: merged.mainChanged ? null : settled(mainStamp),
    view: viewChanged ? null : settled(viewStamp),
  };
  if (!isDeepStrictEqual(next, base)) await writeJsonAtomicAsync(p.baseFile, next);
}

async function mergeConfig(p: ViewPlaces): Promise<void> {
  const mainFile = path.join(p.mainDir, CONFIG);
  const viewFile = p.stateFile;
  // Claude's lock is beside the path it opens: the one in the view.
  const viewLock = path.join(p.viewDir, CONFIG);
  try {
    const mainStamp = await stampOf(mainFile);
    const viewStamp = await stampOf(viewFile);
    // A base without its view file says nothing: everything in it would look removed in the view.
    if (!viewStamp) await fs.promises.rm(p.baseFile, { force: true });
    if (!mainStamp) return;
    const base = await readBase(p.baseFile);
    // Neither file changed since the last merge: they are not read (main's is large and on the mapped folder).
    if (base?.main && isDeepStrictEqual(base.main, mainStamp) && isDeepStrictEqual(base.view, viewStamp)) return;
    let locked = false;
    const free = await withConfigLock(mainFile, async () => {
      locked = await withConfigLock(viewLock, () => mergeLocked(p, mainFile, viewFile, base));
    });
    if (!free || !locked) p.warn('Not merged this time, another Claude is writing: ' + (free ? viewFile : mainFile));
  } catch (e) {
    p.warn('Could not merge ' + viewFile + ' with the main one: ' + errMsg(e));
  }
}

// ---------------------------------------------------------------------------------------------------------------------

/** Builds or completes the view: links, adoption, the .claude.json merge. Throws when it cannot be made. */
export async function prepareView(p: ViewPlaces): Promise<void> {
  await ensureMain(p.mainDir);
  await fs.promises.mkdir(p.viewDir, { recursive: true });
  await adopt(p);
  await linkAll(p);
  await linkState(p);
  await mergeConfig(p);
}

/** Adoption and the merge only; no view yet: nothing. Problems go to warn. */
export async function syncView(p: ViewPlaces): Promise<void> {
  try {
    if (!(await statOrNull(p.viewDir))) return;
    await adopt(p);
    await linkState(p);
  } catch (e) {
    p.warn('Could not look through ' + p.viewDir + ': ' + errMsg(e));
    return;
  }
  await mergeConfig(p);
}

/** Approves a key in the view's .claude.json (its last 20 characters; also taken off `rejected`). */
export async function approveKey(viewDir: string, apiKey: string): Promise<void> {
  const file = path.join(viewDir, CONFIG);
  const tail = apiKey.slice(-20);
  const free = await withConfigLock(file, async () => {
    const state = await readObject(file);
    if (state === 'broken') fail('Cannot read ' + file + '.', 'Delete that file and start the login again.');
    const current = state === 'absent' ? {} : state;
    const responses = objectOf(current.customApiKeyResponses);
    const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
    const approved = list(responses.approved);
    const rejected = list(responses.rejected);
    if (approved.includes(tail) && !rejected.includes(tail)) return;
    await writeJsonAtomicAsync(file, {
      ...current,
      customApiKeyResponses: {
        ...responses,
        approved: [...approved.filter((k) => k !== tail), tail],
        rejected: rejected.filter((k) => k !== tail),
      },
    });
  });
  if (!free) fail('Another Claude is writing ' + file + '.', 'Start it again in a moment.');
}
