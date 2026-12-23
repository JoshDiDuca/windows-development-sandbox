// Every saved Claude login as claude-<name> in the sandbox, the PC's side (docs/design/claude-saved-logins-2026-12.md):
// what a launch or a change hands over, and the renewed logins taken back into the store. A refresh token works once,
// so exactly one file per login is renewed: <data>\state\claude\.credentials.json for the active one, its own folder
// below state\claude-logins for any other. The saved copy is a backup: it is never replaced by a blank or older
// file, and a file that could not be taken back is neither written over nor deleted. The sandbox writes those files:
// size-capped, checked with zod, never through a link. Nothing here puts a token or a key in the record, a note or an
// error.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  CLAUDE_LOGINS_FOLDER,
  ClaudeLoginOwnerSchema,
  fingerprint,
  loginCommands,
  MAX_CLAUDE_LOGINS,
  usableLogin,
  withLogin,
  type ClaudeLogin,
  type ClaudeLogins,
} from '../../shared/accounts/index.js';
import { RunDir } from '../../shared/channel/index.js';
import { JsonFile, safeRemove, withFileLock } from '../../shared/io/index.js';
import type { Config } from '../../core/types.js';
import { assertNoLinks, UserError } from '../../core/util/index.js';
import { SandboxChannel } from '../channel/index.js';
import { LastStartRecord } from '../life/index.js';
import {
  AccountStore,
  claudeMarks,
  compareClaude,
  readLive,
  writeSandboxJson,
  type Account,
  type TokenOwner,
} from '../profile/index.js';
import { sandboxState, type SandboxState } from '../sandbox/index.js';
import { hostDataFolder, hostDataRoot, setNameOf, storageOf } from '../storage/index.js';
import { accountsDir } from './store.js';

const LIVE_FILE = '.credentials.json';
const OWNER_FILE = 'account.json';
/** Beside the folders: the sandbox's name for the main file's token, whichever login is active. */
const MAIN_OWNER_FILE = 'main-account.json';

const Folder = z
  .string()
  .max(48)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
/** <storage>\accounts\claude-logins\<data set>.json */
const RecordSchema = z.object({
  /** What the launch decided (the setting, every project's vote, persistAgentState). */
  enabled: z.boolean(),
  folders: z
    .array(
      z.object({
        folder: Folder,
        names: z.array(z.string().max(40)).max(64), // the saved logins that use it; none: kept for its file
      }),
    )
    .max(256),
  /** SHA-256 of the refresh tokens the PC has put or seen saved in this data set: copies of its own. */
  wrote: z.array(z.string().max(64)).max(256).default([]),
  /** Folders whose login you removed. */
  removed: z.array(Folder).max(256).default([]),
  /** Logins that could not be taken back ('main' or a folder), since when, and whether you were told. */
  held: z
    .array(z.object({ id: z.string().max(48), since: z.number(), told: z.boolean() }))
    .max(257)
    .default([]),
  /** fingerprint() of the payload last sent. */
  sent: z.string().max(128).nullable(),
});
type Shared = z.output<typeof RecordSchema>;

export interface ClaudeLoginsDelivery {
  /** null: nothing is handed over or cleared (something could not be saved first). */
  readonly payload: ClaudeLogins | null;
  readonly notes: readonly string[];
}

/** What a take-back could not do: those files are left as they are. */
interface Held {
  /** The main file's login could not be saved. */
  main: boolean;
  readonly folders: Set<string>;
}

/** How long a login waits to be named before you are told: the sandbox names it within a few minutes. */
const HELD_NOTE_MS = 10 * 60 * 1000;
const MAIN = 'main';

const tokenHash = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

/** A folder name of its own for good: never one another account's sessions or views have known. */
export function uniqueFolder(base: string): string {
  return base.slice(0, 39).replace(/-$/, '') + '-' + crypto.randomBytes(4).toString('hex');
}

