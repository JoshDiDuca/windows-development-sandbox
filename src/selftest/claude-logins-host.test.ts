// Saved Claude logins, the PC's side: what a launch hands over, what comes back, and that no switch, launch or change
// that breaks off half way leaves a login without one good copy. Made-up tokens, temp folders only.
import fs from 'node:fs';
import path from 'node:path';
import { AccountsService } from '../cli/services/index.js';
import { DEFAULTS } from '../core/config/index.js';
import { ClaudeLoginShare, shareClaudeLogins, type ClaudeLoginsDelivery } from '../host/accounts/index.js';
import { AccountStore, MAX_KEPT, ownPcLogin } from '../host/profile/index.js';
import { SecretStore } from '../host/secrets/index.js';
import type { SandboxState } from '../host/sandbox/index.js';
import type { ClaudeLogins } from '../shared/accounts/index.js';
import { RunDir } from '../shared/channel/index.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

/** A PC with saved logins and data sets, as the share sees it. */
class Pc {
  readonly storage: string;
  state: SandboxState = 'stopped';
  clock = 1000;
  /** Never a folder name again, like the real ones; most tests read a folder by the name it had. */
  fresh = false;
  private readonly issued = new Set<string>();

  constructor(
    private readonly t: Harness,
    name: string,
  ) {
    this.storage = t.at(name);
  }

  data(set = 'a'): string {
    return path.join(this.storage, 'data', set);
  }
  claude(set = 'a'): string {
    return path.join(this.data(set), 'state', 'claude');
  }
  folder(folder: string, set = 'a'): string {
    return path.join(this.data(set), 'state', 'claude-logins', folder);
  }
  store(secrets?: SecretStore): AccountStore {
    return secrets ? new AccountStore(this.storage, false, secrets) : new AccountStore(this.storage);
  }
  share(store = this.store(), answerMs = 300): ClaudeLoginShare {
    // Plain folder names, to read them here; the real ones are tested below.
    return new ClaudeLoginShare(
      this.storage,
      store,
      () => this.state,
      (base, taken) => {
        let folder = base;
        for (let n = 2; taken.has(folder) || (this.fresh && this.issued.has(folder)); n++) folder = base + '-' + n;
        this.issued.add(folder);
        return folder;
      },
      () => this.clock,
      { answerMs, lockMs: 500, holdMs: 50 },
    );
  }
  prepare(set = 'a', enabled = true): ClaudeLogins | null {
    return this.launch(set, enabled).payload;
  }
  launch(set = 'a', enabled = true): ClaudeLoginsDelivery {
    fs.mkdirSync(this.data(set), { recursive: true });
    return this.share().prepare(this.data(set), enabled, () => false, 'launch-1');
  }

  /** A file written long enough ago for the two files of a pair to belong together. */
  put(file: string, value: unknown): void {
    this.t.writeJson(file, value);
    const then = new Date(Date.now() - 20_000);
    fs.utimesSync(file, then, then);
  }
  /** The main Claude of a data set, signed in as `who` with the n-th tokens (a later n is a later expiry). */
  login(who: string, n: number, set = 'a'): void {
    this.put(path.join(this.claude(set), '.credentials.json'), credentials(who, n));
    this.put(path.join(this.claude(set), '.claude.json'), { oauthAccount: whose(who) });
  }
  /** A claude-<name> tab renews its token: its state file stays as it is, and was written a while ago. */
  renew(folder: string, who: string, n: number, set = 'a'): void {
    const state = path.join(this.folder(folder, set), '.claude.json');
    const then = new Date(Date.now() - 20_000);
    if (fs.existsSync(state)) fs.utimesSync(state, then, then);
    this.put(path.join(this.folder(folder, set), '.credentials.json'), credentials(who, n));
  }
  /** A /login in that tab: both files. `who` null: the state file names nobody. */
  signIn(folder: string, who: string | null, token: string, n: number, set = 'a'): void {
    this.put(path.join(this.folder(folder, set), '.claude.json'), who ? { oauthAccount: whose(who) } : {});
    this.put(path.join(this.folder(folder, set), '.credentials.json'), credentials(token, n));
  }

  saved(name: string): string | null {
    return token(this.store().read(name)?.credentials);
  }
  identity(name: string): string | null {
    return (this.store().read(name)?.oauthAccount as { accountUuid?: string } | null)?.accountUuid ?? null;
  }
  live(folder: string, set = 'a'): string | null {
    return tokenIn(path.join(this.folder(folder, set), '.credentials.json'));
  }
  main(set = 'a'): string | null {
    return tokenIn(path.join(this.claude(set), '.credentials.json'));
  }
  /** Two saved logins: "alt", and "main" which the data set's main Claude uses. */
  two(): this {
    this.login('alt', 1);
    this.store().save(this.data(), 'alt', null);
    this.login('main', 1);
    this.store().save(this.data(), 'main', null);
    return this;
  }
  service(): AccountsService {
    return new AccountsService({
      storageRoot: this.storage,
      dataPath: this.data(),
      loaded: { config: structuredClone(DEFAULTS), configPath: null, base: this.t.temp },
    });
  }
}

const credentials = (who: string, n: number): object => ({
  claudeAiOauth: { accessToken: 'access', refreshToken: who + '-' + n, expiresAt: 1000 + n },
});
const whose = (who: string): object => ({ accountUuid: who, emailAddress: who + '@x.test' });
const token = (c: unknown): string | null =>
  (c as { claudeAiOauth?: { refreshToken?: string } } | null)?.claudeAiOauth?.refreshToken ?? null;
