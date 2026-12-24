// Saved Claude logins end to end: the real PC half and the real sandbox half on the same temp folders, over the real
// request files. Made-up accounts issue the tokens; every check compares with what they issued, never with what the
// code under test reports.
import fs from 'node:fs';
import path from 'node:path';
import { AccountsService } from '../cli/services/index.js';
import { DEFAULTS } from '../core/config/index.js';
import {
  applyClaudeLogins,
  leadsToMain,
  linkOf,
  loginEnv,
  markMainTab,
  readClaudeLogins,
  startCheck,
  viewOf,
  type LoginPlaces,
} from '../guest/agents/claude-logins.js';
import { prepareView } from '../guest/agents/claude-view.js';
import { ClaudeLoginShare, shareClaudeLogins } from '../host/accounts/index.js';
import { LastStartRecord } from '../host/life/index.js';
import { AccountStore } from '../host/profile/index.js';
import type { SandboxState } from '../host/sandbox/index.js';
import { SecretStore } from '../host/secrets/index.js';
import { CLAUDE_PAIR_SETTLE_MS, ClaudeLoginsSchema, type ClaudeLogins } from '../shared/accounts/index.js';
import { RunDir, SecretsFileSchema } from '../shared/channel/index.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

const PAIR = ['.credentials.json', '.claude.json'] as const;

interface Credentials {
  readonly claudeAiOauth?: { readonly refreshToken?: string };
}

const readJson = (file: string): Record<string, unknown> | null =>
  fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>) : null;
const tokenOf = (credentials: unknown): string | null =>
  (credentials as Credentials | null)?.claudeAiOauth?.refreshToken ?? null;
const tokenIn = (dir: string): string | null => tokenOf(readJson(path.join(dir, PAIR[0])));

/** The server's side: a refresh token works once, and the next one is the same account's. */
class Accounts {
  private readonly issued = new Map<string, { readonly who: string; used: boolean }>();
  /** The newest token of each account. */
  readonly last = new Map<string, string>();

  signIn(who: string): object {
    const n = this.issued.size + 1;
    const refreshToken = `rt-${who}-${n}`;
    this.issued.set(refreshToken, { who, used: false });
    this.last.set(who, refreshToken);
    return { claudeAiOauth: { accessToken: `at-${who}-${n}`, refreshToken, expiresAt: Date.now() + 3_600_000 + n } };
  }
  /** null: refused, the token was used before. */
  renew(token: string): object | null {
    const old = this.issued.get(token);
    if (!old || old.used) return null;
    old.used = true;
    return this.signIn(old.who);
  }
  whose(token: string | null): string | null {
    return (token && this.issued.get(token)?.who) ?? null;
  }
  used(token: string): boolean {
    return this.issued.get(token)?.used === true;
  }
}

/** A running Claude: it keeps its token in memory, and reads the file again only when that has a later time. */
class Claude {
  token: string | null = null;
  /** The time of the file it read last. */
  seen = 0;
  /** The account its user signed in to. */
  who: string;

  constructor(
    private readonly accounts: Accounts,
    who: string,
    private readonly configDir: string,
    private readonly loginDir: string,
  ) {
    this.who = who;
    this.look();
  }

  look(): void {
    const { mtimeMs } = fs.statSync(path.join(this.loginDir, PAIR[0]));
    if (mtimeMs <= this.seen) return;
    this.token = tokenIn(this.loginDir);
    this.seen = mtimeMs;
  }
  /** False when the server refused. */
  renew(): boolean {
    this.look();
    const next = this.token === null ? null : this.accounts.renew(this.token);
    if (next) this.write(0, next);
    return next !== null;
  }
  /** Its user types /login. */
  signIn(who: string): void {
    this.who = who;
    this.write(0, this.accounts.signIn(who));
    this.write(1, { oauthAccount: { accountUuid: who, emailAddress: who + '@x.test' } });
  }
  private write(half: 0 | 1, value: object): void {
    // Through the links, as Claude does.
    const file = path.join(half === 0 ? this.loginDir : this.configDir, PAIR[half]);
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), ...value }));
    if (half === 1) return;
    this.token = tokenOf(value);
    this.seen = fs.statSync(file).mtimeMs;
  }
}