/** Records `token` as one of the PC's own copies (the newest 256). */
function remember(record: Shared, token: string): void {
  const hash = tokenHash(token);
  if (!record.wrote.includes(hash)) record.wrote = [...record.wrote, hash].slice(-256);
}

/** The ids of an oauthAccount block, for the sandbox to tell whose a folder's login should be. */
function accountIds(oauthAccount: unknown): ClaudeLogin['account'] {
  const given = (oauthAccount ?? {}) as Record<string, unknown>;
  const id = (v: unknown): string | undefined => (typeof v === 'string' && v && v.length <= 64 ? v : undefined);
  const accountUuid = id(given.accountUuid);
  const organizationUuid = id(given.organizationUuid);
  if (!accountUuid && !organizationUuid) return undefined;
  return { ...(accountUuid ? { accountUuid } : {}), ...(organizationUuid ? { organizationUuid } : {}) };
}

export class ClaudeLoginShare {
  /** Per data set, what the files looked like at the last complete pass (the watcher's cheap check). */
  private static readonly seen = new Map<string, string>();
  /** The last refresh() left a login it could not take back yet. */
  unsaved = false;

  constructor(
    private readonly storageRoot: string,
    private readonly store: AccountStore = new AccountStore(storageRoot),
    private readonly sandbox: () => SandboxState = sandboxState,
    private readonly newFolder: (base: string, taken: ReadonlySet<string>) => string = uniqueFolder,
    private readonly now: () => number = Date.now,
  ) {}

  /** Before a launch, with no sandbox of this data set running. */
  prepare(dataPath: string, enabled: boolean, isRunning: (dataSet: string) => boolean): ClaudeLoginsDelivery {
    return this.locked(() => {
      const own = setNameOf(dataPath);
      // This data set's main login is left to the decision of this launch (off: it is not touched).
      this.backAll(dataPath);
      const before = this.record(own).read();
      this.record(own).write({
        enabled,
        folders: before?.folders ?? [],
        wrote: before?.wrote ?? [],
        removed: before?.removed ?? [],
        held: before?.held ?? [],
        sent: null,
      });
      // Logins another data set's running sandbox holds are its own until it stops.
      const elsewhere = new Map<string, string>();
      for (const set of this.recorded()) {
        if (set === own || !isRunning(set)) continue;
        const theirs =
          this.record(set)
            .read()
            ?.folders.flatMap((f) => f.names) ?? [];
        const active = this.store.activeFor(this.dataPathOf(set));
        for (const name of active === null ? theirs : [...theirs, active]) elsewhere.set(name, set);
      }
      const notes: string[] = [];
      const { payload, held } = this.lay(dataPath, new Set(elsewhere.keys()), notes);
      const commands = loginCommands(this.names(dataPath));
      for (const [name, set] of elsewhere) {
        const c = commands.get(name);
        if (enabled && c && 'command' in c)
          notes.push(
            `Your Claude login "${name}" is in use by sandbox ${set}: ${c.command} is not available in this one.`,
          );
      }
      notes.push(...this.tell(own));
      const active = this.store.activeFor(dataPath);
      if (enabled && !held.main && active !== null && !elsewhere.has(active))
        try {
          const wrote = this.record(own).read()?.wrote ?? [];
          this.store.refreshMain(dataPath, (token) => wrote.includes(tokenHash(token)));
          this.back(dataPath); // what was just put there is one of the PC's copies
        } catch {
          notes.push('The saved Claude login "' + active + '" could not be put into the sandbox.');
        }
      // What the watcher compares with: it sends only what changes from here on.
      const record = this.record(own).read();
      if (record && payload) this.record(own).write({ ...record, sent: fingerprint(payload) });
      return { payload, notes };
    });
  }

  /** Every renewed login of this data set into the store. Blank, older, malformed or linked: left alone. */
  takeBack(dataPath: string): void {
    this.locked(() => this.back(dataPath));
  }