const tokenIn = (file: string): string | null =>
  fs.existsSync(file) ? token(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
const folders = (p: ClaudeLogins | null): string[] => (p?.logins ?? []).map((l) => l.name + '>' + l.folder);
const BLANK = '{"claudeAiOauth":{"refreshToken":"","accessToken":""}}';

export const claudeLoginsHostSuite: Suite = {
  name: 'claude-logins-host',
  title: 'saved Claude logins on the PC: delivery, take-back, and nothing lost when a step breaks off',
  run: async (t) => {
    delivery(t);
    renewals(t);
    mainLogin(t);
    changes(t);
    hostile(t);
    await launches(t);
    lists(t);
    await switches(t);
    await guarded(t);
    signedInElsewhere(t);
    pcLogin(t);
  },
};

function delivery(t: Harness): void {
  t.section('delivery and take-back');
  const pc = new Pc(t, 'cl-pc').two();
  const first = pc.prepare();
  t.equal(
    [folders(first), first?.active, pc.live('alt'), pc.live('main')],
    [['alt>alt', 'main>main'], 'main', 'alt-1', null],
    'every saved login gets a folder; the active one only in the main file',
  );
  t.equal(
    [
      first?.logins.map((l) => l.account?.accountUuid),
      fs.readFileSync(path.join(pc.folder('alt'), '.claude.json'), 'utf8').includes('alt@x.test'),
    ],
    [['alt', 'main'], true],
    'the folder says whose its token is, and the list says whose each login is',
  );
  t.equal(pc.share().refresh(pc.data()), null, 'what the launch handed over is not sent again');

  pc.renew('alt', 'alt', 2);
  pc.share().takeBack(pc.data());
  t.equal(pc.saved('alt'), 'alt-2', 'a renewed login comes back');

  const file = path.join(pc.folder('alt'), '.credentials.json');
  const bad: string[] = [
    '{"claudeAiOauth":{"refreshToken":"","accessToken":"","expiresAt":99}}',
    JSON.stringify(credentials('alt', 1)),
    '{"claudeAiOauth":{"accessToken":"no-refresh","expiresAt":99}}',
    '{ not json',
    JSON.stringify({ ...credentials('alt', 99), filler: 'x'.repeat(1024 * 1024) }),
  ];
  const after = bad.map((text) => {
    t.write(file, text);
    pc.share().takeBack(pc.data());
    return pc.saved('alt');
  });
  t.equal(
    after,
    bad.map(() => 'alt-2'),
    'blank, older, half, malformed and oversized files never replace it',
  );

  const outside = t.dir('cl-outside');
  t.writeJson(path.join(outside, '.credentials.json'), credentials('alt', 50));
  fs.rmSync(pc.folder('alt'), { recursive: true });
  fs.symlinkSync(outside, pc.folder('alt'), 'junction');
  pc.share().takeBack(pc.data());
  pc.prepare();
  t.equal(
    [pc.saved('alt'), tokenIn(path.join(outside, '.credentials.json'))],
    ['alt-2', 'alt-50'],
    'a folder swapped for a link is neither read nor written through',
  );
  fs.unlinkSync(pc.folder('alt'));
  pc.prepare();
  t.equal(pc.live('alt'), 'alt-2', 'and the saved copy is laid again');
}

function renewals(t: Harness): void {
  t.section('whose a renewed login is');
  const pc = new Pc(t, 'cl-whose').two();
  pc.prepare();
  pc.state = 'running';
  t.writeJson(path.join(pc.folder('alt'), '.credentials.json'), credentials('new', 3));
  pc.share().refresh(pc.data());
  t.equal(
    [pc.saved('alt'), pc.live('alt'), pc.store().meta('kept-1')],
    ['alt-1', 'new-3', null],
    'a token written this moment waits: the state file may not have caught up',
  );
  pc.signIn('alt', null, 'new', 3);
  pc.share().takeBack(pc.data());
  pc.state = 'stopped';
  pc.share().takeBack(pc.data());
  t.equal(
    [pc.saved('alt'), pc.live('alt'), pc.store().meta('kept-1')],
    ['alt-1', 'new-3', null],
    'a token whose state file names nobody is neither saved nor written over',
  );

  // /login as someone else in the claude-alt tab.
  pc.signIn('alt', 'third', 'third', 9);
  const record = path.join(pc.storage, 'accounts', 'claude-logins', 'a.json');
  const before = fs.readFileSync(record, 'utf8');
  pc.share().takeBack(pc.data());
  // Broken off between keeping it and writing the record: the next pass finds the same record.
  fs.writeFileSync(record, before);
  pc.share().takeBack(pc.data());
  t.equal(
    [pc.saved('alt'), pc.saved('kept-1'), pc.store().meta('kept-2')],
    ['alt-1', 'third-9', null],
    'a foreign login is kept under its own name, once, and the old one stays',
  );
  const split = pc.prepare();
  t.equal(
    [folders(split), pc.live('alt-2'), pc.live('alt')],
    [['alt>alt-2', 'kept-1>alt', 'main>main'], 'alt-1', 'third-9'],
    'the folder is now its, and the old name gets a new one',
  );

  t.section('one login under two names');
  const twice = new Pc(t, 'cl-twice');
  twice.login('home', 1);
  twice.store().save(twice.data(), 'alpha', null);
  twice.store().save(twice.data(), 'beta', null);
  twice.prepare();
  twice.login('home', 2);
  twice.share().takeBack(twice.data());
  const both = twice.prepare();
  t.equal(
    [twice.saved('alpha'), twice.saved('beta'), new Set(both?.logins.map((l) => l.folder)).size],
    ['home-2', 'home-2', 1],
    'a renewal of one is a renewal of both, and they keep sharing a folder',
  );

  t.section('a login saved without identity');
  const anon = new Pc(t, 'cl-anon');
  anon.login('alt', 1);
  t.writeJson(path.join(anon.claude(), '.claude.json'), {});
  anon.store().save(anon.data(), 'alt', null);
  anon.login('main', 1);
  anon.store().save(anon.data(), 'main', null);
  anon.prepare();
  anon.signIn('alt', 'alt', 'alt', 1); // Claude fills the state file in at its first start
  anon.share().takeBack(anon.data());
  anon.renew('alt', 'alt', 2);
  anon.share().takeBack(anon.data());
  t.equal(
    [anon.identity('alt'), anon.saved('alt'), anon.store().meta('kept-1')],
    ['alt', 'alt-2', null],
    'it learns its owner for the same token, so its renewal is not another login',
  );

  t.section('a foreign login that expires earlier');
  const early = new Pc(t, 'cl-earlier').two();
  early.prepare();
  early.signIn('alt', 'third', 'third', 0);
  early.share().takeBack(early.data());
  t.equal(
    [early.saved('alt'), early.saved('kept-1')],
    ['alt-1', 'third-0'],
    'it is a login of its own, and the saved one stays',
  );
}

function mainLogin(t: Harness): void {
  t.section('both pairs renewed before any pass');
  const pair = new Pc(t, 'cl-pairs').two();
  pair.prepare();
  pair.state = 'running';
  pair.login('main', 2);
  pair.renew('alt', 'alt', 2);
  pair.share().takeBack(pair.data());
  t.equal(
    [pair.saved('main'), pair.saved('alt'), pair.store().meta('kept-1')],
    ['main-2', 'alt-2', null],
    'each is saved under its own name, without anybody naming them',
  );

  t.section('/login as another saved account while one without identity is in use');
  const none = new Pc(t, 'cl-none-id');
  none.login('home', 1);
  none.store().save(none.data(), 'home', null);
  none.login('anon', 1);
  t.writeJson(path.join(none.claude(), '.claude.json'), {});
  none.store().save(none.data(), 'anon', null);
  none.prepare();
  none.login('home', 2);
  none.share().takeBack(none.data());
  t.equal(
    [none.saved('anon'), none.identity('anon'), none.saved('home'), none.saved('kept-1')],
    ['anon-1', null, 'home-1', 'home-2'],
    'it keeps its token and takes no identity; the new one is kept beside the login that is whole in its own folder',
  );

  t.section('the main login');
  const sw = new Pc(t, 'cl-switch').two();
  sw.prepare();
  sw.login('main', 5);
  sw.share().takeBackAll(sw.data());
  sw.store().activate(sw.data(), 'alt');
  // Broken off here: the main file holds alt, main's folder has not been written.
  t.equal(
    [sw.main(), sw.saved('main'), sw.live('main')],
    ['alt-1', 'main-5', null],
    'a switch cut off after the main file: the outgoing login is already saved',
  );
  const switched = sw.share().refresh(sw.data());
  t.equal(
    [switched?.active, sw.live('main'), sw.main()],
    ['alt', 'main-5', 'alt-1'],
    'and the next pass lays it in its folder',
  );

  sw.login('newcomer', 2);
  sw.share().takeBack(sw.data());
  t.equal(
    [sw.store().activeFor(sw.data()), sw.saved('kept-1'), sw.saved('alt')],
    ['kept-1', 'newcomer-2', 'alt-1'],
    '/login as someone new in the main Claude is kept, not stored over the active one',
  );
  sw.share().takeBackAll();
  sw.store().remove('kept-1');
  sw.share().takeBack(sw.data());
  t.equal(
    [sw.store().meta('kept-1'), sw.main()],
    [null, 'newcomer-2'],
    'a removed active login is not saved again, and the sandbox stays signed in',
  );

  sw.store().activate(sw.data(), 'alt');
  sw.share().takeBack(sw.data());
  t.write(path.join(sw.claude(), '.credentials.json'), BLANK);
  sw.prepare();
  t.equal(sw.main(), '', 'a main login that has ended is not filled with the ended token again');
  sw.login('alt', 7);
  sw.store().save(sw.data(), 'alt', null);
  t.write(path.join(sw.claude(), '.credentials.json'), BLANK);
  sw.prepare();
  t.equal(sw.main(), 'alt-7', 'one saved since then is put in');
  t.writeJson(path.join(sw.claude(), '.credentials.json'), credentials('someone', 0));
  t.writeJson(path.join(sw.claude(), '.claude.json'), {});
  sw.prepare();
  t.equal(sw.main(), 'someone-0', 'a main login that cannot be told apart is never written over');

  t.section('a login that has ended, in its own folder');
  const ended = new Pc(t, 'cl-ended').two();
  ended.prepare();
  const own = path.join(ended.folder('alt'), '.credentials.json');
  t.write(own, BLANK);
  ended.prepare();
  t.equal(ended.live('alt'), '', 'the ended token is not put back');
  ended.login('alt', 3, 'b'); // signed in again in another data set, and saved there
  fs.mkdirSync(ended.data('b'), { recursive: true });
  ended.store().save(ended.data('b'), 'alt', null);
  ended.prepare();
  t.equal(ended.live('alt'), 'alt-3', 'a newer saved one is');
  fs.rmSync(path.join(ended.data(), 'state'), { recursive: true });
  ended.prepare();
  t.equal(ended.live('alt'), 'alt-3', 'and after the data was reset the saved one is laid again');

  t.section('a main login that is half written');
  const half = new Pc(t, 'cl-half').two();
  half.prepare();
  half.state = 'running';
  const mainFile = path.join(half.claude(), '.credentials.json');
  t.write(mainFile, '{"claudeAiOauth":{"refreshTo');
  half.prepare();
  t.equal(
    [half.saved('main'), half.store().activeFor(half.data()), half.store().meta('kept-1')],
    ['main-1', 'main', null],
    'it is neither a new login nor a blank one',
  );
  t.equal(fs.readFileSync(mainFile, 'utf8'), '{"claudeAiOauth":{"refreshTo', 'and is left as it is');
  half.login('main', 2);
  half.share().takeBack(half.data());
  t.equal(half.saved('main'), 'main-2', 'the next round reads it');

  t.section('the first launch after the update');
  const up = new Pc(t, 'cl-first').two();
  up.login('main', 5); // renewed since it was saved; no tab has ever existed
  const started = up.prepare();
  t.equal(
    [up.saved('main'), up.main(), started?.active],
    ['main-5', 'main-5', 'main'],
    'the main state file says whose it is',
  );

  t.section('off, renewed, on again');
  const again = new Pc(t, 'cl-off-on').two();
  again.prepare();
  again.prepare('a', false);
  again.login('main', 5);
  again.prepare();
  t.equal(again.saved('main'), 'main-5', 'what was renewed while the setting was off is taken back');

  t.section('off, or nothing saved: the main login is not touched');
  const no = new Pc(t, 'cl-no').two();
  no.prepare('a', false);
  no.login('newcomer', 2);
  no.share().takeBack(no.data());
  t.equal([no.store().meta('kept-1'), no.store().activeFor(no.data())], [null, 'main'], 'off: nothing is kept aside');
  const empty = new Pc(t, 'cl-none');
  empty.prepare();
  empty.login('newcomer', 2);
  empty.share().takeBack(empty.data());
  t.equal(empty.store().meta('kept-1'), null, 'nothing saved: the same');

  t.section('a held main login does not hold up the rest');
  const stuck = new Pc(t, 'cl-stuck').two();
  stuck.prepare();
  stuck.state = 'running';
  stuck.put(path.join(stuck.claude(), '.claude.json'), {});
  stuck.put(path.join(stuck.claude(), '.credentials.json'), credentials('xeno', 9));
  stuck.store().rename('alt', 'spare');
  stuck.share().renamed('alt', 'spare');
  const changed = stuck.share().refresh(stuck.data());
  t.equal(
    [changed?.logins.map((l) => l.name), changed?.active, stuck.main()],
    [['main', 'spare'], 'main', 'xeno-9'],
    'the change goes out; the active login stays named and is not overwritten',
  );
}

function changes(t: Harness): void {
  t.section('a store that cannot save');
  const broken = new Pc(t, 'cl-broken').two();
  broken.prepare();
  broken.renew('alt', 'alt', 7);
  broken.login('main', 7);
  const secrets = SecretStore.memory();
  secrets.sealJson = () => {
    throw new Error('made-up failure holding alt-7');
  };
  const failed = broken.share(broken.store(secrets)).prepare(broken.data(), true, () => false);
  t.equal(
    [broken.live('alt'), broken.main(), broken.saved('alt'), folders(failed.payload)],
    ['alt-7', 'main-7', 'alt-1', ['alt>alt', 'main>main']],
    'what cannot be saved is left where it is, and stays listed so the sandbox keeps it',
  );
  broken.clock += 11 * 60 * 1000;
  const told = broken
    .share(broken.store(secrets))
    .prepare(broken.data(), true, () => false)
    .notes.join();
  t.check(told.includes('"alt"') && !told.includes('alt-7'), 'the note names the login, never a token', told);
  const off = broken.share(broken.store(secrets)).prepare(broken.data(), false, () => false);
  t.equal(
    [off.payload?.logins, broken.live('alt')],
    [[], 'alt-7'],
    'off: the sandbox is still told to clear, and the unsaved login stays on disk',
  );
  const cleared = broken.prepare('a', false);
  t.equal(
    [cleared?.logins.length, broken.live('alt'), broken.saved('alt')],
    [0, null, 'alt-7'],
    'off: taken back first, then the folders are cleared',
  );

  t.section('two data sets, one login twice, rename and remove');
  const two = new Pc(t, 'cl-two').two();
  two.login('alt', 1);
  two.store().save(two.data(), 'alt-again', null);
  two.store().activate(two.data(), 'main');
  two.prepare('a');
  const b = two.prepare('b');
  t.equal(
    folders(b),
    ['alt>alt', 'alt-again>alt', 'main>main'],
    'two names of one login (an equal refresh token) share a folder',
  );
  two.renew('alt', 'alt', 3, 'a');
  two.prepare('b');
  t.equal([two.live('alt', 'b'), two.saved('alt-again')], ['alt-3', 'alt-3'], 'a second data set gets the renewal');
  const held = two.share().prepare(two.data('b'), true, (set) => set === 'a');
  t.equal(folders(held.payload), [], 'logins a running sandbox of another data set holds are left out');
  t.check(
    held.notes.some((n) => n.includes('in use by sandbox a')),
    'and it says which sandbox has them',
    held.notes.join('\n'),
  );

  two.prepare('b');
  two.store().rename('alt', 'work');
  two.share().renamed('alt', 'work');
  const renamed = two.prepare('a');
  t.equal(folders(renamed), ['alt-again>alt', 'main>main', 'work>alt'], 'a rename keeps the folder');
  two.store().remove('work');
  two.share().removed('work');
  t.equal(two.live('alt', 'a'), 'alt-3', 'a folder another name uses keeps its file');
  two.store().remove('alt-again');
  two.share().removed('alt-again');
  const stateFile = path.join(two.folder('alt', 'a'), '.claude.json');
  t.equal(
    [two.live('alt', 'a'), two.live('alt', 'b'), fs.existsSync(stateFile)],
    [null, null, true],
    'removed: its token goes in every data set; the state file an open tab uses stays',
  );
  two.prepare('a');
  t.equal(fs.existsSync(stateFile), false, 'until the next launch');

  t.section('a rename cut off half way');
  const cut = new Pc(t, 'cl-cut').two();
  cut.prepare();
  cut.share().renaming('alt', 'spare');
  cut.renew('alt', 'alt', 2);
  cut.share().takeBack(cut.data());
  t.equal(cut.saved('alt'), 'alt-2', 'before the store renamed: a renewal goes to the old name');
  cut.store().rename('alt', 'spare');
  // Cut off here: the record was not told that the rename happened.
  cut.renew('alt', 'alt', 3);
  cut.share().takeBack(cut.data());
  const later = cut.prepare();
  t.equal(
    [cut.saved('spare'), folders(later), cut.live('alt')],
    ['alt-3', ['main>main', 'spare>alt'], 'alt-3'],
    'after it: the renewal goes to the new name, which keeps the folder',
  );

  t.section('saving a name again');
  const save = new Pc(t, 'cl-again').two();
  save.prepare();
  save.renew('alt', 'alt', 5);
  save.login('alt', 2);
  save.service().save('alt', false);
  t.equal(
    [save.live('alt'), save.saved('alt')],
    ['alt-5', 'alt-5'],
    'the same account: a newer renewal in its folder stays and comes back',
  );
  const fresh = new Pc(t, 'cl-again-other').two();
  fresh.prepare();
  fresh.signIn('alt', null, 'alt', 5); // nothing says whose, so nothing can take it back
  fresh.login('other', 3);
  fresh.service().save('alt', false);
  t.equal(
    [fresh.live('alt'), fresh.saved('alt')],
    ['alt-5', 'other-3'],
    'another account under the name: the unsaved login stays on disk',
  );

  t.section('a login that waits too long is told once');
  const slow = new Pc(t, 'cl-slow').two();
  slow.prepare();
  slow.signIn('alt', null, 'alt', 2);
  slow.store().setDefault('main');
  const atOnce = slow.launch().notes.join();
  slow.clock += 11 * 60 * 1000;
  const onTime = slow.launch().notes.join();
  const later2 = slow.launch().notes.join();
  t.equal(
    [
      atOnce.includes('sandbox account'),
      onTime.includes('sandbox account save alt'),
      later2.includes('sandbox account'),
    ],
    [false, true, false],
    'not at once, then once, with what to do',
  );
  slow.login('alt', 3);
  slow.store().save(slow.data(), 'alt', null);
  const saved = slow.prepare();
  t.equal(
    [slow.saved('alt'), slow.live('alt'), folders(saved)],
    ['alt-3', 'alt-2', ['alt>alt-2', 'main>main']],
    'saving it again gives the name a new folder; the unmatched file stays',
  );
}

function hostile(t: Harness): void {
  t.section('only the PC deletes a folder, and never one with an unsaved login');
  const gone = new Pc(t, 'cl-gone').two();
  gone.login('code', 1);
  gone.store().save(gone.data(), 'code', null);
  const listed = gone.prepare();
  t.equal(
    [listed?.logins.map((l) => l.name), listed?.removed],
    [['alt', 'main'], []],
    'a login with a reserved name has no command, and is not called removed',
  );
  gone.state = 'running';
  gone.signIn('alt', null, 'alt', 2);
  gone.share().takeBack(gone.data());
  gone.store().remove('alt');
  gone.share().removed('alt');
  const without = gone.share().refresh(gone.data());
  t.equal(
    [without?.logins.map((l) => l.name), without?.removed, gone.live('alt')],
    [['main'], [], 'alt-2'],
    'removed with an unsaved login: the command goes; its folder is not called removed',
  );
  gone.state = 'stopped';
  gone.launch();
  gone.clock += 11 * 60 * 1000;
  t.equal(gone.launch().notes.join().includes('not saved on this PC'), false, 'and it is not waited for');
  gone.state = 'running';
  gone.signIn('alt', 'alt', 'alt', 2);
  gone.share().takeBack(gone.data());
  const back = gone.share().refresh(gone.data());
  t.equal(
    [gone.saved('kept-1'), back?.logins.map((l) => l.folder).includes('alt'), back?.removed],
    ['alt-2', true, []],
    'and is kept once its owner is known; the folder in use is not called removed',
  );

  t.section('a hostile sandbox');
  const bad = new Pc(t, 'cl-hostile').two();
  bad.prepare();
  bad.renew('alt', 'alt', 2);
  t.writeJson(path.join(bad.folder('alt'), '.claude.json'), {
    oauthAccount: { ...whose('third'), pad: 'x'.repeat(300000) },
  });
  bad.share().takeBack(bad.data());
  t.equal([bad.saved('alt'), bad.live('alt')], ['alt-1', 'alt-2'], 'a padded login never replaces a readable one');
  for (let n = 0; n < MAX_KEPT + 4; n++) {
    bad.signIn('alt', 'fake' + n, 'fake' + n, n + 10);
    bad.share().takeBack(bad.data());
  }
  const kept = fs.readdirSync(path.join(bad.storage, 'accounts')).filter((n) => n.startsWith('kept-'));
  t.equal(
    [kept.length, bad.saved('kept-1'), bad.live('alt')],
    [MAX_KEPT, 'fake0-10', 'fake' + (MAX_KEPT + 3) + '-' + (MAX_KEPT + 13)],
    'made-up identities stop at the limit; none kept is dropped, the newest stays in its file',
  );

  t.section('folder names are never used twice');
  const names = new Pc(t, 'cl-names').two();
  fs.mkdirSync(names.data(), { recursive: true });
  const real = (): ClaudeLoginShare => new ClaudeLoginShare(names.storage, names.store(), () => 'stopped');
  const folderOf = (): string =>
    real()
      .prepare(names.data(), true, () => false)
      .payload!.logins.find((l) => l.name === 'alt')!.folder;
  const one = folderOf();
  t.equal(folderOf(), one, 'a name keeps its folder');
  names.store().remove('alt');
  real().removed('alt');
  names.login('other', 1);
  names.store().save(names.data(), 'alt', null);
  t.check(folderOf() !== one, 'another account under the same name gets another folder', one);

  t.section('a pass with nothing changed opens nothing');
  const idle = new Pc(t, 'cl-idle').two();
  idle.prepare();
  idle.state = 'running';
  idle.signIn('alt', null, 'alt', 2); // a held login makes the watcher look again every time
  let opens = 0;
  const counting = SecretStore.memory();
  const open = counting.openJson.bind(counting);
  counting.openJson = (sealed) => {
    opens++;
    return open(sealed);
  };
  idle.share(idle.store(counting)).refresh(idle.data());
  opens = 0;
  idle.share(idle.store(counting)).refresh(idle.data());
  idle.share(idle.store(counting)).refresh(idle.data());
  t.equal(opens, 0, 'no login is decrypted again');

  t.section('a pass that changes nothing writes nothing');
  const calm = new Pc(t, 'cl-calm').two();
  calm.prepare();
  calm.state = 'running';
  calm.signIn('alt', null, 'alt', 2);
  calm.share().refresh(calm.data());
  const record = path.join(calm.storage, 'accounts', 'claude-logins', 'a.json');
  const then = new Date(2000, 0);
  fs.utimesSync(record, then, then);
  calm.share().refresh(calm.data());
  t.equal(fs.statSync(record).mtime.getFullYear(), 2000, 'the record is left alone');
}

async function launches(t: Harness): Promise<void> {
  t.section('a /login in the main session stays at the next launch');
  const own = new Pc(t, 'cl-follow').two();
  own.store().setDefault('main');
  own.prepare();
  own.login('xeno', 9);
  own.share().takeBack(own.data());
  t.equal(
    [await own.service().ensure('claude', null), own.main(), own.saved('main'), own.saved('kept-1')],
    ['kept-1', 'xeno-9', 'main-1', 'xeno-9'],
    'it is the active login, kept under a name, and the one before stays saved',
  );
  own.store().remove('kept-1');
  t.equal(await own.service().ensure('claude', null), 'main', 'once you remove it, the launch uses the default again');
  own.store().setDefault('alt');
  t.equal(
    [await own.service().ensure('claude', null), own.main()],
    ['alt', 'alt-1'],
    'a new default is what the next launch uses',
  );

  t.section('an unproven main login at the next launches');
  const open = new Pc(t, 'cl-unproven').two();
  open.store().setDefault('main');
  open.prepare();
  t.writeJson(path.join(open.claude(), '.claude.json'), {});
  t.writeJson(path.join(open.claude(), '.credentials.json'), credentials('xeno', 9));
  open.prepare();
  t.equal(
    [await open.service().ensure('claude', null), open.main()],
    ['main', 'xeno-9'],
    'it is left in place while nothing else is chosen',
  );
  open.store().setDefault('alt');
  t.equal(
    [await open.service().ensure('claude', null), open.main(), open.saved('kept-1'), open.saved('main')],
    ['alt', 'alt-1', 'xeno-9', 'main-1'],
    'a switch keeps it under a name of its own',
  );
}

function lists(t: Harness): void {
  t.section('telling a running sandbox');
  const run = new Pc(t, 'cl-run').two();
  run.store().saveApiKey(run.data(), 'key', 'sk-ant-api03-' + 'k'.repeat(40));
  run.prepare();
  run.state = 'running';
  const share = run.share();
  share.talks = () => true;
  const dir = new RunDir(run.data());
  const requests = (): string[] => fs.readdirSync(dir.requestsDir);
  const rename = (from: string, to: string): string | null => {
    run.store().rename(from, to);
    share.renamed(from, to);
    return shareClaudeLogins(run.data(), share);
  };
  /** The guest reads the request and answers it (null: it only reads it). */
  const guest = (ok: boolean | null): void => {
    const id = requests()[0]!.replace('.json', '');
    fs.rmSync(dir.requestFile(id));
    if (ok !== null) t.writeJson(dir.responseFile(id), { id, ok, message: '', finishedAt: new Date().toISOString() });
  };
  t.equal(rename('alt', 'spare'), null, 'a change is sent without a note');
  const sent = requests().map((f) => fs.readFileSync(path.join(dir.requestsDir, f), 'utf8'));
  const plain = sent.join() + fs.readFileSync(path.join(run.storage, 'accounts', 'claude-logins', 'a.json'), 'utf8');
  t.check(
    sent.length === 1 && sent[0]!.includes('claude-logins') && !/sk-ant|main-1|alt-1/.test(plain),
    'no token or key in the record or the request',
    plain,
  );
  const secretDir = path.join(run.data(), 'secrets');
  t.check(
    fs.readdirSync(secretDir).some((f) => fs.readFileSync(path.join(secretDir, f), 'utf8').includes('claude-spare')),
    'the new list travels in the one-shot secrets file',
  );

  rename('spare', 'other');
  t.equal(requests().length, 1, 'no second list while one is out and unread');
  guest(true);
  shareClaudeLogins(run.data(), share);
  t.equal(requests().length, 1, 'answered: the change that waited goes out');
  guest(false);
  const note = shareClaudeLogins(run.data(), share);
  t.equal([requests().length, note?.includes('did not take over')], [1, true], 'refused: said, and sent again');
  guest(null);
  shareClaudeLogins(run.data(), share);
  t.equal(requests().length, 1, 'read and never answered: sent again');
  guest(true);
  shareClaudeLogins(run.data(), share);
  t.equal(requests(), [], 'taken over: nothing more is sent');
}

async function switches(t: Harness): Promise<void> {
  /** A PC whose sandbox runs, with a claude-<name> tab that may be on the main folder. */
  const tabbed = (
    name: string,
    answerMs = 30_000,
  ): { pc: Pc; share: ClaudeLoginShare; dir: RunDir; change: () => unknown } => {
    const pc = new Pc(t, name).two();
    pc.prepare();
    pc.state = 'running';
    t.writeJson(path.join(pc.data(), 'state', 'claude-logins', 'main-tab.json'), {});
    const share = pc.share(pc.store(), answerMs);
    share.talks = () => true;
    return { pc, share, dir: new RunDir(pc.data()), change: () => pc.store().activate(pc.data(), 'alt') };
  };
  const snapshot = (pc: Pc): string =>
    ['.credentials.json', '.claude.json'].map((f) => fs.readFileSync(path.join(pc.claude(), f), 'utf8')).join();
  const request = async (dir: RunDir): Promise<string> =>
    (await t.waitFor(() => fs.existsSync(dir.requestsDir) && fs.readdirSync(dir.requestsDir)[0]))!.replace('.json', '');
  const answer = (dir: RunDir, id: string, ok: boolean): void => {
    fs.rmSync(dir.requestFile(id), { force: true });
    t.writeJson(dir.responseFile(id), { id, ok, message: '', finishedAt: new Date().toISOString() });
  };

  t.section('a switch the sandbox does not let go for');
  for (const [name, ok] of [
    ['cl-silent', null],
    ['cl-refused', false],
  ] as const) {
    const { pc, share, dir, change } = tabbed(name, ok === null ? 300 : 30_000);
    const before = snapshot(pc);
    const failed = t.throws(
      () => share.switching(pc.data(), 'alt', () => share.takeBackAll(pc.data()), change),
      'did not let go',
      ok === null ? 'no answer: the switch fails' : 'refused: the switch fails',
    );
    if (ok !== null) answer(dir, await request(dir), ok);
    await failed;
    t.equal(
      [snapshot(pc) === before, pc.store().activeFor(pc.data()), share.busy(pc.data())],
      [true, 'main', false],
      'and not a byte of the main login changed',
    );
  }

  t.section('a switch with a tab on the main folder');
  const { pc, share, dir, change } = tabbed('cl-release');
  const done = share.switching(pc.data(), 'alt', () => share.takeBackAll(pc.data()), change);
  const id = await request(dir);
  const released = JSON.parse(fs.readFileSync(dir.secretFile(id), 'utf8')) as { claudeLogins: ClaudeLogins };
  t.equal(
    [
      released.claudeLogins.active,
      pc.main(),
      pc.live('main'),
      shareClaudeLogins(pc.data(), share),
      share.busy(pc.data()),
    ],
    [null, 'main-1', null, null, true],
    'first the tab is asked off the main folder: nothing else is written or sent while it answers',
  );
  t.equal(fs.readdirSync(dir.requestsDir).length, 1, 'no other list goes out during the switch');
  answer(dir, id, true);
  await done;
  t.equal(
    [pc.main(), pc.store().activeFor(pc.data()), share.busy(pc.data())],
    ['alt-1', 'alt', false],
    'then switched',
  );

  t.section('a switch that needs no answer');
  for (const [name, prepare] of [
    ['cl-no-tab', (p: Pc) => fs.rmSync(path.join(p.data(), 'state', 'claude-logins', 'main-tab.json'))],
    ['cl-other-launch', () => undefined],
  ] as const) {
    const plain = tabbed(name);
    prepare(plain.pc);
    const quiet = name === 'cl-no-tab' ? plain.share : plain.pc.share(); // the real talks(): no such launch
    await quiet.switching(plain.pc.data(), 'alt', () => quiet.takeBackAll(plain.pc.data()), plain.change);
    t.equal(
      [plain.pc.main(), fs.existsSync(plain.dir.requestsDir)],
      ['alt-1', false],
      name === 'cl-no-tab' ? 'no tab on the main folder: switched, nothing asked' : 'an older sandbox: the same',
    );
  }

  t.section('a switch while a login is being renewed');
  const busy = new Pc(t, 'cl-busy').two();
  busy.prepare();
  busy.state = 'running';
  const own = busy.share();
  t.writeJson(path.join(busy.folder('alt'), '.credentials.json'), credentials('alt', 2));
  await own.switching(
    busy.data(),
    'alt',
    () => own.takeBackAll(busy.data()),
    () => busy.store().activate(busy.data(), 'alt'),
  );
  t.equal([busy.saved('alt'), busy.main()], ['alt-2', 'alt-2'], 'it waits until the pair is settled, then takes it');
}

async function guarded(t: Harness): Promise<void> {
  /** A running PC whose main login was "main" and was just switched to "alt"; "main" is in its own folder. */
  const switched = (name: string): Pc => {
    const pc = new Pc(t, name).two();
    pc.prepare();
    pc.store().activate(pc.data(), 'alt');
    pc.share().refresh(pc.data());
    pc.state = 'running';
    return pc;
  };
  const owner = (pc: Pc): unknown =>
    (JSON.parse(fs.readFileSync(path.join(pc.claude(), '.claude.json'), 'utf8')) as { oauthAccount?: unknown })
      .oauthAccount;

  t.section('a late owner beside the token of another login');
  const late = switched('cl-late');
  late.put(path.join(late.claude(), '.claude.json'), { oauthAccount: whose('main') });
  late.put(path.join(late.claude(), '.credentials.json'), credentials('alt', 1)); // settled, like the state file
  late.share().takeBack(late.data());
  t.equal([owner(late), late.saved('main'), late.saved('alt')], [whose('alt'), 'main-1', 'alt-1'], 'it is put right');
  late.put(path.join(late.claude(), '.claude.json'), { oauthAccount: whose('main') });
  late.put(path.join(late.claude(), '.credentials.json'), credentials('alt', 2));
  late.share().takeBack(late.data());
  t.equal(
    [late.saved('main'), late.saved('kept-1'), late.main()],
    ['main-1', 'alt-2', 'alt-2'],
    'a renewal under the wrong name does not replace that login: both are kept',
  );

  t.section('a switch while a renewal holds the lock');
  const locked = new Pc(t, 'cl-lock').two();
  locked.prepare();
  locked.state = 'running';
  const lock = path.join(locked.claude(), '.oauth_refresh.lock');
  fs.mkdirSync(lock);
  const share = locked.share();
  const change = (): unknown => locked.store().activate(locked.data(), 'alt');
  const go = (): Promise<unknown> => share.switching(locked.data(), 'alt', () => share.takeBackAll(), change);
  await t.throws(go, 'being renewed', 'it waits, then gives up');
  t.equal(
    [locked.main(), locked.store().activeFor(locked.data()), fs.existsSync(lock)],
    ['main-1', 'main', true],
    "with nothing switched, and the other one's lock left alone",
  );

  t.section('two switches together');
  const renewed = path.join(locked.folder('alt'), '.credentials.json');
  t.writeJson(renewed, credentials('alt', 2)); // too new to be read at the first look
  const first = go();
  await t.throws(go, 'Another command is switching', 'the second is refused');
  const then = new Date(Date.now() - 20_000);
  fs.utimesSync(renewed, then, then); // settled by the time the lock is free
  fs.rmdirSync(lock);
  await first;
  t.equal(
    [locked.main(), locked.saved('alt'), fs.existsSync(lock)],
    ['alt-2', 'alt-2', false],
    'the first one takes what was renewed before it switches, and lets the lock go',
  );
}

/** "main" is in use; in the tab of "alt" you sign in to "main", then to "alt" again, or the tab just renews. */
function signedInElsewhere(t: Harness): void {
  for (const after of ['alt', 'main']) {
    t.section('/login as the account in use in the tab of another, then ' + (after === 'alt' ? 'back' : 'a renewal'));
    const pc = new Pc(t, 'cl-else-' + after).two();
    pc.fresh = true; // a folder the record forgot must not come back by its name
    pc.prepare();
    pc.state = 'running';

    pc.signIn('alt', 'main', 'main', 10);
    pc.share().refresh(pc.data());
    pc.signIn('alt', after, after, 20);
    pc.share().refresh(pc.data());
    t.equal(pc.saved(after), after + '-20', 'what is signed in to or renewed there later is saved');
    pc.state = 'stopped';
    pc.share().takeBack(pc.data());
    pc.prepare();
    t.equal(pc.main(), after === 'main' ? 'main-20' : 'main-10', 'the next launch gives main no used-up token');
  }
}

function pcLogin(t: Harness): void {
  t.section("this PC's login, copied into an empty sandbox");
  const pc = new Pc(t, 'cl-copy');
  fs.mkdirSync(pc.data(), { recursive: true });
  const here = path.join(pc.storage, 'pc.claude.json');
  const state = path.join(pc.claude(), '.claude.json');
  const named = (): unknown => (JSON.parse(fs.readFileSync(state, 'utf8')) as Record<string, unknown>)['oauthAccount'];
  t.writeJson(here, { oauthAccount: whose('pc') });
  t.equal([ownPcLogin(pc.data(), here), named()], [true, whose('pc')], "the state file names this PC's account");
  t.writeJson(state, { oauthAccount: whose('before'), kept: 1 });
  t.writeJson(here, {});
  t.equal([ownPcLogin(pc.data(), here), named()], [true, undefined], 'and nobody when that is not known');
  t.write(state, '{ not json');
  t.equal(ownPcLogin(pc.data(), here), false, 'a state file that cannot be read: the login is not handed over');
}
