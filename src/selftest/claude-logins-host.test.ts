// Saved Claude logins, the PC's side: what a launch hands over, what comes back, and that no switch, launch or change
// that breaks off half way leaves a login without one good copy. Made-up tokens, temp folders only.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AccountsService } from '../cli/services/index.js';
import { DEFAULTS } from '../core/config/index.js';
import { ClaudeLoginShare, shareClaudeLogins } from '../host/accounts/index.js';
import { AccountStore } from '../host/profile/index.js';
import { SecretStore } from '../host/secrets/index.js';
import type { SandboxState } from '../host/sandbox/index.js';
import type { ClaudeLogins } from '../shared/accounts/index.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

/** A PC with saved logins and data sets, as the share sees it. */
class Pc {
  readonly storage: string;
  state: SandboxState = 'stopped';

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
    return new ClaudeLoginShare(this.storage, store, () => this.state);
  }
  prepare(set = 'a', enabled = true): ClaudeLogins | null {
    fs.mkdirSync(this.data(set), { recursive: true });
    return this.share().prepare(this.data(set), enabled, () => false).payload;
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
      [pc.saved('alt'), pc.saved('kept-1')],
      ['alt-4', 'alt-3'],
      'after the sandbox stopped a login nobody named is taken, and the copy it replaces is kept',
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
      [pc.saved('alt'), pc.saved('kept-2'), pc.store().meta('kept-3')],
      ['alt-4', 'third-9', null],
      'a foreign login is kept under its own name, once, and the old one stays',
    );
    const split = pc.prepare();
    t.equal(
      [folders(split), pc.live('alt-2'), pc.live('alt')],
      [['alt>alt-2', 'kept-1>kept-1', 'kept-2>alt', 'main>main'], 'alt-4', 'third-9'],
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
    t.check(
      failed.notes.some((n) => n.includes('"alt"')) && !failed.notes.join().includes('alt-7'),
      'the note names the login, never a token',
      failed.notes.join('\n'),
    );
    const off = broken.share(broken.store(secrets)).prepare(broken.data(), false, () => false);
    t.equal([off.payload, broken.live('alt')], [null, 'alt-7'], 'nor cleared when the setting is off');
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
    const waiting = crash.saved('alt');
    crash.state = 'stopped';
    const next = crash.prepare();
    t.equal(
      [waiting, crash.saved('alt'), crash.saved('kept-1'), crash.live('alt'), folders(next)],
      ['alt-1', 'alt-2', 'alt-1', 'alt-2', ['alt>alt', 'kept-1>kept-1', 'main>main']],
      'the next launch takes it from the folder on this PC and keeps what it replaces',
    );

    t.section('a main login that is half written');
    const half = new Pc(t, 'cl-half').two();
    half.prepare();
    half.state = 'running';
    const mainFile = path.join(half.claude(), '.credentials.json');
    t.write(mainFile, '{"claudeAiOauth":{"refreshTo');
    half.share().refresh(half.data());
    t.equal(
      [half.saved('main'), half.store().activeFor(half.data()), half.store().meta('kept-1')],
      ['main-1', 'main', null],
      'it is neither a new login nor a blank one',
    );
    t.equal(fs.readFileSync(mainFile, 'utf8'), '{"claudeAiOauth":{"refreshTo', 'and is left as it is');
    half.login('main', 2);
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
    again.login('other', 3);
    service.save('alt', false);
    t.equal(
      [again.live('alt'), again.saved('alt')],
      [null, 'other-3'],
      'another account: the folder no longer holds the old one',
    );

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