  /** takeBack for every data set that has a record. `keepMain`: that one's main file is the caller's to save. */
  takeBackAll(keepMain?: string): void {
    this.locked(() => this.backAll(keepMain));
  }

  /** Lays the folders and returns the payload when it differs from the one last sent; else null. */
  refresh(dataPath: string): ClaudeLogins | null {
    return this.locked(() => {
      // No record: this data set's sandbox was not started by a version that hands the logins over.
      const record = this.record(setNameOf(dataPath));
      if (!record.read()) return null;
      const { payload, held } = this.lay(dataPath, new Set(), []);
      this.unsaved = held.main || held.folders.size > 0;
      return payload && fingerprint(payload) !== record.read()?.sent ? payload : null;
    });
  }

  /**
   * What the store may believe about the main file's token, for a data set the logins are shared with; undefined when
   * they are not (the store then does what it always did).
   */
  proof(dataPath: string): TokenOwner | undefined {
    const record = this.record(setNameOf(dataPath)).read();
    if (!record?.enabled || !this.names(dataPath).length) return undefined;
    return (token) => this.ownerIn(dataPath, record, token);
  }

  /** What you have not been told yet about logins that have waited too long; each is said once. */
  overdue(dataPath: string): string[] {
    return this.locked(() => this.tell(setNameOf(dataPath)));
  }

  /** Records that `payload` was sent. */
  sent(dataPath: string, payload: ClaudeLogins): void {
    this.locked(() => {
      const record = this.record(setNameOf(dataPath));
      const now = record.read();
      if (now) record.write({ ...now, sent: fingerprint(payload) });
    });
  }