/** One PC, one data set, and the sandbox that runs with it. */
class World {
  readonly accounts = new Accounts();
  /** What the owner saved under each name; a name that is not here was given by the program. */
  readonly names = new Map<string, string>();
  readonly store: AccountStore;
  readonly mainDir: string;
  private readonly storage: string;
  private readonly data: string;
  private readonly run: RunDir;
  private readonly share: ClaudeLoginShare;
  private state: SandboxState = 'stopped';
  private boots = 0;
  private tabs: Claude[] = [];
  private places: LoginPlaces;

  constructor(private readonly t: Harness) {
    this.storage = t.at('cl-e2e');
    this.data = path.join(this.storage, 'data', 'a');
    this.run = new RunDir(this.data);
    this.mainDir = t.dir('cl-e2e', 'data', 'a', 'state', 'claude');
    this.store = new AccountStore(this.storage, false, SecretStore.memory());
    this.share = this.newShare();
    this.places = this.newPlaces();
  }

  private newShare(answerMs?: number): ClaudeLoginShare {
    // A short wait for the answer only; Claude's lock and the watch keep the product's own times.
    const waits = answerMs === undefined ? undefined : { answerMs, lockMs: 15_000, holdMs: CLAUDE_PAIR_SETTLE_MS };
    return new ClaudeLoginShare(this.storage, this.store, () => this.state, undefined, undefined, waits);
  }
  private newPlaces(): LoginPlaces {
    return {
      stateRoot: this.t.dir('cl-e2e', 'data', 'a', 'state', 'claude-logins'),
      mainDir: this.mainDir,
      localRoot: this.t.dir('cl-e2e', 'local-' + ++this.boots),
      warn: () => undefined,
    };
  }
  /** `sandbox account ...`, told that this sandbox runs instead of asking Windows. */
  service(answerMs?: number): AccountsService {
    const service = new AccountsService({
      storageRoot: this.storage,
      dataPath: this.data,
      loaded: { config: structuredClone(DEFAULTS), configPath: null, base: this.t.temp },
    });
    Object.assign(service, { claude: this.store, share: this.newShare(answerMs) });
    return service;
  }

  /** The owner signs in to `who` in the main Claude, and saves that. */
  save(name: string, who: string): void {
    for (const [i, value] of [this.accounts.signIn(who), { oauthAccount: { accountUuid: who } }].entries())
      this.t.writeJson(path.join(this.mainDir, PAIR[i]!), value);
    this.names.set(name, who);
    this.service().save(name, false);
  }
  saved(name: string): string | null {
    return tokenOf(this.store.read(name)?.credentials);
  }

  /** A launch and the sandbox's boot. */
  async boot(): Promise<void> {
    const launchId = 'launch-' + this.boots;
    new LastStartRecord(this.storage).write({ launchId, at: Date.now(), version: '1', askedMb: 1, freeMb: 1 });
    const { payload } = this.share.prepare(this.data, true, () => false, launchId);
    this.t.writeJson(this.run.sandboxFile, {
      launchId,
      phase: 'ready',
      message: '',
      updatedAt: new Date().toISOString(),
      workspaceHost: 'C:\\w',
      guestWorkspace: 'C:\\w',
      headless: false,
    });
    this.state = 'running';
    await applyClaudeLogins(ClaudeLoginsSchema.parse(payload), this.places);
  }
  /** The window is closed: its programs and its own disk are gone, the data folder stays. */
  close(): void {
    this.state = 'stopped';
    this.tabs = [];
    this.places = this.newPlaces();
    this.share.takeBack(this.data);
  }

