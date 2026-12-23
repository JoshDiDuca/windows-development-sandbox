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
  MAX_LOGIN_BYTES,
  writeSandboxJson,
  type Account,
} from '../profile/index.js';
import { sandboxState, type SandboxState } from '../sandbox/index.js';
import { hostDataFolder, hostDataRoot, setNameOf, storageOf } from '../storage/index.js';
import { accountsDir } from './store.js';

const LIVE_FILE = '.credentials.json';
const OWNER_FILE = 'account.json';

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
        names: z.array(z.string().max(40)).max(64), // the saved logins that use it
      }),
    )
    .max(64),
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

/**
 * The login in a file the sandbox writes: null when there is none (missing, a link, oversized, or not JSON while
 * nothing can be writing it). Throws when it is there and cannot be read now, so it is not taken for "none".
 */
function readLive(file: string, running: () => boolean): unknown {
  let text: string;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_LOGIN_BYTES) return null;
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
  } catch {
    // Half written by a running Claude, or damaged: only the second may be written over.
    if (running()) throw new Error('A login file in the sandbox cannot be read yet.');
    return null;
  }
}

const tokenHash = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');

export class ClaudeLoginShare {
  /** Per data set, what the files looked like at the last complete pass (the watcher's cheap check). */
  private static readonly seen = new Map<string, string>();
  /** The last refresh() left a login it could not take back yet. */
  unsaved = false;

  constructor(
    private readonly storageRoot: string,
    private readonly store: AccountStore = new AccountStore(storageRoot),
    private readonly sandbox: () => SandboxState = sandboxState,
  ) {}