  /**
   * Before the store renames: every record that knows `name` learns `to` as well, so a rename cut off at any point
   * leaves the folder under a name the store has, and a renewal there is still taken back.
   */
  renaming(name: string, to: string): void {
    // A name that is another login's, or none at all, is what the rename refuses: its folder is not shared with it.
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(to) || this.store.meta(to)) return;
    this.renameIn(name, (names) => [...names, to]);
  }

  /** After the store renamed. */
  renamed(name: string, to: string): void {
    this.renameIn(name, (names) => [...names.filter((n) => n !== name && n !== to), to]);
  }

  private renameIn(name: string, change: (names: readonly string[]) => string[]): void {
    this.locked(() => {
      for (const set of this.recorded()) {
        const record = this.record(set).read();
        if (!record?.folders.some((f) => f.names.includes(name))) continue;
        const folders = record.folders.map((f) =>
          f.names.includes(name) ? { ...f, names: change(f.names).slice(0, 64) } : f,
        );
        this.record(set).write({ ...record, folders });
      }
    });
  }

  /**
   * The command goes, and its file in every data set, unless that holds a login not saved yet: it stays on disk, in a
   * folder without a name.
   */
  removed(name: string): void {
    this.locked(() => {
      for (const set of this.recorded()) {
        const record = this.record(set).read();
        if (!record?.folders.some((f) => f.names.includes(name))) continue;
        const folders: Shared['folders'] = [];
        for (const entry of record.folders) {
          const names = entry.names.filter((n) => n !== name);
          if (names.length || !entry.names.includes(name)) {
            folders.push({ folder: entry.folder, names });
            continue;
          }
          record.removed = [...record.removed, entry.folder].slice(-256);
          if (this.spent(this.dataPathOf(set), record, entry.folder)) this.drop(this.dataPathOf(set), entry.folder);
          else folders.push({ folder: entry.folder, names });
        }
        this.record(set).write({ ...record, folders });
      }
    });
  }

  /** Whether the running sandbox is the one the last launch made from this data set. */
  runs(dataPath: string): boolean {
    if (this.sandbox() !== 'running') return false;
    const launchId = new LastStartRecord(this.storageRoot).read()?.launchId;
    return launchId !== undefined && new RunDir(dataPath).readSandboxStatus()?.launchId === launchId;
  }

  /** Sizes and times only: whether anything a pass reads changed since the last complete one. */
  look(dataPath: string): { readonly changed: boolean; done(): void } {
    const stamp = (file: string): string => {
      try {
        const s = fs.lstatSync(file);
        return `${file} ${s.size} ${s.mtimeMs}`;
      } catch {
        return file + ' -';
      }
    };
    const state = hostDataFolder(dataPath, 'state');
    const record = this.record(setNameOf(dataPath));
    const files = [
      record.file,
      path.join(state, 'claude', LIVE_FILE),
      path.join(state, CLAUDE_LOGINS_FOLDER, MAIN_OWNER_FILE),
    ];
    for (const { folder } of record.read()?.folders ?? [])
      for (const name of [LIVE_FILE, OWNER_FILE]) files.push(path.join(state, CLAUDE_LOGINS_FOLDER, folder, name));
    const saved = accountsDir(this.storageRoot);
    try {
      for (const f of fs.readdirSync(saved)) if (f.endsWith('.json')) files.push(path.join(saved, f));
    } catch {
      // Nothing saved yet.
    }
    const now = files.map(stamp).join('|');
    const key = dataPath.toLowerCase();
    return {
      changed: ClaudeLoginShare.seen.get(key) !== now,
      done: () => void ClaudeLoginShare.seen.set(key, now),
    };
  }

  private get folder(): string {
    return path.join(accountsDir(this.storageRoot), CLAUDE_LOGINS_FOLDER);
  }

  private locked<T>(work: () => T): T {
    return withFileLock(
      path.join(this.folder, '.lock'),
      work,
      () => new UserError('Another command is saving your Claude logins right now.', 'Run the command again.'),
    );
  }

  private record(dataSet: string): JsonFile<Shared> {
    return new JsonFile(RecordSchema, path.join(this.folder, dataSet + '.json'));
  }

  private recorded(): string[] {
    try {
      return fs
        .readdirSync(this.folder)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -5));
    } catch {
      return []; // nothing was ever shared
    }
  }

  private dataPathOf(dataSet: string): string {
    return path.join(this.storageRoot, 'data', dataSet);
  }

  private names(dataPath: string): string[] {
    return this.store.list(dataPath).map((a) => a.name);
  }

  /** A file of one login's folder in a data set; throws when anything on the way is a link. */
  private file(dataPath: string, folder: string, name: string): string {
    const file = path.join(hostDataFolder(dataPath, 'state'), CLAUDE_LOGINS_FOLDER, folder, name);
    assertNoLinks(hostDataRoot(dataPath), file);
    return file;
  }

  private drop(dataPath: string, folder: string): void {
    for (const name of [LIVE_FILE, OWNER_FILE])
      try {
        safeRemove(this.file(dataPath, folder, name), hostDataRoot(dataPath));
      } catch {
        // A link the sandbox planted: nothing is deleted through it.
      }
  }

  private running(): boolean {
    return this.sandbox() !== 'stopped';
  }

  /** Whose the folder's live login is, when the sandbox said so for this very refresh token. */
  private ownerOf(
    dataPath: string,
    folder: string,
    refreshToken: string | null,
    name: string = OWNER_FILE,
  ): Record<string, unknown> | null {
    const given = ClaudeLoginOwnerSchema.safeParse(readLive(this.file(dataPath, folder, name), () => false));
    if (!given.success || refreshToken === null) return null;
    return given.data.refresh === tokenHash(refreshToken) ? given.data.oauthAccount : null;
  }

  /** The identity some folder's account.json ties to this very token. */
  private ownerIn(dataPath: string, record: Shared, token: string): unknown {
    // '' is the claude-logins folder itself.
    for (const { folder, file } of [
      { folder: '', file: MAIN_OWNER_FILE },
      ...record.folders.map((f) => ({ folder: f.folder, file: OWNER_FILE })),
    ])
      try {
        const owner = this.ownerOf(dataPath, folder, token, file);
        if (owner) return owner;
      } catch {
        // A note that cannot be read proves nothing.
      }
    return null;
  }

  /** Whether a folder's file holds nothing that is not saved: only then does the PC delete it. */
  private spent(dataPath: string, record: Shared, folder: string): boolean {
    try {
      const live = usableLogin(readLive(this.file(dataPath, folder, LIVE_FILE), () => this.running()));
      return !live || (live.refreshToken !== null && record.wrote.includes(tokenHash(live.refreshToken)));
    } catch {
      return false;
    }
  }

  private savedSince(dataPath: string, folder: string, saved: readonly Account[], expiresAt: number | null): boolean {
    const written = fs.statSync(this.file(dataPath, folder, LIVE_FILE)).mtimeMs;
    return (
      expiresAt !== null &&
      saved.length > 0 &&
      saved.every((a) => Date.parse(a.savedAt) > written && (usableLogin(a.credentials)?.expiresAt ?? 0) > expiresAt)
    );
  }

  /** Takes back one folder's login. True: nothing shows whose it is, so it is left where it is. */
  private takeFolder(dataPath: string, record: Shared, entry: Shared['folders'][number]): boolean {
    const credentials = readLive(this.file(dataPath, entry.folder, LIVE_FILE), () => this.running());
    const live = usableLogin(credentials);
    if (!live) return false;
    const token = live.refreshToken;
    if (token === null) return entry.names.length > 0;
    const saved = entry.names.flatMap((name): Account[] => {
      const account = this.store.read(name);
      return account?.kind === 'subscription' ? [account] : [];
    });
    const oauthAccount = this.ownerOf(dataPath, entry.folder, token);
    let owners = saved.filter((a) => usableLogin(a.credentials)?.refreshToken === token);
    if (!owners.length) {
      // An older copy the PC itself had there holds nothing to take.
      const older = saved.every((a) => (usableLogin(a.credentials)?.expiresAt ?? 0) >= (live.expiresAt ?? 0));
      if (older && record.wrote.includes(tokenHash(token))) return false;
      if (oauthAccount === null) {
        // A folder nobody uses just keeps its file. So does one whose login you have saved again since: the name
        // moves to a new folder, which is how a login that could never be named gets out of the way.
        if (entry.names.length && this.savedSince(dataPath, entry.folder, saved, live.expiresAt)) entry.names = [];
        return entry.names.length > 0;
      }
      const marks = claudeMarks(credentials, oauthAccount);
      owners = saved.filter((a) => compareClaude(marks, claudeMarks(a.credentials, a.oauthAccount)) === 'same');
    }
    if (owners.length) {
      for (const a of owners) this.store.renewed(a.name, credentials, oauthAccount);
      remember(record, token);
    } else {
      // Another account's: it gets a name of its own, and the folder with it.
      entry.names = [this.store.aside({ kind: 'subscription', credentials, oauthAccount })];
      remember(record, token);
      this.record(setNameOf(dataPath)).write(record);
    }
    return false;
  }

  /** `main`: the main file too, for a data set the logins are shared with once one is saved. */
  private back(dataPath: string, main = true): Held {
    const held: Held = { main: false, folders: new Set() };
    const file = this.record(setNameOf(dataPath));
    const record = file.read();
    if (!record || !fs.existsSync(dataPath)) return held;
    const before = JSON.stringify(record);
    // No folder was ever made: no tab has existed, so the main state file does say whose the main login is.
    const first = !record.folders.length && !record.removed.length;
    if (main && record.enabled && this.names(dataPath).length)
      try {
        const settled = this.store.settleMain(
          dataPath,
          () => this.running(),
          (token) => this.ownerIn(dataPath, record, token) ?? (first ? this.store.stateOwner(dataPath) : null),
          (token) => record.wrote.includes(tokenHash(token)),
        );
        if (settled) this.rememberMain(dataPath, record);
        else held.main = true;
      } catch {
        held.main = true; // whatever it is, it is not written over
      }
    for (const entry of record.folders)
      try {
        if (this.takeFolder(dataPath, record, entry)) held.folders.add(entry.folder);
      } catch {
        held.folders.add(entry.folder);
      }
    const waiting = [...(held.main ? [MAIN] : []), ...held.folders];
    record.held = [
      // A main file that was not looked at this time keeps what is known of it.
      ...record.held.filter((h) => !main && h.id === MAIN),
      ...waiting.map((id) => record.held.find((h) => h.id === id) ?? { id, since: this.now(), told: false }),
    ];
    if (JSON.stringify(record) !== before) file.write(record);
    return held;
  }

  private tell(dataSet: string): string[] {
    const record = this.record(dataSet).read();
    if (!record) return [];
    const notes: string[] = [];
    for (const h of record.held) {
      if (h.told || this.now() - h.since < HELD_NOTE_MS) continue;
      h.told = true;
      const names = record.folders.find((f) => f.folder === h.id)?.names;
      notes.push(
        (h.id === MAIN
          ? `The Claude login sandbox ${dataSet} is signed in with`
          : `The renewed Claude login "${names?.join('", "')}" of sandbox ${dataSet}`) +
          ' cannot be matched to a saved account, so it is not saved on this PC. Nothing is deleted. To save it, ' +
          `sign in to that account with /login in the sandbox's claude, then run: sandbox account save ` +
          (names?.[0] ?? '<name>'),
      );
    }
    if (notes.length) this.put(dataSet, record);
    return notes;
  }

  /** Writes a record only when it differs: the watcher passes every minute. */
  private put(dataSet: string, next: Shared): void {
    const file = this.record(dataSet);
    if (JSON.stringify(file.read()) !== JSON.stringify(RecordSchema.parse(next))) file.write(next);
  }

  /** The removed folders that hold no login: a folder with one in it is never called removed. */
  private gone(dataPath: string, record: Shared, listed: ReadonlySet<string>): string[] {
    return record.removed.filter((folder) => {
      if (listed.has(folder)) return false;
      try {
        return !usableLogin(readLive(this.file(dataPath, folder, LIVE_FILE), () => this.running()));
      } catch {
        return false;
      }
    });
  }

  /** A main file that holds a saved login's token holds one of the PC's copies. */
  private rememberMain(dataPath: string, record: Shared): void {
    const main = path.join(hostDataFolder(dataPath, 'state'), 'claude', LIVE_FILE);
    assertNoLinks(hostDataRoot(dataPath), main);
    const token = usableLogin(readLive(main, () => this.running()))?.refreshToken;
    if (!token) return;
    const saved = this.names(dataPath).some(
      (n) => usableLogin(this.store.read(n)?.credentials)?.refreshToken === token,
    );
    if (saved) remember(record, token);
  }

  private backAll(keepMain?: string): void {
    const kept = keepMain === undefined ? null : setNameOf(keepMain);
    for (const set of this.recorded()) this.back(this.dataPathOf(set), set !== kept);
  }

  /** Takes back, then lays the folders of this data set and says what the sandbox is to have. */
  private lay(
    dataPath: string,
    excluded: ReadonlySet<string>,
    notes: string[],
  ): { payload: ClaudeLogins | null; held: Held } {
    const held = this.back(dataPath);
    const set = setNameOf(dataPath);
    const record = this.record(set).read();
    if (!record) return { payload: null, held };
    if (!record.enabled) {
      // The sandbox is told to clear in any case; the PC deletes only what holds nothing unsaved.
      for (const entry of record.folders)
        if (this.spent(dataPath, record, entry.folder)) this.drop(dataPath, entry.folder);
      return { payload: { active: null, logins: [], removed: this.gone(dataPath, record, new Set()) }, held };
    }
    const names = this.names(dataPath);
    const previous = new Map(record.folders.flatMap((f) => f.names.map((n) => [n, f.folder] as const)));
    const logins = this.readAll(
      names.filter((n) => !excluded.has(n)),
      (name) => held.folders.has(previous.get(name) ?? ''),
    );
    const commands = loginCommands(names);
    const taken = new Set([...record.folders.map((f) => f.folder), ...record.removed]);
    const folders = assignFolders(logins, commands, previous, taken, this.newFolder);
    // A folder not laid this time keeps its entry while a login of it is saved, or its file holds one that is not.
    const laid = new Set([...folders.values()].flat());
    const others = record.folders
      .filter((f) => !folders.has(f.folder))
      .map((f) => ({ folder: f.folder, names: f.names.filter((n) => names.includes(n) && !laid.has(n)) }))
      .filter((f) => f.names.length || !this.spent(dataPath, record, f.folder));
    const entries = [...folders].map(([folder, members]) => ({ folder, names: members.slice(0, 64) }));
    // Written before the files: a launch cut off in between leaves a record that names every folder it wrote.
    const next: Shared = { ...record, folders: [...entries, ...others].slice(0, 256) };
    this.put(set, next);

    const activeName = this.store.activeFor(dataPath);
    let active: string | null = null;
    const list: ClaudeLogin[] = [];
    for (const [folder, members] of folders) {
      const first = logins.get(members[0]!)!;
      const subscription = first.kind === 'subscription';
      const isActive = subscription && activeName !== null && members.includes(activeName);
      // A login nobody can name yet is never the one the sandbox is told to use.
      if (isActive && !held.folders.has(folder)) active = folder;
      if (subscription && !held.folders.has(folder))
        try {
          const put = this.fill(dataPath, folder, first.account, isActive);
          if (put) remember(next, put);
        } catch {
          notes.push(`The Claude login "${members.join('", "')}" could not be put into the sandbox.`);
        }
      for (const name of members) {
        const command = commands.get(name);
        const { kind, account } = logins.get(name)!;
        if (!command || !('command' in command)) continue;
        const apiKey = kind === 'subscription' ? {} : { apiKey: account?.apiKey };
        const ids = kind === 'subscription' ? accountIds(account?.oauthAccount) : undefined;
        list.push({ name, command: command.command, folder, kind, ...apiKey, ...(ids ? { account: ids } : {}) });
      }
    }
    list.sort((a, b) => (a.name < b.name ? -1 : 1));
    if (list.length > MAX_CLAUDE_LOGINS)
      notes.push('Only the first ' + MAX_CLAUDE_LOGINS + ' saved Claude logins get a command.');
    this.put(set, next);
    const removed = this.gone(dataPath, next, new Set(list.map((l) => l.folder)));
    return { payload: { active, logins: list.slice(0, MAX_CLAUDE_LOGINS), removed }, held };
  }

  /** The saved logins that can be delivered. One that cannot be opened is listed only to keep a held folder. */
  private readAll(names: readonly string[], keeps: (name: string) => boolean): Map<string, Deliverable> {
    const logins = new Map<string, Deliverable>();
    for (const name of names)
      try {
        const account = this.store.read(name);
        if (account) logins.set(name, { kind: account.kind, account });
      } catch {
        // It may hold the one good copy in its folder: a subscription stays listed, so the sandbox keeps it.
        if (keeps(name) && this.store.meta(name)?.kind === 'subscription')
          logins.set(name, { kind: 'subscription', account: null });
      }
    return logins;
  }

  /**
   * Makes the login's folder; writes the saved copy when the folder holds no usable login or an older one, and says
   * whose it is. Returns the saved token when the folder holds it.
   */
  private fill(dataPath: string, folder: string, account: Account | null, active: boolean): string | null {
    const file = this.file(dataPath, folder, LIVE_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const saved = usableLogin(account?.credentials);
    if (!account || !saved) return null;
    const current = readLive(file, () => this.running());
    const live = usableLogin(current);
    // The active login's file is the main one: its folder gets no copy, only the note of whose the saved token is,
    // which is how the sandbox learns it after you saved the login again.
    if (!active && (!live || (live.expiresAt ?? 0) < (saved.expiresAt ?? 0)))
      writeSandboxJson(file, withLogin(current, account.credentials));
    else if (live && live.refreshToken !== saved.refreshToken) return null;
    const token = saved.refreshToken;
    if (token === null) return null;
    const owner = ClaudeLoginOwnerSchema.safeParse({ refresh: tokenHash(token), oauthAccount: account.oauthAccount });
    if (owner.success && this.ownerOf(dataPath, folder, token) === null)
      writeSandboxJson(this.file(dataPath, folder, OWNER_FILE), owner.data);
    return active ? null : token;
  }
}

