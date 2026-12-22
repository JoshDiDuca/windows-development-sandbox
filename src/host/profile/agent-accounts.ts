// Saved logins for agents other than Claude: <storage>\accounts\<agent>\<name>\ holds a copy of the agent's login files
// (the harness `home.loginFiles`, each one encrypted with Windows DPAPI as <file>.sealed) and meta.json. Host-only
// storage, never mapped into a sandbox; switching decrypts the files into the sandbox's persistent state. Copies saved
// by older versions were plain: they are encrypted the next time the accounts are listed or one is switched to.
// Claude keeps its own older layout (accounts.ts).
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { JsonFile } from '../../shared/io/index.js';
import { isSafeFileName } from '../../shared/paths/index.js';
import { SecretStore } from '../secrets/index.js';
import { assertNoLinks, ensureDir, fail, isLink } from '../../core/util/index.js';
import { accountsDir, type AccountRow } from './accounts.js';
import { compareFiles, fileMarks, isOlder, KEPT_PREFIX, keptName, preferred } from './login-identity.js';

const NAME = /^[A-Za-z0-9_-]{1,40}$/;
/** A login file is a few KB; the sandbox writes them, so a huge one is refused. */
const MAX_LOGIN_BYTES = 1024 * 1024;

const MetaSchema = z.object({ name: z.string().regex(NAME), savedAt: z.string().max(64) });
const IndexSchema = z.object({
  default: z.string().regex(NAME).optional(),
  active: z.record(z.string().max(200), z.string().regex(NAME)).optional(),
});
type Index = z.output<typeof IndexSchema>;
/** Login file -> its path below the PC's folder, when that differs from the sandbox's layout. */
export type HostFiles = Readonly<Record<string, string>>;
/** auth.json: an object keyed by provider id; the values are never looked at. */
const ProvidersSchema = z.record(z.string().max(100), z.unknown());
const PROVIDER_ID = /^[A-Za-z0-9._-]{1,40}$/;
const MAX_PROVIDERS = 20;
/** Files among an agent's login files that are not the account's: Codex keeps its MCP server logins in this one. */
const SANDBOX_FILES: Readonly<Record<string, readonly string[]>> = { codex: ['.credentials.json'] };

/** Login file -> its bytes. */
type Files = ReadonlyMap<string, Buffer>;

