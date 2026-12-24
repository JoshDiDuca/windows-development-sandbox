// Every saved Claude login as claude-<name> in the sandbox, the PC's side (docs/design/claude-saved-logins-2026-12.md):
// what a launch or a change hands over, and the renewed logins taken back into the store. A login is a pair of files in
// one folder that is kept: the token, and Claude's state file, which says whose it is. The main login's folder is
// <data>\state\claude, every other one's is its own below state\claude-logins. A refresh token works once, so exactly
// one pair per login is renewed. The saved copy is a backup: it is never replaced by a blank or older token, and a
// token that could not be taken back is neither written over nor deleted. The sandbox writes those files: size-capped,
// never through a link. Nothing here puts a token or a key in the record, a note or an error.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import {
  CLAUDE_LOGIN_FILE,
  CLAUDE_LOGINS_FOLDER,
  CLAUDE_MAIN_TAB_FILE,
  CLAUDE_PAIR_SETTLE_MS,
  CLAUDE_STATE_FILE,
  claudeOwner,
  compareOwner,
  fingerprint,
  loginCommands,
  MAX_CLAUDE_LOGINS,
  MAX_CLAUDE_STATE_BYTES,
  usableLogin,
  withLogin,
  type ClaudeLogin,
  type ClaudeLogins,
} from '../../shared/accounts/index.js';
import { RunDir } from '../../shared/channel/index.js';
import { JsonFile, processAlive, safeRemove, withFileLock } from '../../shared/io/index.js';
import type { Config } from '../../core/types.js';
import { assertNoLinks, fail, UserError } from '../../core/util/index.js';
import { SandboxChannel } from '../channel/index.js';
import { LastStartRecord } from '../life/index.js';
import {
  AccountStore,
  pairAt,
  readLive,
  rightOwner,
  sandboxLogin,
  savedOwner,
  writeSandboxJson,
  type Account,
  type Pair,
} from '../profile/index.js';
import { sandboxState, type SandboxState } from '../sandbox/index.js';
import { hostDataFolder, hostDataRoot, setNameOf, storageOf } from '../storage/index.js';
import { accountsDir } from './store.js';

const Folder = z
  .string()
  .max(48)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);
const Hash = z.string().max(64);
/** <storage>\accounts\claude-logins\<data set>.json */
const RecordSchema = z.object({
  /** What the launch decided (the setting, every project's vote, persistAgentState). */
  enabled: z.boolean(),
  folders: z
    .array(
      z.object({
        folder: Folder,
        names: z.array(z.string().max(40)).max(64), // the saved logins that use it; none: kept for its file
        /** Hash of the token last seen in, or written to, the folder while it was not the main login's. */
        laid: Hash.nullable().default(null),
      }),
    )
    .max(256),
  /** SHA-256 of the refresh tokens the PC has put or seen saved in this data set: copies of its own. */
  wrote: z.array(Hash).max(256).default([]),
  /** Folders whose login you removed. */
  removed: z.array(Folder).max(256).default([]),
  /** Logins that could not be taken back ('main' or a folder), since when, and whether you were told. */
  held: z
    .array(z.object({ id: z.string().max(48), since: z.number(), told: z.boolean() }))
    .max(257)
    .default([]),
  /** fingerprint() of the list the sandbox last took over (a launch hands it over itself). */
  sent: z.string().max(128).nullable(),
  /** The launch the list was made for. */
  launchId: z.string().max(128).nullable().default(null),
  /** The list that was sent and not answered yet: its request, and its fingerprint. */
  asked: z
    .object({ id: z.string().max(128), print: z.string().max(128) })
    .nullable()
    .default(null),
  /** A switch of the main login under way: nothing else is sent while it lasts. `id`: which switch it is. */
  switching: z
    .object({ pid: z.number().int(), at: z.number(), id: z.string().max(32) })
    .nullable()
    .default(null),
});
type Shared = z.output<typeof RecordSchema>;
type Entry = Shared['folders'][number];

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

/** How long a login waits to be named before you are told. */
const HELD_NOTE_MS = 10 * 60 * 1000;
/** How long the sandbox has to answer a list it was asked to let go of the main folder with. */
const ANSWER_MS = 45 * 1000;
/** A switch that has lasted longer is over, whatever became of its process. */
const SWITCH_MS = 2 * 60 * 1000;
const POLL_MS = 100;
/** Claude's lock on a renewal, beside the token; one nobody touched for this long is left over (Claude's own rule). */
const RENEWAL_LOCK = '.oauth_refresh.lock';
const RENEWAL_STALE_MS = 60 * 1000;