interface Deliverable {
  readonly kind: ClaudeLogin['kind'];
  readonly account: Account | null;
}

/** Each name keeps its folder; two names of one login (an equal refresh token) share one; new ones get their own. */
function assignFolders(
  logins: ReadonlyMap<string, Deliverable>,
  commands: ReturnType<typeof loginCommands>,
  previous: ReadonlyMap<string, string>,
  taken: Set<string>,
  newFolder: (base: string, taken: ReadonlySet<string>) => string,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const name of [...logins.keys()].sort()) {
    const { kind, account } = logins.get(name)!;
    const token = kind === 'subscription' ? usableLogin(account?.credentials)?.refreshToken : null;
    const key = token ? 'token ' + token : 'name ' + name;
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  const folders = new Map<string, string[]>();
  for (const members of groups.values()) {
    let folder = members.map((n) => previous.get(n)).find((f) => f !== undefined && !folders.has(f));
    if (folder === undefined) {
      const first = members.map((n) => commands.get(n)).find((c) => c && 'command' in c);
      if (!first || !('command' in first)) continue;
      folder = newFolder(first.command.slice('claude-'.length), taken);
    }
    taken.add(folder);
    folders.set(folder, members);
  }
  return folders;
}

/** refresh() and, when the sandbox runs with this data set, the request. Never throws; returns a note or null. */
export function shareClaudeLogins(
  dataPath: string,
  share: ClaudeLoginShare = new ClaudeLoginShare(storageOf(dataPath)),
): string | null {
  try {
    const look = share.look(dataPath);
    if (!look.changed) return null;
    const payload = share.refresh(dataPath);
    if (payload) {
      // Nothing is sent to a sandbox that would not read it: no key may lie in a secrets file for good.
      if (!share.runs(dataPath)) return null;
      new SandboxChannel(dataPath).sendClaudeLogins(payload);
      share.sent(dataPath, payload);
    }
    if (!share.unsaved) look.done();
    return null;
  } catch {
    // Never the error's own text: it can quote what a login file holds.
    return 'Your saved Claude logins were not brought up to date in the sandbox. This is tried again.';
  }
}

/** The launch's part: the setting here and in every project of the boot, then prepare(). Never stops a launch. */
export function prepareClaudeLogins(
  config: Config,
  others: readonly { readonly config: Config }[],
  dataPath: string,
  isRunning: (dataSet: string) => boolean,
  share: ClaudeLoginShare = new ClaudeLoginShare(storageOf(dataPath)),
): ClaudeLoginsDelivery {
  const enabled =
    config.storage.persistAgentState &&
    [config, ...others.map((o) => o.config)].every((c) => c.claudeProfile.loginCommands);
  try {
    return share.prepare(dataPath, enabled, isRunning);
  } catch {
    return { payload: null, notes: ['Your saved Claude logins were not handed to this sandbox.'] };
  }
}