  /** Before a launch, with no sandbox of this data set running. */
  prepare(dataPath: string, enabled: boolean, isRunning: (dataSet: string) => boolean): ClaudeLoginsDelivery {
    return this.locked(() => {
      const own = setNameOf(dataPath);
      this.backAll();
      const before = this.record(own).read();
      this.record(own).write({ enabled, folders: before?.folders ?? [], sent: null });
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
      const active = this.store.activeFor(dataPath);
      if (!held.main && active !== null && !elsewhere.has(active))
        try {
          this.store.refreshMain(dataPath);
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

  /** Deletes the login's live file in every data set and drops it from the records. */
  removed(name: string): void {
    this.locked(() => {
      for (const set of this.recorded()) {
        const record = this.record(set).read();
        if (!record?.folders.some((f) => f.names.includes(name))) continue;
        const folders: Shared['folders'] = [];
        for (const entry of record.folders) {
          const names = entry.names.filter((n) => n !== name);
          // A folder another name uses (the same login saved twice) keeps its file.
          if (names.length) folders.push({ folder: entry.folder, names });
          else this.drop(this.dataPathOf(set), entry.folder);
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
    const files = [record.file, path.join(state, 'claude', LIVE_FILE)];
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
  private ownerOf(dataPath: string, folder: string, refreshToken: string | null): Record<string, unknown> | null {
    const given = ClaudeLoginOwnerSchema.safeParse(readLive(this.file(dataPath, folder, OWNER_FILE), () => false));
    if (!given.success || refreshToken === null) return null;
    return given.data.refresh === tokenHash(refreshToken) ? given.data.oauthAccount : null;
  }

  /** Takes back one folder's login. True when it has to wait: nobody says whose it is yet. */
  private takeFolder(dataPath: string, record: Shared, entry: Shared['folders'][number]): boolean {
    const credentials = readLive(this.file(dataPath, entry.folder, LIVE_FILE), () => this.running());
    const live = usableLogin(credentials);
    if (!live) return false;
    const saved = entry.names.flatMap((name): Account[] => {
      const account = this.store.read(name);
      return account?.kind === 'subscription' ? [account] : [];
    });
    // Nothing to take from the saved copy itself, or from one older than it: fill() may write over that.
    const news = saved.some((a) => {
      const kept = usableLogin(a.credentials);
      if (kept?.refreshToken === live.refreshToken && kept?.expiresAt === live.expiresAt) return false;
      return live.expiresAt === null || (kept?.expiresAt ?? 0) <= live.expiresAt;
    });
    if (!news) return false;
    const oauthAccount = this.ownerOf(dataPath, entry.folder, live.refreshToken);
    // A renewal and a /login as someone else look alike until the sandbox says whose it is, which it does while it
    // runs. Once it has stopped nothing more will be said, and a renewal is by far the likelier.
    if (oauthAccount === null && this.running()) return true;
    const marks = claudeMarks(credentials, oauthAccount);
    const matches = saved.map((a) => compareClaude(marks, claudeMarks(a.credentials, a.oauthAccount)));
    if (matches.every((m) => m === 'different')) {
      entry.names = [this.store.aside({ kind: 'subscription', credentials, oauthAccount })];
      this.record(setNameOf(dataPath)).write(record);
    } else
      saved.forEach((a, i) => {
        if (matches[i] !== 'different') this.store.renewed(a.name, credentials, oauthAccount);
      });
    return false;
  }

  private back(dataPath: string, main = true): Held {
    const held: Held = { main: false, folders: new Set() };
    if (!fs.existsSync(dataPath)) return held;
    if (main)
      try {
        this.store.settleMain(dataPath);
      } catch {
        held.main = true; // whatever it is, it is not written over
      }
    const record = this.record(setNameOf(dataPath)).read();
    if (record)
      for (const entry of record.folders)
        try {
          if (this.takeFolder(dataPath, record, entry)) held.folders.add(entry.folder);
        } catch {
          held.folders.add(entry.folder);
        }
    return held;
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
    for (const entry of record.folders)
      if (held.folders.has(entry.folder))
        notes.push(
          `The Claude login "${entry.names.join('", "')}" renewed in the sandbox is not saved on this PC yet. ` +
            'Its file there is left as it is and tried again.',
        );
    if (!record.enabled) {
      // The sandbox never sees these (persistAgentState off) or clears them: not while one could not be saved.
      for (const entry of record.folders) if (!held.folders.has(entry.folder)) this.drop(dataPath, entry.folder);
      return { payload: held.folders.size ? null : { active: null, logins: [] }, held };
    }
    const names = this.names(dataPath);
    const previous = new Map(record.folders.flatMap((f) => f.names.map((n) => [n, f.folder] as const)));
    const logins = this.readAll(
      names.filter((n) => !excluded.has(n)),
      (name) => held.folders.has(previous.get(name) ?? ''),
    );
    const commands = loginCommands(names);
    const folders = assignFolders(logins, commands, previous, new Set(record.folders.map((f) => f.folder)));
    // A folder not laid this time keeps its entry while a login of it is still saved.
    const laid = new Set([...folders.values()].flat());
    const others = record.folders
      .filter((f) => !folders.has(f.folder))
      .map((f) => ({ folder: f.folder, names: f.names.filter((n) => names.includes(n) && !laid.has(n)) }))
      .filter((f) => f.names.length);
    const entries = [...folders].map(([folder, members]) => ({ folder, names: members.slice(0, 64) }));
    // Written before the files: a launch cut off in between leaves a record that names every folder it wrote.
    this.record(set).write({ ...record, folders: [...entries, ...others].slice(0, 64) });

    const activeName = this.store.activeFor(dataPath);
    let active: string | null = null;
    const list: ClaudeLogin[] = [];
    for (const [folder, members] of folders) {
      const first = logins.get(members[0]!)!;
      const subscription = first.kind === 'subscription';
      const isActive = subscription && activeName !== null && members.includes(activeName);
      if (isActive) active = folder;
      if (subscription && !held.folders.has(folder))
        try {
          this.fill(dataPath, folder, isActive ? null : first.account);
        } catch {
          notes.push(`The Claude login "${members.join('", "')}" could not be put into the sandbox.`);
        }
      for (const name of members) {
        const command = commands.get(name);
        const { kind, account } = logins.get(name)!;
        if (!command || !('command' in command)) continue;
        const apiKey = kind === 'subscription' ? {} : { apiKey: account?.apiKey };
        list.push({ name, command: command.command, folder, kind, ...apiKey });
      }
    }
    list.sort((a, b) => (a.name < b.name ? -1 : 1));
    if (list.length > MAX_CLAUDE_LOGINS)
      notes.push('Only the first ' + MAX_CLAUDE_LOGINS + ' saved Claude logins get a command.');
    return { payload: { active, logins: list.slice(0, MAX_CLAUDE_LOGINS) }, held };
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

  /** Makes the login's folder; writes the saved copy when the folder holds no usable login or an older one. */
  private fill(dataPath: string, folder: string, account: Account | null): void {
    const file = this.file(dataPath, folder, LIVE_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const saved = usableLogin(account?.credentials);
    if (!account || !saved) return;
    const current = readLive(file, () => this.running());
    const live = usableLogin(current);
    if (live && (live.expiresAt ?? 0) >= (saved.expiresAt ?? 0)) return;
    writeSandboxJson(file, withLogin(current, account.credentials));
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
      const base = first.command.slice('claude-'.length);
      folder = base;
      for (let n = 2; taken.has(folder); n++) folder = base + '-' + n;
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