/** How long a switch waits for the sandbox, for Claude's lock, and keeps watching what it wrote. */
export interface SwitchWaits {
  readonly answerMs: number;
  readonly lockMs: number;
  readonly holdMs: number;
}
const WAITS: SwitchWaits = { answerMs: ANSWER_MS, lockMs: 15 * 1000, holdMs: CLAUDE_PAIR_SETTLE_MS };
const MAIN = 'main';
const NOT_LET_GO = 'The sandbox did not let go of the login in use, so nothing was switched.';
const NOT_LET_GO_FIX = 'Run it again in a moment, or close the claude-<name> tabs and restart the sandbox.';

const tokenHash = (token: string): string => crypto.createHash('sha256').update(token).digest('hex');
const tokenOf = (account: Account): string | null => usableLogin(account.credentials)?.refreshToken ?? null;
const expiryOf = (account: Account): number => usableLogin(account.credentials)?.expiresAt ?? 0;

/** A folder name of its own for good: never one another account's sessions or views have known. */
export function uniqueFolder(base: string): string {
  return base.slice(0, 39).replace(/-$/, '') + '-' + crypto.randomBytes(4).toString('hex');
}

/** Records `token` as one of the PC's own copies (the newest 256). */
function remember(record: Shared, token: string): void {
  const hash = tokenHash(token);
  if (!record.wrote.includes(hash)) record.wrote = [...record.wrote, hash].slice(-256);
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
    private readonly waits: SwitchWaits = WAITS,
  ) {}

  /** Before a launch, with no sandbox of this data set running. */
  prepare(
    dataPath: string,
    enabled: boolean,
    isRunning: (dataSet: string) => boolean,
    launchId: string | null = null,
  ): ClaudeLoginsDelivery {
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
        launchId,
        asked: null,
        switching: null,
      });
      // No tab is left that uses the state file of a login you removed.
      for (const folder of before?.removed ?? []) this.dropState(dataPath, folder);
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

  /** Lays the folders and returns the payload when it differs from the one the sandbox has; else null. */
  refresh(dataPath: string): ClaudeLogins | null {
    return this.locked(() => this.refreshNow(dataPath));
  }

  private refreshNow(dataPath: string): ClaudeLogins | null {
    // No record: this data set's sandbox was not started by a version that hands the logins over.
    const record = this.record(setNameOf(dataPath));
    if (!record.read()) return null;
    const { payload, held } = this.lay(dataPath, new Set(), []);
    this.unsaved = held.main || held.folders.size > 0;
    return payload && fingerprint(payload) !== record.read()?.sent ? payload : null;
  }

  /**
   * The watcher's pass: takes the answer to the list that is out, takes back, and sends what changed. All under the
   * record lock, so that no switch starts between the look and the send. Returns a note or null.
   */
  pass(dataPath: string): string | null {
    return this.locked(() => {
      // A switch sends its own lists, and this pass would give the main folder back in the middle of it.
      if (this.busy(dataPath)) return null;
      const answer = this.heardNow(dataPath);
      const refused =
        answer === 'refused' ? 'The sandbox did not take over your saved Claude logins. This is tried again.' : null;
      const look = this.look(dataPath);
      if (!look.changed) return refused;
      const payload = this.refreshNow(dataPath);
      if (payload) {
        // Never two lists out at once: the sandbox reads its requests in no fixed order.
        if (answer === 'waiting') return null;
        // Nothing is sent to a sandbox that would not read it: no key may lie in a secrets file for good.
        if (!this.talks(dataPath)) return refused;
        const id = new SandboxChannel(dataPath).sendClaudeLogins(payload);
        this.change(dataPath, { asked: { id, print: fingerprint(payload) } });
      }
      if (!this.unsaved && !this.settling(dataPath)) look.done();
      return refused;
    });
  }

  /** What you have not been told yet about logins that have waited too long; each is said once. */
  overdue(dataPath: string): string[] {
    return this.locked(() => this.tell(setNameOf(dataPath)));
  }

  /**
   * Looks for the answer to the list that is out. 'waiting': none yet, and the sandbox has not read it. 'refused': it
   * did not take it over, so it is sent again. A request that is gone without an answer is sent again too.
   */
  private heard(dataPath: string): 'clear' | 'waiting' | 'refused' {
    return this.locked(() => this.heardNow(dataPath));
  }

  private heardNow(dataPath: string): 'clear' | 'waiting' | 'refused' {
    const asked = this.record(setNameOf(dataPath)).read()?.asked;
    if (!asked) return 'clear';
    const answer = new SandboxChannel(dataPath).takeResponse(asked.id);
    if (!answer && fs.existsSync(new RunDir(dataPath).requestFile(asked.id))) return 'waiting';
    this.change(dataPath, { asked: null, sent: answer?.ok ? asked.print : null });
    // To be sent again: the record can get the size and time it had at the last complete pass, so nothing looks new.
    if (!answer?.ok) ClaudeLoginShare.seen.delete(dataPath.toLowerCase());
    return answer && !answer.ok ? 'refused' : 'clear';
  }

  /** Whether a switch of this data set's main login is under way in a process that still lives. */
  busy(dataPath: string): boolean {
    const switching = this.record(setNameOf(dataPath)).read()?.switching;
    return !!switching && this.now() - switching.at < SWITCH_MS && processAlive(switching.pid);
  }

  /** Whether the running sandbox is the one the list of this data set was made for. */
  talks(dataPath: string): boolean {
    if (this.sandbox() === 'stopped') return false;
    const launchId = new LastStartRecord(this.storageRoot).read()?.launchId;
    return (
      launchId !== undefined &&
      new RunDir(dataPath).readSandboxStatus()?.launchId === launchId &&
      this.record(setNameOf(dataPath)).read()?.launchId === launchId
    );
  }

  /**
   * Makes `name` the main login through `change`, with no claude-<name> tab on the main folder and no renewal under way
   * in it while it does. `takeBack` saves what was renewed. Fails, with nothing switched, when the sandbox does not let
   * go or a login is being renewed.
   */
  async switching<T>(dataPath: string, name: string, takeBack: () => void, change: () => T): Promise<T> {
    const claim = this.claim(dataPath);
    try {
      // Never two lists out at once: the one that is comes first.
      const until = Date.now() + this.waits.answerMs;
      while (this.talks(dataPath) && this.heard(dataPath) === 'waiting') {
        if (Date.now() >= until) fail(NOT_LET_GO, NOT_LET_GO_FIX);
        await sleep(POLL_MS);
      }
      takeBack();
      const unlock = await this.letGo(dataPath, name);
      try {
        // Again, now that nothing can renew it: what was too new before, or renewed while the tab let go.
        takeBack();
        const wait = this.unsettled(dataPath, name);
        if (wait > 0) {
          // A timer may end a moment early: the files are asked, not the clock.
          const late = Date.now() + wait + 5 * POLL_MS;
          while (this.unsettled(dataPath, name) > 0 && Date.now() < late) await sleep(POLL_MS);
          takeBack();
          if (this.unsettled(dataPath, name) > 0)
            fail('The login "' + name + '" is being renewed right now.', 'Run it again in a moment.');
        }
        const result = change();
        await this.watch(dataPath, name);
        return result;
      } finally {
        unlock();
      }
    } finally {
      this.locked(() => {
        if (this.record(setNameOf(dataPath)).read()?.switching?.id === claim)
          this.change(dataPath, { switching: null });
      });
    }
  }

  /** Marks this data set as switching, in one step; refused while another switch is. Returns the mark's id. */
  private claim(dataPath: string): string {
    const id = crypto.randomBytes(8).toString('hex');
    this.locked(() => {
      if (this.busy(dataPath))
        fail('Another command is switching the Claude login right now.', 'Run the command again in a moment.');
      this.change(dataPath, { switching: { pid: process.pid, at: this.now(), id } });
    });
    return id;
  }

  /**
   * Has the tabs leave the main folder when one may be on it, then takes Claude's renewal lock there. A tab that
   * started meanwhile is asked again: the lock is let go first, since the sandbox waits for it. Returns the unlock.
   */
  private async letGo(dataPath: string, name: string): Promise<() => void> {
    const needed = (): boolean =>
      name !== this.store.activeFor(dataPath) && this.store.meta(name) !== null && this.talks(dataPath);
    for (let round = 0; round < 3; round++) {
      // Read once: a mark that lands between two reads must not count as one that was asked about.
      const before = this.mainTab(dataPath);
      if (before && needed()) await this.release(dataPath);
      const unlock = await this.renewalLock(dataPath, name);
      if (before || !needed() || !this.mainTab(dataPath)) return unlock;
      unlock();
    }
    return fail(NOT_LET_GO, NOT_LET_GO_FIX);
  }

  /**
   * Holds Claude's lock on a renewal of the main login, the way Claude does: the folder is the lock, its time shows
   * that it is held. With no sandbox running nothing renews, and none is taken. Returns the unlock.
   */
  private async renewalLock(dataPath: string, name: string): Promise<() => void> {
    if (!this.running()) return () => undefined;
    const dir = sandboxLogin(dataPath).claudeDir;
    fs.mkdirSync(dir, { recursive: true });
    const lock = path.join(dir, RENEWAL_LOCK);
    const until = Date.now() + this.waits.lockMs;
    for (;;) {
      try {
        fs.mkdirSync(lock);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      const held = fs.lstatSync(lock, { throwIfNoEntry: false });
      if (held && Date.now() - held.mtimeMs > RENEWAL_STALE_MS)
        try {
          fs.rmdirSync(lock);
          continue;
        } catch {
          // Not empty, or gone by itself: the deadline decides.
        }
      if (Date.now() >= until)
        fail('The login in use is being renewed, so "' + name + '" was not switched to.', 'Run it again in a moment.');
      await sleep(POLL_MS);
    }
    try {
      // Left by a Claude that ended: beside our lock it would make ours look like its own.
      fs.rmSync(lock + '.owner', { force: true });
    } catch {
      // A folder planted there: Claude cannot read it as an owner either.
    }
    const beat = setInterval(() => {
      try {
        const now = new Date();
        if (fs.lstatSync(lock).isDirectory()) fs.utimesSync(lock, now, now);
      } catch {
        // Gone: nothing to keep.
      }
    }, 1000);
    return () => {
      clearInterval(beat);
      try {
        fs.rmdirSync(lock);
      } catch {
        // Gone, or something was put into it: it goes stale.
      }
    };
  }

  /**
   * After the main login was written: the Claude of before may still answer late and write its own account over it.
   * Waits until the state file has named `name`'s account for a while, and puts it right until then.
   */
  private async watch(dataPath: string, name: string): Promise<void> {
    const account = this.store.read(name);
    if (!this.running() || account?.kind !== 'subscription') return;
    const dir = sandboxLogin(dataPath).claudeDir;
    const end = Date.now() + 6 * this.waits.holdMs;
    for (let quiet = Date.now(); Date.now() - quiet < this.waits.holdMs && Date.now() < end;) {
      await sleep(Math.min(500, this.waits.holdMs / 5));
      try {
        const token = pairAt(dir, () => this.running()).login?.refreshToken;
        if (token !== tokenOf(account)) return; // signed in again meanwhile: that is another login
        if (rightOwner(dir, account.oauthAccount, () => this.running())) quiet = Date.now();
      } catch {
        quiet = Date.now(); // half written: looked at again
      }
    }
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
   * The command goes, and its token in every data set, unless that is a login not saved yet: it stays on disk, in a
   * folder without a name.
   */
  removed(name: string): void {
    this.locked(() => {
      for (const set of this.recorded()) {
        const record = this.record(set).read();
        if (!record?.folders.some((f) => f.names.includes(name))) continue;
        const folders: Entry[] = [];
        for (const entry of record.folders) {
          const names = entry.names.filter((n) => n !== name);
          if (names.length || !entry.names.includes(name)) {
            folders.push({ ...entry, names });
            continue;
          }
          record.removed = [...record.removed, entry.folder].slice(-256);
          const spent = this.spent(this.dataPathOf(set), record, entry.folder);
          if (spent) this.drop(this.dataPathOf(set), entry.folder);
          // A tab of a running sandbox may still use it, and sign in there again.
          if (!spent || this.running()) folders.push({ ...entry, names });
        }
        this.record(set).write({ ...record, folders });
      }
    });
  }

  /** Sizes and times only: whether a login file or a saved account changed since the last complete pass. */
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
    const files = [record.file, path.join(state, 'claude', CLAUDE_LOGIN_FILE)];
    for (const { folder } of record.read()?.folders ?? [])
      files.push(path.join(state, CLAUDE_LOGINS_FOLDER, folder, CLAUDE_LOGIN_FILE));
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

  /** Some fields of this data set's record; nothing without one. */
  private change(dataPath: string, fields: Partial<Shared>): void {
    const file = this.record(setNameOf(dataPath));
    const now = file.read();
    if (now) file.write({ ...now, ...fields });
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

  private pair(dataPath: string, folder: string): Pair {
    return pairAt(path.dirname(this.file(dataPath, folder, CLAUDE_LOGIN_FILE)), () => this.running());
  }

  private delete(dataPath: string, folder: string, name: string): void {
    try {
      safeRemove(this.file(dataPath, folder, name), hostDataRoot(dataPath));
    } catch {
      // A link the sandbox planted: nothing is deleted through it.
    }
  }

  /** The folder's token. Its state file stays: an open tab is using it (dropState, at the next launch). */
  private drop(dataPath: string, folder: string): void {
    this.delete(dataPath, folder, CLAUDE_LOGIN_FILE);
  }

  private dropState(dataPath: string, folder: string): void {
    try {
      if (fs.existsSync(this.file(dataPath, folder, CLAUDE_LOGIN_FILE))) return; // a login not saved: all of it stays
    } catch {
      return;
    }
    this.delete(dataPath, folder, CLAUDE_STATE_FILE);
  }

  private running(): boolean {
    return this.sandbox() !== 'stopped';
  }

  /** Whether a folder's file holds nothing that is not saved: only then does the PC delete it. */
  private spent(dataPath: string, record: Shared, folder: string): boolean {
    try {
      const live = this.pair(dataPath, folder).login;
      return !live || (live.refreshToken !== null && record.wrote.includes(tokenHash(live.refreshToken)));
    } catch {
      return false;
    }
  }

  private savedSince(dataPath: string, folder: string, saved: readonly Account[], expiresAt: number | null): boolean {
    const written = fs.statSync(this.file(dataPath, folder, CLAUDE_LOGIN_FILE)).mtimeMs;
    return (
      expiresAt !== null &&
      saved.length > 0 &&
      saved.every((a) => Date.parse(a.savedAt) > written && expiryOf(a) > expiresAt)
    );
  }

  /**
   * The folder's token is `owner`'s now, not the one of its names: the folder goes with it, unless that login is in use
   * or has a folder already. Its old names get a new folder with their own saved token.
   */
  private give(dataPath: string, record: Shared, entry: Entry, owner: string): void {
    const elsewhere = record.folders.some((f) => f !== entry && f.names.includes(owner));
    entry.names = owner === this.store.activeFor(dataPath) || elsewhere ? [] : [owner];
    entry.laid = null;
    this.record(setNameOf(dataPath)).write(record);
  }

  /** Takes back one folder's login. True: it cannot be told yet whose it is, so it is left where it is. */
  private takeFolder(dataPath: string, record: Shared, entry: Entry): boolean {
    const pair = this.pair(dataPath, entry.folder);
    const live = pair.login;
    if (!live) return false;
    const token = live.refreshToken;
    if (token === null) return entry.names.length > 0;
    const all = this.store.subscriptions();
    const mine = all.filter((a) => entry.names.includes(a.name));
    const known = all.filter((a) => tokenOf(a) === token);
    if (known.length) {
      // The token decides. Only an identity that was not saved yet is learnt.
      for (const a of known) if (!savedOwner(a)) this.store.learn(a.name, pair);
      remember(record, token);
      const right = known.find((a) => entry.names.includes(a.name)) ?? known[0]!;
      if (mine.length && !entry.names.includes(right.name)) this.give(dataPath, record, entry, right.name);
      // As for the main folder: a state file that names somebody else, or nobody, is put right.
      if (pair.unsettledMs() === 0) {
        const dir = path.dirname(this.file(dataPath, entry.folder, CLAUDE_STATE_FILE));
        rightOwner(dir, right.oauthAccount, () => this.running());
      }
      return false;
    }
    // An older copy the PC itself had there holds nothing to take.
    if (record.wrote.includes(tokenHash(token)) && mine.every((a) => expiryOf(a) >= (live.expiresAt ?? 0)))
      return false;
    const oauthAccount = pair.oauthAccount();
    if (pair.unsettledMs() > 0) return true;
    const named = claudeOwner({ oauthAccount });
    if (!named) {
      // A folder nobody uses just keeps its file. So does one whose login you have saved again since: the name moves
      // to a new folder, which is how a login that could never be named gets out of the way.
      if (entry.names.length && this.savedSince(dataPath, entry.folder, mine, live.expiresAt)) entry.names = [];
      return entry.names.length > 0;
    }
    const same = all.filter((a) => compareOwner(named, savedOwner(a)) === 'same');
    const stay = same.filter((a) => entry.names.includes(a.name));
    if (stay.length) for (const a of stay) this.store.renewGroup(a.name, pair.credentials, oauthAccount);
    else if (same.length) {
      this.store.renewGroup(same[0]!.name, pair.credentials, oauthAccount);
      this.give(dataPath, record, entry, same[0]!.name);
    } else
      this.give(
        dataPath,
        record,
        entry,
        this.store.aside({ kind: 'subscription', credentials: pair.credentials, oauthAccount }),
      );
    remember(record, token);
    return false;
  }

  /** `main`: the main file too, for a data set the logins are shared with once one is saved. */
  private back(dataPath: string, main = true): Held {
    const held: Held = { main: false, folders: new Set() };
    const file = this.record(setNameOf(dataPath));
    const record = file.read();
    if (!record || !fs.existsSync(dataPath)) return held;
    const before = JSON.stringify(record);
    if (main && record.enabled && this.names(dataPath).length)
      try {
        const settled = this.store.settleMain(
          dataPath,
          () => this.running(),
          (token) => record.wrote.includes(tokenHash(token)),
          (account) => this.holds(dataPath, record, account),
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
        return !this.pair(dataPath, folder).login;
      } catch {
        return false;
      }
    });
  }

  /** A main file that holds a saved login's token holds one of the PC's copies. */
  private rememberMain(dataPath: string, record: Shared): void {
    const token = pairAt(sandboxLogin(dataPath).claudeDir, () => this.running()).login?.refreshToken;
    if (token && this.store.subscriptions().some((a) => tokenOf(a) === token)) remember(record, token);
  }

  private backAll(keepMain?: string): void {
    const kept = keepMain === undefined ? null : setNameOf(keepMain);
    for (const set of this.recorded()) this.back(this.dataPathOf(set), set !== kept);
  }

  private mainTab(dataPath: string): boolean {
    const file = this.file(dataPath, '', CLAUDE_MAIN_TAB_FILE);
    return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  }

  /** Whether `account`'s own folder still holds its saved token. */
  private holds(dataPath: string, record: Shared, account: Account): boolean {
    const token = tokenOf(account);
    return record.folders.some((f) => {
      if (!token || !f.names.includes(account.name)) return false;
      try {
        return this.pair(dataPath, f.folder).login?.refreshToken === token;
      } catch {
        return false; // unreadable: it shows nothing
      }
    });
  }

  /** Has the sandbox take every claude-<name> tab off the main folder, and waits until it says it has. */
  private async release(dataPath: string): Promise<void> {
    const channel = new SandboxChannel(dataPath);
    const sent = this.locked(() => {
      const { payload } = this.lay(dataPath, new Set(), []);
      if (!payload) return null;
      const release: ClaudeLogins = { ...payload, active: null };
      const id = channel.sendClaudeLogins(release);
      const print = fingerprint(release);
      this.change(dataPath, { asked: { id, print } });
      return { id, print };
    });
    if (!sent) return;
    let ok = false;
    try {
      ok = (await channel.waitForResponse(sent.id, this.waits.answerMs)).ok;
    } catch {
      // No answer: the list stays out, so that no other one is sent before it was read.
      fail(NOT_LET_GO, NOT_LET_GO_FIX);
    }
    this.locked(() => this.change(dataPath, { asked: null, sent: ok ? sent.print : null }));
    if (!ok) fail(NOT_LET_GO, NOT_LET_GO_FIX);
  }

  /** Whether a pair is too new to be judged: a state file that is wrong there is put right by a later pass. */
  private settling(dataPath: string): boolean {
    const young = (pair: () => Pair): boolean => {
      try {
        return pair().unsettledMs() > 0;
      } catch {
        return true; // being written
      }
    };
    const folders = this.record(setNameOf(dataPath)).read()?.folders ?? [];
    return (
      young(() => pairAt(sandboxLogin(dataPath).claudeDir, () => this.running())) ||
      folders.some((f) => young(() => this.pair(dataPath, f.folder)))
    );
  }

  /** How long until the main pair and `name`'s can be read for certain: 0 when every new token in them is settled. */
  private unsettled(dataPath: string, name: string): number {
    const known = new Set(this.store.subscriptions().map(tokenOf));
    const left = (pair: () => Pair): number => {
      try {
        const found = pair();
        const token = found.login?.refreshToken;
        return token && !known.has(token) ? found.unsettledMs() : 0;
      } catch {
        return CLAUDE_PAIR_SETTLE_MS;
      }
    };
    const entry = this.record(setNameOf(dataPath))
      .read()
      ?.folders.find((f) => f.names.includes(name));
    return Math.max(
      left(() => pairAt(sandboxLogin(dataPath).claudeDir, () => this.running())),
      entry ? left(() => this.pair(dataPath, entry.folder)) : 0,
    );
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
        if (this.spent(dataPath, record, entry.folder)) {
          this.drop(dataPath, entry.folder);
          entry.laid = null;
        }
      this.put(set, record);
      return { payload: { active: null, logins: [], removed: this.gone(dataPath, record, new Set()) }, held };
    }
    const names = this.names(dataPath);
    const previous = new Map(record.folders.flatMap((f) => f.names.map((n) => [n, f.folder] as const)));
    const logins = this.readAll(
      names.filter((n) => !excluded.has(n)),
      (name) => held.folders.has(previous.get(name) ?? ''),
    );
    const commands = loginCommands(names);
    const activeName = this.store.activeFor(dataPath);
    const taken = new Set([...record.folders.map((f) => f.folder), ...record.removed]);
    const folders = assignFolders(logins, commands, previous, taken, this.newFolder, activeName);
    // A folder not laid this time keeps its entry while a login of it is saved, or its file holds one that is not.
    const laid = new Set([...folders.values()].flat());
    const others = record.folders
      .filter((f) => !folders.has(f.folder))
      .map((f) => ({ ...f, names: f.names.filter((n) => names.includes(n) && !laid.has(n)) }))
      // A tab of a running sandbox may still use a folder that lost its names, and sign in or renew there.
      .filter((f) => f.names.length || this.running() || !this.spent(dataPath, record, f.folder));
    const entries = [...folders].map(([folder, members]) => ({
      folder,
      names: members.slice(0, 64),
      laid: record.folders.find((f) => f.folder === folder)?.laid ?? null,
    }));
    // Written before the files: a launch cut off in between leaves a record that names every folder it wrote.
    const next: Shared = { ...record, folders: [...entries, ...others].slice(0, 256) };
    this.put(set, next);

    let active: string | null = null;
    const list: ClaudeLogin[] = [];
    for (const entry of next.folders) {
      const members = folders.get(entry.folder);
      if (!members) continue;
      const first = logins.get(members[0]!)!;
      const subscription = first.kind === 'subscription';
      const isActive = subscription && activeName !== null && members.includes(activeName);
      // A login nobody can name yet is never the one the sandbox is told to use.
      if (isActive && !held.folders.has(entry.folder)) active = entry.folder;
      // The main login's token is in the main folder only.
      if (isActive) entry.laid = null;
      else if (subscription && !held.folders.has(entry.folder))
        try {
          const put = this.fill(dataPath, entry, first.account);
          if (put) remember(next, put);
        } catch {
          notes.push(`The Claude login "${members.join('", "')}" could not be put into the sandbox.`);
        }
      for (const name of members) {
        const command = commands.get(name);
        const { kind, account } = logins.get(name)!;
        if (!command || !('command' in command)) continue;
        const apiKey = kind === 'subscription' ? {} : { apiKey: account?.apiKey };
        const owner = kind === 'subscription' && account ? savedOwner(account) : null;
        list.push({
          name,
          command: command.command,
          folder: entry.folder,
          kind,
          ...apiKey,
          ...(owner ? { account: owner } : {}),
        });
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
   * Makes the pair of a login that is not the main one: the saved token when the folder holds no usable login or an
   * older one, and the state file that names its owner. Returns the saved token when the folder holds it.
   */
  private fill(dataPath: string, entry: Entry, account: Account | null): string | null {
    const file = this.file(dataPath, entry.folder, CLAUDE_LOGIN_FILE);
    const stateFile = this.file(dataPath, entry.folder, CLAUDE_STATE_FILE);
    const saved = usableLogin(account?.credentials);
    if (!account || !saved) return null;
    // A folder with neither file was never used, or its data was reset: nothing in it has ended.
    const used = fs.existsSync(file) || fs.existsSync(stateFile);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const current = readLive(file, () => this.running());
    const live = usableLogin(current);
    const token = saved.refreshToken;
    const owner = savedOwner(account) ? account.oauthAccount : null;
    if (live && live.refreshToken === token) {
      entry.laid = token ? tokenHash(token) : null;
      if (owner) this.name(stateFile, owner, false);
      return token;
    }
    if (live && (live.expiresAt ?? 0) >= (saved.expiresAt ?? 0)) {
      entry.laid = live.refreshToken ? tokenHash(live.refreshToken) : null;
      return null;
    }
    // Claude ended this very token (/logout, a refused renewal): it is not put back.
    if (!live && used && token && entry.laid === tokenHash(token)) return null;
    // Whose first: a cut in between leaves the right name over the old token, and a folder holds one account.
    this.name(stateFile, owner, true);
    writeSandboxJson(file, withLogin(current, account.credentials));
    entry.laid = token ? tokenHash(token) : null;
    return token;
  }

  /**
   * Puts `owner` (null: nobody) into a folder's state file, keeping the rest of it. `replace` false: only when the file
   * names nobody.
   */
  private name(stateFile: string, owner: unknown, replace: boolean): void {
    const current = readLive(stateFile, () => this.running(), MAX_CLAUDE_STATE_BYTES);
    if (!replace && claudeOwner(current)) return;
    const { oauthAccount: _before, ...rest } = (current ?? {}) as Record<string, unknown>;
    writeSandboxJson(stateFile, owner ? { ...rest, oauthAccount: owner } : rest);
  }
}

interface Deliverable {
  readonly kind: ClaudeLogin['kind'];
  readonly account: Account | null;
}

/**
 * Each name keeps its folder; two names of one login (an equal refresh token) share one; new ones get their own. The
 * main login's names go first, so theirs stays theirs.
 */
function assignFolders(
  logins: ReadonlyMap<string, Deliverable>,
  commands: ReturnType<typeof loginCommands>,
  previous: ReadonlyMap<string, string>,
  taken: Set<string>,
  newFolder: (base: string, taken: ReadonlySet<string>) => string,
  active: string | null,
): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const name of [...logins.keys()].sort()) {
    const { kind, account } = logins.get(name)!;
    const token = kind === 'subscription' && account ? tokenOf(account) : null;
    const key = token ? 'token ' + token : 'name ' + name;
    groups.set(key, [...(groups.get(key) ?? []), name]);
  }
  const main = (members: readonly string[]): number => (active !== null && members.includes(active) ? 0 : 1);
  const folders = new Map<string, string[]>();
  for (const members of [...groups.values()].sort((a, b) => main(a) - main(b))) {
    const kept = active !== null && members.includes(active) ? previous.get(active) : undefined;
    let folder = [kept, ...members.map((n) => previous.get(n))].find((f) => f !== undefined && !folders.has(f));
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

/** The share's pass() as the watchers call it: it never throws; returns a note or null. */
export function shareClaudeLogins(
  dataPath: string,
  share: ClaudeLoginShare = new ClaudeLoginShare(storageOf(dataPath)),
): string | null {
  try {
    return share.pass(dataPath);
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
  launchId: string,
  share: ClaudeLoginShare = new ClaudeLoginShare(storageOf(dataPath)),
): ClaudeLoginsDelivery {
  const enabled =
    config.storage.persistAgentState &&
    [config, ...others.map((o) => o.config)].every((c) => c.claudeProfile.loginCommands);
  try {
    return share.prepare(dataPath, enabled, isRunning, launchId);
  } catch {
    return { payload: null, notes: ['Your saved Claude logins were not handed to this sandbox.'] };
  }
}
