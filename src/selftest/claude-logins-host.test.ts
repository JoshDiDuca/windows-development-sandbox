// Saved Claude logins, the PC's side: what a launch hands over, what comes back, and that no switch, launch or change
// that breaks off half way leaves a login without one good copy. Made-up tokens, temp folders only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AccountsService } from '../cli/services/index.js';
import { DEFAULTS } from '../core/config/index.js';
import { ClaudeLoginShare, shareClaudeLogins, type ClaudeLoginsDelivery } from '../host/accounts/index.js';
import { AccountStore, MAX_KEPT, provePcLogin } from '../host/profile/index.js';
import { SecretStore } from '../host/secrets/index.js';
import type { SandboxState } from '../host/sandbox/index.js';
import { ClaudeLoginOwnerSchema, type ClaudeLogins } from '../shared/accounts/index.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

/** A PC with saved logins and data sets, as the share sees it. */
class Pc {
  readonly storage: string;
  state: SandboxState = 'stopped';
  clock = 1000;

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
  share(store = this.store()): ClaudeLoginShare {
    // Plain folder names, to read them here; the real ones are tested below.
    return new ClaudeLoginShare(
      this.storage,
      store,
      () => this.state,
      (base, taken) => {
        let folder = base;
        for (let n = 2; taken.has(folder); n++) folder = base + '-' + n;
        return folder;
      },
      () => this.clock,
    );
  }
  prepare(set = 'a', enabled = true): ClaudeLogins | null {
    return this.launch(set, enabled).payload;
  }
  launch(set = 'a', enabled = true): ClaudeLoginsDelivery {
    fs.mkdirSync(this.data(set), { recursive: true });
    return this.share().prepare(this.data(set), enabled, () => false);
  }

  /** The main Claude of a data set, signed in as `who` with the n-th tokens (a later n is a later expiry). */
  login(who: string, n: number, set = 'a'): void {
    this.t.writeJson(path.join(this.claude(set), '.credentials.json'), credentials(who, n));
    this.t.writeJson(path.join(this.claude(set), '.claude.json'), { oauthAccount: whose(who) });
  }
  /** A claude-<name> tab: its login renewed (or signed in again) in its folder. `said`: account.json is written. */
  renew(folder: string, who: string, n: number, said = true, set = 'a'): void {
    this.t.writeJson(path.join(this.folder(folder, set), '.credentials.json'), credentials(who, n));
    if (said)
      this.t.writeJson(path.join(this.folder(folder, set), 'account.json'), {
        refresh: crypto
          .createHash('sha256')
          .update(who + '-' + n)
          .digest('hex'),
        oauthAccount: whose(who),
      });
  }

  /** The sandbox's account.json for a login that is in the main file: written into a folder of this data set. */
  name(folder: string, who: string, n: number, set = 'a'): void {
    this.t.writeJson(path.join(this.folder(folder, set), 'account.json'), {
      refresh: crypto
        .createHash('sha256')
        .update(who + '-' + n)
        .digest('hex'),
      oauthAccount: whose(who),
    });
  }