/** Temp file and rename: an interrupted write leaves the old file, never half of one. */
function writeBytes(file: string, bytes: Buffer | string): void {
  const temp = file + '.' + process.pid + '-' + Math.random().toString(36).slice(2) + '.tmp';
  try {
    fs.writeFileSync(temp, bytes, { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function validName(name: string): boolean {
  return NAME.test(name) && !['index', 'meta'].includes(name.toLowerCase()) && isSafeFileName(name);
}
function assertName(name: string): void {
  if (!validName(name))
    fail('Invalid account name "' + name + '".', 'Use letters, numbers, - and _ only (max 40), e.g. work or personal.');
}

export class AgentAccountStore {
  /** What the last activate() or copyFromPc() has to say about the login it replaced. */
  loginNotes: string[] = [];

  /**
   * @param loginFiles files of the login, relative to the folder they are read from and written to
   */
  constructor(
    private readonly storageRoot: string,
    private readonly agent: string,
    private readonly loginFiles: readonly string[],
    private readonly secrets: SecretStore = SecretStore.standard(storageRoot),
  ) {}

  /** Encrypts the plain login files of every account saved by an older version. */
  sealLegacy(): void {
    if (!fs.existsSync(this.dir)) return;
    for (const d of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!d.isDirectory() || d.isSymbolicLink() || !validName(d.name)) continue;
      for (const f of this.loginFiles) {
        const plain = path.join(this.folder(d.name), ...f.split(/[\\/]/));
        if (!fs.existsSync(plain) || isLink(plain)) continue;
        try {
          fs.writeFileSync(plain + '.sealed', this.secrets.sealBytes(fs.readFileSync(plain)));
          fs.rmSync(plain);
        } catch {
          // Could not encrypt now: the plain copy stays readable and is tried again next time.
        }
      }
    }
  }

  private get dir(): string {
    return path.join(accountsDir(this.storageRoot), this.agent);
  }
  private folder(name: string): string {
    return path.join(this.dir, name);
  }
  private index(): JsonFile<Index> {
    return new JsonFile(IndexSchema, path.join(this.dir, 'index.json'));
  }
  private readIndex(): Index {
    return this.index().read() ?? {};
  }
  private updateIndex(change: (index: Index) => Index): void {
    ensureDir(this.dir);
    this.index().write(change(this.readIndex()));
  }

  private meta(name: string): z.output<typeof MetaSchema> | null {
    if (!validName(name)) return null;
    const folder = this.folder(name);
    // A save cut off between its two renames: the previous copy is still beside it.
    if (!fs.existsSync(folder) && fs.existsSync(folder + '.old')) fs.renameSync(folder + '.old', folder);
    return new JsonFile(MetaSchema, path.join(folder, 'meta.json')).read();
  }

  defaultName(): string | null {
    return this.readIndex().default ?? null;
  }
  activeFor(dataPath: string): string | null {
    return this.readIndex().active?.[path.basename(dataPath)] ?? null;
  }
  private setActive(dataPath: string, name: string): void {
    this.updateIndex((i) => ({ ...i, active: { ...i.active, [path.basename(dataPath)]: name } }));
  }

  list(dataPath: string): AccountRow[] {
    if (!fs.existsSync(this.dir)) return [];
    this.sealLegacy();
    const def = this.defaultName();
    const active = this.activeFor(dataPath);
    return this.names()
      .map((n) => this.meta(n))
      .filter((m) => m !== null)
      .map((m) => ({
        name: m.name,
        email: null,
        isDefault: m.name === def,
        isActive: m.name === active,
        savedAt: m.savedAt,
      }));
  }

  /** The account folders, one whose replacement was cut off included. */
  private names(): string[] {
    if (!fs.existsSync(this.dir)) return [];
    const folders = fs
      .readdirSync(this.dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.isSymbolicLink())
      .map((d) => d.name.replace(/\.old$/, ''));
    return [...new Set(folders.filter(validName))].sort();
  }

  /** Where login file `f` is below `from`: the same relative path, or the one `hostFiles` gives (this PC's layout). */
  private source(from: string, f: string, hostFiles?: HostFiles): string {
    const rel = hostFiles && Object.hasOwn(hostFiles, f) ? hostFiles[f] : f;
    return path.join(from, ...rel.split(/[\\/]/));
  }

  /** The login files that exist (plain files, not links, not huge) below `from`. */
  private found(from: string, hostFiles?: HostFiles): string[] {
    return this.loginFiles.filter((f) => {
      const file = this.source(from, f, hostFiles);
      return (
        fs.existsSync(file) && !isLink(file) && fs.statSync(file).isFile() && fs.statSync(file).size <= MAX_LOGIN_BYTES
      );
    });
  }

  /** The login files below `from`, read (links on the way are refused: the sandbox writes some of these folders). */
  private liveFiles(from: string, hostFiles?: HostFiles): Files {
    const files = new Map<string, Buffer>();
    for (const f of this.found(from, hostFiles)) {
      const file = this.source(from, f, hostFiles);
      assertNoLinks(from, path.dirname(file));
      files.set(f, fs.readFileSync(file));
    }
    return files;
  }

  /** A saved account's login files; one that cannot be opened counts as absent. */
  private savedFiles(name: string): Files {
    const files = new Map<string, Buffer>();
    for (const f of this.loginFiles) {
      const saved = path.join(this.folder(name), ...f.split(/[\\/]/));
      try {
        if (fs.existsSync(saved + '.sealed'))
          files.set(f, this.secrets.openBytes(fs.readFileSync(saved + '.sealed', 'utf8')));
        else if (fs.existsSync(saved)) files.set(f, fs.readFileSync(saved));
      } catch {
        // Sealed for another Windows user or damaged: it matches nothing.
      }
    }
    return files;
  }

  /** The files that say whose a login is. */
  private own(files: Files): [string, Buffer][] {
    const skip = SANDBOX_FILES[this.agent] ?? [];
    return [...files].filter(([f, bytes]) => !skip.includes(f) && !/^\s*(\{\s*\})?\s*$/.test(bytes.toString('utf8')));
  }

  private marks(files: Files): ReturnType<typeof fileMarks> {
    return fileMarks(this.own(files).map(([, bytes]) => bytes.toString('utf8')));
  }

  private identical(a: Files, b: Files): boolean {
    const mine = this.own(a);
    return mine.length === this.own(b).length && mine.every(([f, bytes]) => b.get(f)?.equals(bytes) === true);
  }

  /** Whether two sets of login files are one account. */
  private match(a: Files, b: Files): ReturnType<typeof compareFiles> {
    return this.identical(a, b) ? 'same' : compareFiles(this.marks(a), this.marks(b));
  }

  /** Writes `files` as the account: built beside it, then swapped in, so the previous copy lasts until it is done. */
  private write(name: string, files: Files): void {
    ensureDir(this.dir);
    const target = this.folder(name);
    const next = target + '.new';
    const previous = target + '.old';
    fs.rmSync(next, { recursive: true, force: true });
    for (const [f, bytes] of files) {
      const dest = path.join(next, ...f.split(/[\\/]/));
      ensureDir(path.dirname(dest));
      fs.writeFileSync(dest + '.sealed', this.secrets.sealBytes(bytes));
    }
    new JsonFile(MetaSchema, path.join(next, 'meta.json')).write({ name, savedAt: new Date().toISOString() });
    fs.rmSync(previous, { recursive: true, force: true });
    if (fs.existsSync(target)) fs.renameSync(target, previous);
    fs.renameSync(next, target);
    fs.rmSync(previous, { recursive: true, force: true });
  }

  /** Copies the login files found in `from` into the account (an error when there are none: nobody signed in). */
  private store(name: string, from: string, hostFiles?: HostFiles): void {
    const files = this.liveFiles(from, hostFiles);
    if (!files.size)
      fail(
        'No saved login found for ' + this.agent + ' in ' + from + '.',
        'Sign in to ' + this.agent + ' first, then save it.',
      );
    this.write(name, files);
  }

  /**
   * Saves the sandbox's login back where it belongs before it is replaced: to the account that holds it (never over a
   * newer copy), else as a new account. Returns the owner, or null when it was nobody's.
   */
  private keepLive(live: Files, active: string | null): string | null {
    const saved = this.names()
      .filter((n) => this.meta(n))
      .map((name) => ({ name, files: this.savedFiles(name) }));
    let owners = saved.filter((a) => this.identical(live, a.files));
    if (!owners.length) owners = saved.filter((a) => this.match(live, a.files) === 'same');
    const owner = preferred(owners, active);
    if (!owner) {
      const name = keptName((n) => fs.existsSync(this.folder(n)));
      this.write(name, live);
      this.loginNotes.push(
        'The ' +
          this.agent +
          ' login in the sandbox could not be matched to a saved account, so none was overwritten. It is kept as "' +
          name +
          '". If it is one of yours: sandbox account remove <name>, then sandbox account rename ' +
          name +
          ' <name> (both with --agent ' +
          this.agent +
          ').',
      );
      return null;
    }
    if (!this.identical(live, owner.files) && !isOlder(this.marks(live), this.marks(owner.files)))
      this.write(owner.name, live);
    return owner.name;
  }

  /** Saves the login found in `from` (the sandbox's state folder of the agent, or this PC's folder) under `name`. */
  save(dataPath: string, name: string, from: string, fromSandbox: boolean, hostFiles?: HostFiles): void {
    assertName(name);
    this.store(name, from, hostFiles);
    if (fromSandbox) this.setActive(dataPath, name);
    if (!this.defaultName()) this.setDefault(name);
  }

  /** Makes `name` the sandbox's login: the files go into `to` (the agent's state folder in the sandbox's data). */
  activate(dataPath: string, name: string, to: string): void {
    if (!this.meta(name))
      fail(
        'Unknown account "' + name + '".',
        'Saved accounts: ' +
          (this.list(dataPath)
            .map((a) => a.name)
            .join(', ') || 'none yet'),
      );
    this.loginNotes = [];
    this.sealLegacy();
    // Tokens rotate while the agent runs: the sandbox's current login is saved before it is replaced.
    const active = this.activeFor(dataPath);
    const live = this.liveFiles(to);
    let leave = false;
    if (this.own(live).length) {
      const owner = this.keepLive(live, active);
      // Already the active account and nothing says whether the live login is it: the saved copy may be older.
      leave =
        name === active &&
        (owner === null || owner.startsWith(KEPT_PREFIX)) &&
        owner !== name &&
        this.match(live, this.savedFiles(name)) === 'unknown';
      if (leave)
        this.loginNotes.push(
          'The sandbox keeps the login it has. To put the saved "' +
            name +
            '" login back, sign out of ' +
            this.agent +
            ' in the sandbox, then switch again.',
        );
    }
    if (!leave) this.put(name, to);
    this.setActive(dataPath, name);
  }

  /** Writes a saved account's login files into the agent's state folder `to`. */
  private put(name: string, to: string): void {
    for (const f of this.loginFiles) {
      const dest = path.join(to, ...f.split(/[\\/]/));
      ensureDir(path.dirname(dest));
      // The sandbox wrote this folder: never write through a link it planted.
      assertNoLinks(to, path.dirname(dest));
      if (isLink(dest)) fs.rmSync(dest);
      if (SANDBOX_FILES[this.agent]?.includes(f) && fs.existsSync(dest)) continue;
      const saved = path.join(this.folder(name), ...f.split(/[\\/]/));
      if (fs.existsSync(saved + '.sealed'))
        writeBytes(dest, this.secrets.openBytes(fs.readFileSync(saved + '.sealed', 'utf8')));
      else if (fs.existsSync(saved)) writeBytes(dest, fs.readFileSync(saved));
      else fs.rmSync(dest, { force: true });
    }
  }

  /**
   * Puts this PC's current login files (found below `from`, at the places `hostFiles` gives) into `to`, the agent's
   * state folder in the sandbox's data, as they are. No account is saved, so the sandbox then uses no saved login.
   * Returns how many files were copied (0: nobody is signed in on this PC).
   */
  copyFromPc(dataPath: string, from: string, to: string, hostFiles?: HostFiles): number {
    this.loginNotes = [];
    const found = this.found(from, hostFiles);
    for (const f of found) assertNoLinks(from, path.dirname(this.source(from, f, hostFiles)));
    if (found.length) {
      // A login made inside the sandbox is saved before this PC's replaces it.
      const live = this.liveFiles(to);
      if (this.own(live).length && this.match(live, this.liveFiles(from, hostFiles)) !== 'same')
        this.keepLive(live, this.activeFor(dataPath));
    }
    for (const f of found) {
      const dest = path.join(to, ...f.split(/[\\/]/));
      if (SANDBOX_FILES[this.agent]?.includes(f) && fs.existsSync(dest)) continue;
      ensureDir(path.dirname(dest));
      // The sandbox wrote this folder: never write through a link it planted.
      assertNoLinks(to, path.dirname(dest));
      if (isLink(dest)) fs.rmSync(dest);
      writeBytes(dest, fs.readFileSync(this.source(from, f, hostFiles)));
    }
    if (found.length && this.activeFor(dataPath))
      this.updateIndex((i) => ({
        ...i,
        active: Object.fromEntries(Object.entries(i.active ?? {}).filter(([k]) => k !== path.basename(dataPath))),
      }));
    return found.length;
  }

  /**
   * The provider ids a saved login holds, read from its `providersFile`: only the keys of that JSON object, never a
   * value. Unreadable, too big, not an object or no such file: none.
   */
  providers(name: string, providersFile: string): string[] {
    if (!this.meta(name)) return [];
    const sealed = path.join(this.folder(name), ...providersFile.split(/[\\/]/)) + '.sealed';
    try {
      if (!fs.existsSync(sealed) || isLink(sealed) || fs.statSync(sealed).size > MAX_LOGIN_BYTES * 2) return [];
      const parsed = ProvidersSchema.safeParse(
        JSON.parse(this.secrets.openBytes(fs.readFileSync(sealed, 'utf8')).toString('utf8')),
      );
      if (!parsed.success || Array.isArray(parsed.data)) return [];
      return Object.keys(parsed.data)
        .filter((k) => PROVIDER_ID.test(k))
        .sort()
        .slice(0, MAX_PROVIDERS);
    } catch {
      // Cannot be opened or is not JSON: the list shows no providers.
      return [];
    }
  }

  setDefault(name: string | null): void {
    if (name !== null && !this.meta(name)) fail('Unknown account "' + name + '".', 'See your accounts first.');
    this.updateIndex((i) => ({ ...i, default: name ?? undefined }));
  }

  remove(name: string): void {
    if (!this.meta(name)) fail('Unknown account "' + name + '".', 'See your accounts first.');
    fs.rmSync(this.folder(name), { recursive: true, force: true });
    this.updateIndex((i) => ({
      default: i.default === name ? undefined : i.default,
      active: Object.fromEntries(Object.entries(i.active ?? {}).filter(([, n]) => n !== name)),
    }));
  }

  rename(name: string, to: string): void {
    assertName(to);
    const meta = this.meta(name) ?? fail('Unknown account "' + name + '".', 'See your accounts first.');
    if (this.meta(to) || fs.existsSync(this.folder(to)))
      fail('There is an account "' + to + '" already.', 'Pick another name.');
    fs.renameSync(this.folder(name), this.folder(to));
    new JsonFile(MetaSchema, path.join(this.folder(to), 'meta.json')).write({ ...meta, name: to });
    this.updateIndex((i) => ({
      default: i.default === name ? to : i.default,
      active: Object.fromEntries(Object.entries(i.active ?? {}).map(([k, n]) => [k, n === name ? to : n])),
    }));
  }
}