  /** `claude-<name>` in a new tab, as agent-account's runLogin starts it. */
  async open(name: string, who: string): Promise<Claude> {
    const p = this.places;
    const login = (await readClaudeLogins(p)).logins.find((l) => l.name === name);
    if (!login) throw new Error('claude-' + name + ' is not in the sandbox');
    if (await leadsToMain(p, linkOf(p, login.folder))) await markMainTab(p);
    else await prepareView(viewOf(p, login));
    const verdict = await startCheck(login, p);
    const env = loginEnv({}, login, p);
    const tab = new Claude(this.accounts, who, env.CLAUDE_CONFIG_DIR!, env.CLAUDE_SECURESTORAGE_CONFIG_DIR!);
    this.t.equal(
      [verdict, tab.token],
      ['start', this.accounts.last.get(who)],
      `claude-${name} starts on ${who}'s token`,
    );
    this.tabs.push(tab);
    return tab;
  }

  /** The daemon's round: takes every list that waits; `applied` runs before it answers. Returns how many it took. */
  async pump(applied: () => Promise<void> = () => Promise.resolve()): Promise<number> {
    const requests = this.run.scanRequests().valid.filter((r) => r.kind === 'claude-logins');
    for (const { id } of requests) {
      const secrets = SecretsFileSchema.parse(this.t.readJson(this.run.secretFile(id)));
      for (const file of [this.run.requestFile(id), this.run.secretFile(id)]) fs.rmSync(file);
      let ok = true;
      let message = '';
      try {
        await applyClaudeLogins(secrets.claudeLogins as ClaudeLogins, this.places);
      } catch (e) {
        ok = false;
        message = (e as Error).message;
      }
      this.t.check(ok, 'the sandbox takes the list over', message);
      await applied();
      this.t.writeJson(this.run.responseFile(id), { id, ok, message, finishedAt: new Date().toISOString() });
    }
    return requests.length;
  }

  /** 20 seconds go by: every file, and what each tab remembers of its file, is that much older. */
  later(): void {
    for (const dir of this.pairs())
      for (const name of PAIR) {
        const stat = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
        if (stat) fs.utimesSync(path.join(dir, name), stat.atimeMs / 1000 - 20, stat.mtimeMs / 1000 - 20);
      }
    // Floating point: a file's own time must not look later than what was remembered of it.
    for (const tab of this.tabs) tab.seen -= 19_999;
  }

  /** The watcher and the daemon run until neither has anything more to say. */
  async rest(step: string): Promise<void> {
    let rounds = 0;
    do {
      this.later();
      shareClaudeLogins(this.data, this.share);
    } while ((await this.pump()) > 0 && ++rounds < 6);
    this.t.check(rounds < 6, step + ': the two sides come to rest');
    await this.check(step, true);
  }

  /** What holds after every step; `atRest` also what holds only once both sides know everything. */
  async check(step: string, atRest = false): Promise<void> {
    const { accounts } = this;
    const wrong: string[] = [];
    const saved = this.store.subscriptions().map((a) => ({ name: a.name, token: tokenOf(a.credentials), a }));
    const live = this.pairs().map(tokenIn);
    for (const [who, token] of accounts.last) {
      const copies = live.filter((x) => x === token).length;
      // During a switch the login is in main and, already, in its own folder.
      if (!saved.some((s) => s.token === token) && (atRest ? copies !== 1 : copies < 1))
        wrong.push(`${who}'s newest token is not saved and in ${copies} pairs`);
      if (atRest && copies > 1) wrong.push(`${who}'s newest token is in ${copies} pairs`);
    }
    for (const { name, token, a } of saved) {
      const whose = accounts.whose(token);
      const named = (a.oauthAccount as { accountUuid?: string } | null)?.accountUuid;
      if (whose !== (this.names.get(name) ?? named) || whose !== named)
        wrong.push(`saved "${name}" (${named}) holds ${token}`);
    }
    for (const login of (await readClaudeLogins(this.places)).logins) {
      if ((await startCheck(login, this.places)) !== 'start') continue;
      const token = tokenIn(linkOf(this.places, login.folder))!;
      const wanted = this.names.get(login.name) ?? accounts.whose(this.saved(login.name));
      if (accounts.whose(token) !== wanted) wrong.push(`claude-${login.name} would start on ${token}`);
      if (atRest && accounts.used(token)) wrong.push(`claude-${login.name} would start on the used-up ${token}`);
    }
    for (const tab of this.tabs) {
      tab.look();
      if (accounts.whose(tab.token) !== tab.who) wrong.push(`the open tab of ${tab.who} runs on ${tab.token}`);
    }
    this.t.equal(wrong, [], step + ': no login lost, none on the wrong account');
  }