  saved(name: string): string | null {
    return token(this.store().read(name)?.credentials);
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
}

const credentials = (who: string, n: number): object => ({
  claudeAiOauth: { refreshToken: who + '-' + n, expiresAt: n },
});
const whose = (who: string): object => ({ accountUuid: who, emailAddress: who + '@x.test' });
const token = (c: unknown): string | null =>
  (c as { claudeAiOauth?: { refreshToken?: string } } | null | undefined)?.claudeAiOauth?.refreshToken ?? null;
const tokenIn = (file: string): string | null =>
  fs.existsSync(file) ? token(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
const folders = (p: ClaudeLogins | null): string[] => (p?.logins ?? []).map((l) => l.name + '>' + l.folder);

export const claudeLoginsHostSuite: Suite = {
  name: 'claude-logins-host',
  title: 'saved Claude logins on the PC: delivery, take-back, and nothing lost when a step breaks off',
  run: async (t) => {
    t.section('delivery and take-back');
    const pc = new Pc(t, 'cl-pc').two();
    const first = pc.prepare();
    t.equal(
      [folders(first), first?.active, pc.live('alt'), pc.live('main')],
      [['alt>alt', 'main>main'], 'main', 'alt-1', null],
      'every saved login gets a folder; the active one only in the main file',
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
      '{"claudeAiOauth":{"refreshToken":"no-expiry"}}',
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

    t.section('whose a renewed login is');
    pc.state = 'running';
    pc.renew('alt', 'alt', 3, false);
    pc.share().refresh(pc.data());
    t.equal(
      [pc.saved('alt'), pc.live('alt')],
      ['alt-2', 'alt-3'],
      'while the sandbox runs, a login nobody has named waits: not saved, not written over',
    );
    t.equal(pc.store().meta('kept-1'), null, 'and waiting adds no spare login');
    pc.renew('alt', 'alt', 3);
    pc.share().takeBack(pc.data());
    t.equal(
      [pc.saved('alt'), pc.store().meta('kept-1')],
      ['alt-3', null],
      'once named it is taken, and an ordinary renewal adds no spare login',
    );
    pc.renew('alt', 'alt', 4, false);
    pc.state = 'stopped';
    pc.share().takeBack(pc.data());
    t.equal(
      [pc.saved('alt'), pc.live('alt'), pc.store().meta('kept-1')],
      ['alt-3', 'alt-4', null],
      'nor is it taken once the sandbox has stopped: it stays where it is',
    );

    // /login as someone else in the claude-alt tab.
    pc.renew('alt', 'third', 9);
    const record = path.join(pc.storage, 'accounts', 'claude-logins', 'a.json');
    const before = fs.readFileSync(record, 'utf8');
    pc.share().takeBack(pc.data());
    // Broken off between keeping it and writing the record: the next pass finds the same record.
    fs.writeFileSync(record, before);
    pc.share().takeBack(pc.data());
    t.equal(
      [pc.saved('alt'), pc.saved('kept-1'), pc.store().meta('kept-2')],
      ['alt-3', 'third-9', null],
      'a foreign login is kept under its own name, once, and the old one stays',
    );
    const split = pc.prepare();
    t.equal(
      [folders(split), pc.live('alt-2'), pc.live('alt')],
      [['alt>alt-2', 'kept-1>alt', 'main>main'], 'alt-3', 'third-9'],
      'the folder is now its, and the old name gets a new one',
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
    sw.name('main', 'newcomer', 2);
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
    t.write(path.join(sw.claude(), '.credentials.json'), '{"claudeAiOauth":{"refreshToken":"","accessToken":""}}');
    sw.prepare();
    t.equal(sw.main(), 'alt-1', 'a blanked main login gets the saved one at the next launch');
    t.writeJson(path.join(sw.claude(), '.credentials.json'), credentials('someone', 0));
    t.writeJson(path.join(sw.claude(), '.claude.json'), {});
    sw.prepare();
    t.equal(sw.main(), 'someone-0', 'a main login that cannot be told apart is never written over');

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
    two.renew('alt', 'alt', 3, true, 'a');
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
    t.equal([two.live('alt', 'a'), two.live('alt', 'b')], [null, null], 'removed: its file goes in every data set');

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

    t.section('the sandbox crashes before a renewed login is named');
    const crash = new Pc(t, 'cl-crash').two();
    crash.prepare();
    crash.state = 'running';
    crash.renew('alt', 'alt', 2, false);
    crash.share().refresh(crash.data());
    crash.state = 'stopped';
    const next = crash.prepare();
    t.equal(
      [crash.saved('alt'), crash.live('alt'), folders(next)],
      ['alt-1', 'alt-2', ['alt>alt', 'main>main']],
      'the next launch leaves it where it is, unsaved but whole',
    );
    crash.name('alt', 'alt', 2);
    crash.share().takeBack(crash.data());
    t.equal(crash.saved('alt'), 'alt-2', 'and takes it once the sandbox names it');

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
    half.name('main', 'main', 2);
    half.share().takeBack(half.data());
    t.equal(half.saved('main'), 'main-2', 'the next round reads it');

    t.section('saving a name again');
    const again = new Pc(t, 'cl-again').two();
    again.prepare();
    const service = new AccountsService({
      storageRoot: again.storage,
      dataPath: again.data(),
      loaded: { config: structuredClone(DEFAULTS), configPath: null, base: t.temp },
    });
    again.renew('alt', 'alt', 5);
    again.login('alt', 2);
    service.save('alt', false);
    t.equal(
      [again.live('alt'), again.saved('alt')],
      ['alt-5', 'alt-5'],
      'the same account: a newer renewal in its folder stays and comes back',
    );
    const fresh = new Pc(t, 'cl-again-other').two();
    fresh.prepare();
    fresh.renew('alt', 'alt', 5, false); // nobody has named it, so nothing can take it back
    fresh.login('other', 3);
    new AccountsService({
      storageRoot: fresh.storage,
      dataPath: fresh.data(),
      loaded: { config: structuredClone(DEFAULTS), configPath: null, base: t.temp },
    }).save('alt', false);
    t.equal(
      [fresh.live('alt'), fresh.saved('alt')],
      ['alt-5', 'other-3'],
      'another account under the name: the unsaved login stays on disk',
    );

    t.section('a /login in a tab of the active login');
    const tab = new Pc(t, 'cl-tab').two();
    const payload = tab.prepare();
    t.equal(
      payload?.logins.map((l) => l.account?.accountUuid),
      ['alt', 'main'],
      'the sandbox is told whose each login is',
    );
    tab.state = 'running';
    // The tokens land in the main file; the state file there still names the old account.
    t.writeJson(path.join(tab.claude(), '.credentials.json'), credentials('xeno', 9));
    tab.share().takeBack(tab.data());
    t.equal(
      [tab.saved('main'), tab.main(), tab.share().refresh(tab.data())],
      ['main-1', 'xeno-9', null],
      'nothing names them: not saved over the active login, and the sandbox is told nothing new',
    );
    tab.store().activate(tab.data(), 'alt', tab.share().proof(tab.data()));
    t.equal(
      [tab.saved('main'), tab.saved('kept-1'), tab.main()],
      ['main-1', 'xeno-9', 'alt-1'],
      'a switch keeps them under a name of their own',
    );

    t.section('switching to a login whose folder holds another one');
    const to = new Pc(t, 'cl-to').two();
    to.prepare();
    to.state = 'running';
    to.renew('alt', 'third', 9, false);
    to.share().takeBack(to.data());
    to.store().activate(to.data(), 'alt', to.share().proof(to.data()));
    const early = to.share().refresh(to.data());
    t.equal(
      [early?.active, to.main(), to.live('alt'), to.saved('alt')],
      [null, 'alt-1', 'third-9', 'alt-1'],
      'the held folder is not sent as active',
    );
    to.name('alt', 'third', 9);
    const late = to.share().refresh(to.data());
    t.equal(
      [late?.active, to.saved('alt'), to.saved('kept-1'), to.live('alt')],
      ['alt-2', 'alt-1', 'third-9', 'third-9'],
      'once named, the other one has its own name and the switch is finished',
    );

    t.section('off, or nothing saved: the main login is not touched');
    const no = new Pc(t, 'cl-no').two();
    no.prepare('a', false);
    no.login('newcomer', 2);
    no.name('main', 'newcomer', 2);
    no.share().takeBack(no.data());
    t.equal(
      [no.store().meta('kept-1'), no.store().activeFor(no.data()), no.share().proof(no.data())],
      [null, 'main', undefined],
      'off: nothing is kept aside or switched',
    );
    const none = new Pc(t, 'cl-none');
    none.prepare();
    none.login('newcomer', 2);
    none.name('main', 'newcomer', 2);
    none.share().takeBack(none.data());
    t.equal(none.store().meta('kept-1'), null, 'nothing saved: the same');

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
    gone.renew('alt', 'alt', 2, false);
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
    gone.name('alt', 'alt', 2);
    gone.share().takeBack(gone.data());
    const back = gone.share().refresh(gone.data());
    t.equal(
      [gone.saved('kept-1'), back?.logins.map((l) => l.folder).includes('alt'), back?.removed],
      ['alt-2', true, []],
      'and is kept once it is named; the folder in use is not called removed',
    );

    t.section('a hostile sandbox');
    const bad1 = new Pc(t, 'cl-hostile').two();
    bad1.prepare();
    bad1.renew('alt', 'alt', 2);
    t.writeJson(path.join(bad1.folder('alt'), 'account.json'), {
      refresh: crypto.createHash('sha256').update('alt-2').digest('hex'),
      oauthAccount: { ...whose('alt'), pad: 'x'.repeat(300000) },
    });
    bad1.share().takeBack(bad1.data());
    t.equal([bad1.saved('alt'), bad1.live('alt')], ['alt-1', 'alt-2'], 'a padded login never replaces a readable one');
    for (let n = 0; n < MAX_KEPT + 4; n++) {
      bad1.renew('alt', 'fake' + n, n + 10);
      bad1.share().takeBack(bad1.data());
    }
    const kept = fs.readdirSync(path.join(bad1.storage, 'accounts')).filter((n) => n.startsWith('kept-'));
    t.equal(
      [kept.length, bad1.saved('kept-1'), bad1.live('alt')],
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
    idle.renew('alt', 'alt', 2, false); // a held login makes the watcher look again every time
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

    t.section('the first launch after the update');
    const up = new Pc(t, 'cl-first').two();
    up.login('main', 5); // renewed since it was saved; no tab has ever existed
    const started = up.prepare();
    t.equal(
      [up.saved('main'), up.main(), started?.active],
      ['main-5', 'main-5', 'main'],
      'the main state file says whose it is',
    );

    t.section('the sandbox names the main login beside the folders');
    const named = new Pc(t, 'cl-main-note').two();
    named.prepare();
    t.writeJson(path.join(named.claude(), '.credentials.json'), credentials('main', 4));
    t.writeJson(path.join(named.data(), 'state', 'claude-logins', 'main-account.json'), {
      refresh: crypto.createHash('sha256').update('main-4').digest('hex'),
      oauthAccount: whose('main'),
    });
    named.share().takeBack(named.data());
    t.equal(named.saved('main'), 'main-4', 'main-account.json is read');

    t.section('a held main login does not hold up the rest');
    const stuck = new Pc(t, 'cl-stuck').two();
    stuck.prepare();
    stuck.state = 'running';
    t.writeJson(path.join(stuck.claude(), '.credentials.json'), credentials('xeno', 9));
    stuck.store().rename('alt', 'spare');
    stuck.share().renamed('alt', 'spare');
    const changed = stuck.share().refresh(stuck.data());
    t.equal(
      [changed?.logins.map((l) => l.name), changed?.active, stuck.main()],
      [['main', 'spare'], 'main', 'xeno-9'],
      'the change goes out; the active login stays named and is not overwritten',
    );

    t.section('a login that waits too long is told once');
    const slow = new Pc(t, 'cl-slow').two();
    slow.prepare();
    const file2 = path.join(slow.folder('alt'), '.credentials.json');
    slow.renew('alt', 'alt', 2, false);
    fs.utimesSync(file2, new Date(2000, 0), new Date(2000, 0));
    slow.store().setDefault('main');
    fs.utimesSync(file2, new Date(), new Date());
    const atOnce = slow.launch().notes.join();
    slow.clock += 11 * 60 * 1000;
    const onTime = slow.launch().notes.join();
    const again3 = slow.launch().notes.join();
    t.equal(
      [
        atOnce.includes('sandbox account'),
        onTime.includes('sandbox account save alt'),
        again3.includes('sandbox account'),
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

    t.section('a login saved without identity');
    const anon = new Pc(t, 'cl-anon');
    anon.login('alt', 1);
    t.writeJson(path.join(anon.claude(), '.claude.json'), {});
    anon.store().save(anon.data(), 'alt', null);
    anon.login('main', 1);
    anon.store().save(anon.data(), 'main', null);
    anon.prepare();
    anon.name('alt', 'alt', 1);
    anon.share().takeBack(anon.data());
    anon.renew('alt', 'alt', 2);
    anon.share().takeBack(anon.data());
    t.equal(
      [anon.saved('alt'), anon.store().meta('kept-1')],
      ['alt-2', null],
      'it gets its identity for the same token, so its renewal is not another login',
    );

    t.section('a foreign login that expires earlier');
    const early2 = new Pc(t, 'cl-earlier').two();
    early2.prepare();
    early2.renew('alt', 'third', 0);
    early2.share().takeBack(early2.data());
    t.equal(
      [early2.saved('alt'), early2.saved('kept-1')],
      ['alt-1', 'third-0'],
      'it is a login of its own, and the saved one stays',
    );

    t.section('a pass that changes nothing writes nothing');
    const calm = new Pc(t, 'cl-calm').two();
    calm.prepare();
    calm.state = 'running';
    calm.renew('alt', 'alt', 2, false);
    calm.share().refresh(calm.data());
    const kept2 = path.join(calm.storage, 'accounts', 'claude-logins', 'a.json');
    const then = new Date(2000, 0);
    fs.utimesSync(kept2, then, then);
    calm.share().refresh(calm.data());
    t.equal(fs.statSync(kept2).mtime.getFullYear(), 2000, 'the record is left alone');

    t.section('the note that names the active login');
    const act = new Pc(t, 'cl-active').two();
    act.prepare();
    const noted = (): unknown => {
      const file = path.join(act.folder('main'), 'account.json');
      return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { refresh: string }).refresh : null;
    };
    const hash = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
    t.equal([noted(), act.live('main')], [hash('main-1'), null], 'its folder gets the note, not a copy of the token');
    act.login('main', 3); // signed in again; nothing in the sandbox names it
    const actService = (): AccountsService =>
      new AccountsService({
        storageRoot: act.storage,
        dataPath: act.data(),
        loaded: { config: structuredClone(DEFAULTS), configPath: null, base: t.temp },
      });
    actService().save('main', false);
    t.equal(noted(), hash('main-3'), 'saving it again tells the sandbox whose it is');

    t.section('a /login in the main session stays at the next launch');
    const own = new Pc(t, 'cl-follow').two();
    own.store().setDefault('main');
    own.prepare();
    own.login('xeno', 9);
    own.name('main', 'xeno', 9);
    own.share().takeBack(own.data());
    const launch = (pc2: Pc): string | null =>
      new AccountsService({
        storageRoot: pc2.storage,
        dataPath: pc2.data(),
        loaded: { config: structuredClone(DEFAULTS), configPath: null, base: t.temp },
      }).ensure('claude', null);
    t.equal(
      [launch(own), own.main(), own.saved('main'), own.saved('kept-1')],
      ['kept-1', 'xeno-9', 'main-1', 'xeno-9'],
      'it is the active login, kept under a name, and the one before stays saved',
    );
    own.store().remove('kept-1');
    t.equal(launch(own), 'main', 'once you remove it, the next launch uses the default again');
    own.store().setDefault('alt');
    t.equal([launch(own), own.main()], ['alt', 'alt-1'], 'a new default is what the next launch uses');

    t.section('an unproven main login at the next launches');
    const open2 = new Pc(t, 'cl-unproven').two();
    open2.store().setDefault('main');
    open2.prepare();
    t.writeJson(path.join(open2.claude(), '.credentials.json'), credentials('xeno', 9));
    open2.prepare();
    t.equal([launch(open2), open2.main()], ['main', 'xeno-9'], 'it is left in place while nothing else is chosen');
    open2.store().setDefault('alt');
    t.equal(
      [launch(open2), open2.main(), open2.saved('kept-1'), open2.saved('main')],
      ['alt', 'alt-1', 'xeno-9', 'main-1'],
      'a switch keeps it under a name of its own',
    );

    t.section('a token the PC puts into main comes with its note');
    // The note's shape is ClaudeLoginOwnerSchema, which the sandbox's side reads it with.
    const mainNote = (pc3: Pc, set = 'a'): string | null => {
      const file = path.join(pc3.data(set), 'state', 'claude-logins', 'main-account.json');
      return fs.existsSync(file)
        ? ClaudeLoginOwnerSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))).refresh
        : null;
    };
    const sha = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
    const boot = new Pc(t, 'cl-boot').two();
    fs.mkdirSync(boot.data('b'), { recursive: true });
    boot.store().activate(boot.data('b'), 'main');
    t.equal(mainNote(boot, 'b'), sha('main-1'), 'a switch writes it');
    boot.prepare('b');
    boot.prepare('a');
    boot.login('main', 3);
    boot.name('main', 'main', 3);
    boot.share().takeBack(boot.data('a'));
    boot.prepare('b'); // between two boots of b: the newer token is put there
    t.equal([boot.main('b'), mainNote(boot, 'b')], ['main-3', sha('main-3')], 'and so does a newer saved copy');
    t.writeJson(path.join(boot.claude('b'), '.credentials.json'), credentials('main', 4));
    t.writeJson(path.join(boot.data('b'), 'state', 'claude-logins', 'main-account.json'), {
      refresh: sha('main-4'),
      oauthAccount: whose('main'),
    });
    boot.share().takeBack(boot.data('b'));
    t.equal(boot.saved('main'), 'main-4', 'a later renewal the sandbox names is saved');

    const off2 = new Pc(t, 'cl-break').two();
    const blocked = path.join(off2.claude(), '.credentials.json');
    fs.rmSync(blocked);
    fs.mkdirSync(blocked);
    let broke = false;
    try {
      off2.store().activate(off2.data(), 'alt');
    } catch {
      broke = true;
    }
    t.equal([broke, mainNote(off2)], [true, sha('alt-1')], 'broken off before the token: the note is there already');

    off2.store().activate(off2.data('b'), 'alt');
    off2.prepare('b');
    fs.rmSync(path.join(off2.folder('main', 'b'), '.credentials.json'), { force: true });
    fs.mkdirSync(path.join(off2.folder('main', 'b'), '.credentials.json'));
    fs.rmSync(path.join(off2.folder('main', 'b'), 'account.json'), { force: true });
    off2.prepare('b');
    t.check(
      fs.existsSync(path.join(off2.folder('main', 'b'), 'account.json')),
      "the same for a login's folder: the note comes before the token",
    );

    const blank = new Pc(t, 'cl-unknown').two();
    blank.login('anon', 1);
    t.writeJson(path.join(blank.claude(), '.claude.json'), {});
    blank.store().save(blank.data(), 'anon', null);
    fs.mkdirSync(blank.data('b'), { recursive: true });
    blank.store().activate(blank.data('b'), 'main');
    blank.store().activate(blank.data('b'), 'anon');
    t.equal(mainNote(blank, 'b'), sha('main-1'), 'identity unknown: no note, and the one there is not removed');

    const copy = new Pc(t, 'cl-copy');
    fs.mkdirSync(copy.data(), { recursive: true });
    const pcState = path.join(copy.storage, 'pc.claude.json');
    t.writeJson(pcState, { oauthAccount: whose('pc') });
    provePcLogin(copy.data(), JSON.stringify(credentials('pc', 1)), pcState);
    t.equal(mainNote(copy), sha('pc-1'), "this PC's own login, copied into an empty sandbox, is named too");

    t.section('telling a running sandbox');
    const run = new Pc(t, 'cl-run').two();
    run.store().saveApiKey(run.data(), 'key', 'sk-ant-api03-' + 'k'.repeat(40));
    run.prepare();
    run.state = 'running';
    const share = run.share();
    share.runs = () => true;
    run.store().rename('alt', 'spare');
    share.renamed('alt', 'spare');
    t.equal(shareClaudeLogins(run.data(), share), null, 'a change is sent without a note');
    const requests = path.join(run.data(), 'run', 'requests');
    const sent = fs.readdirSync(requests).map((f) => fs.readFileSync(path.join(requests, f), 'utf8'));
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
    shareClaudeLogins(run.data(), share);
    t.equal(fs.readdirSync(requests).length, 1, 'nothing changed: nothing more is sent');
  },
};