  /** The main folder and every login's own one. */
  private pairs(): string[] {
    const { stateRoot } = this.places;
    const own = fs.readdirSync(stateRoot, { withFileTypes: true }).filter((e) => e.isDirectory());
    return [this.mainDir, ...own.map((e) => path.join(stateRoot, e.name))];
  }
}

export const claudeLoginsE2eSuite: Suite = {
  name: 'claude-logins-e2e',
  title: 'saved Claude logins end to end: the PC and the sandbox on the same files, no login lost or mixed up',
  run: async (t) => {
    const w = new World(t);
    const newest = (who: string): string | null => w.accounts.last.get(who) ?? null;
    w.save('alt', 'alt');
    w.save('work', 'work');
    await w.boot();

    t.section('claude-alt beside the main login');
    const work = await w.open('work', 'work');
    const alt = await w.open('alt', 'alt');
    await w.rest('both open');

    t.section('a renewal in its tab');
    t.check(alt.renew(), 'alt renews');
    await w.check('alt renewed');
    await w.rest('taken back');
    t.equal(w.saved('alt'), alt.token, 'it is saved as alt');

    t.section("/login as another account in alt's tab");
    alt.signIn('other');
    await w.check('signed in as another');
    await w.rest('taken back');
    t.equal(
      ['alt', 'work'].map((n) => w.saved(n)),
      ['alt', 'work'].map((n) => newest(n)),
      'alt and work keep theirs',
    );
    t.check(
      w.store.subscriptions().some((a) => tokenOf(a.credentials) === newest('other')),
      'the new login is kept',
    );
    await w.open('alt', 'alt');

    t.section('a switch the sandbox does not answer');
    const main = (): string[] => PAIR.map((name) => fs.readFileSync(path.join(w.mainDir, name), 'utf8'));
    const before = main();
    await t.throws(() => w.service(300).activate('alt'), 'did not let go', 'it fails');
    t.equal(main(), before, 'and not a byte of main changed');
    await w.check('not switched');
    await w.rest('the sandbox answers late');
    t.equal(tokenIn(w.mainDir), newest('work'), 'main is still work');

    t.section('a switch with tabs open, right after a renewal');
    t.check(work.renew(), 'work renews in the main folder');
    const switched = w.service().activate('alt');
    // Awaited below; until then a failure is not an unhandled one.
    switched.catch(() => undefined);
    let released = false;
    await t.waitFor(async () => {
      await w.pump(async () => {
        released = true;
        await w.check('let go, not answered yet');
        w.later();
      });
      return released;
    });
    await switched;
    await w.check('main written, the sandbox not told yet');
    await w.rest('switched');
    t.equal(
      [released, tokenIn(w.mainDir), w.saved('work')],
      [true, newest('alt'), newest('work')],
      'main is alt, and the renewal of work is saved',
    );

    t.section('the window closed right after a renewal');
    const altNow = await w.open('alt', 'alt');
    t.equal([work.renew(), altNow.renew()], [true, true], 'work renews in its own folder, alt in main');
    w.close();
    await w.check('closed');
    await w.boot();
    await w.open('work', 'work');
    await w.open('alt', 'alt');
    await w.rest('opened again');
    t.equal(
      ['alt', 'work'].map((n) => w.saved(n)),
      ['alt', 'work'].map((n) => newest(n)),
      'both renewals are saved',
    );
  },
};
