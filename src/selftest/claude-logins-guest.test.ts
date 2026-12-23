// Saved Claude logins inside the sandbox: the junction per login, the switch of the main one, what a claude-<name> tab
// starts with, its command files, and the proof's answer. Temp folders and made-up tokens only.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { planLoginShims } from '../guest/agents/agent-accounts.js';
import {
  applyClaudeLogins,
  linkOf,
  loginEnv,
  noteMain,
  noteOwner,
  noteStart,
  otherSignIn,
  tabAccount,
  readClaudeLogins,
  saysLoggedIn,
  viewOf,
  type LoginPlaces,
} from '../guest/agents/claude-logins.js';
import { configReads } from '../guest/agents/claude-owner.js';
import type { ClaudeLogin, ClaudeLogins } from '../shared/accounts/claude-logins.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

const KEY = 'sk-ant-api03-made-up-0000000000000000000000';
const runner = { node: 'C:\\n\\node.exe', script: 'C:\\r\\agent-account.js' };

const sub = (name: string, folder: string): ClaudeLogin => ({
  name,
  command: 'claude-' + folder,
  folder,
  kind: 'subscription',
  account: { accountUuid: 'u-' + folder },
});
const key: ClaudeLogin = { name: 'api', command: 'claude-api', folder: 'api', kind: 'api-key', apiKey: KEY };
const credentials = (who: string, expiresAt: number): unknown => ({
  claudeAiOauth: { accessToken: 'at-' + who, refreshToken: 'rt-' + who, expiresAt },
  mcpOAuth: { of: who },
});

function places(t: Harness, name: string): LoginPlaces {
  return {
    stateRoot: t.dir(name, 'state', 'claude-logins'),
    mainDir: t.dir(name, 'state', 'claude'),
    localRoot: t.dir(name, 'local'),
    warn: () => undefined,
    settleMs: 0,
  };
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
/** account.json of a folder, naming `who`'s account for the token of credentials(`token`). */
function owned(t: Harness, p: LoginPlaces, folder: string, token: string, who = folder): void {
  const oauthAccount = { accountUuid: 'u-' + who };
  t.writeJson(path.join(p.stateRoot, folder, 'account.json'), { refresh: sha('rt-' + token), oauthAccount });
}
/** The account block of a config folder. */
const signedIn = (t: Harness, dir: string, who: string): void =>
  void t.writeJson(path.join(dir, '.claude.json'), { oauthAccount: { accountUuid: 'u-' + who } });

const token = (t: Harness, folder: string): unknown =>
  t.readJson(path.join(folder, '.credentials.json')).claudeAiOauth?.refreshToken;

/** Every file below `dir` that is not reached through a link, as one text. */
function contents(dir: string): string {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .map((e) => {
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) return '';
      return e.isDirectory() ? contents(full) : fs.readFileSync(full, 'utf8');
    })
    .join('\n');
}

async function apply(t: Harness): Promise<void> {
  t.section('taking over');
  const p = places(t, 'apply');
  const own = (folder: string): string => path.join(p.stateRoot, folder);
  const logins: ClaudeLogins = { active: 'main', logins: [sub('main', 'main'), sub('alt', 'alt'), key], removed: [] };
  signedIn(t, p.mainDir, 'main');
  t.writeJson(path.join(p.mainDir, '.credentials.json'), credentials('main', 100));
  t.writeJson(path.join(own('alt'), '.credentials.json'), credentials('alt', 100));
  t.writeJson(path.join(own('gone'), '.credentials.json'), credentials('gone', 100));
  await applyClaudeLogins(logins, p);
  t.equal(await readClaudeLogins(p), logins, 'the list is kept on the sandbox disk');
  t.equal(
    [token(t, linkOf(p, 'main')), token(t, linkOf(p, 'alt'))],
    ['rt-main', 'rt-alt'],
    'the main login is reached in the main folder, every other in its own',
  );
  t.equal(token(t, own('gone')), 'rt-gone', 'a folder that is not on the list keeps its login: only the PC deletes');

  // The PC switched to alt, and a tab of main renewed in between: its copy waits in main's own folder.
  signedIn(t, p.mainDir, 'alt');
  owned(t, p, 'alt', 'alt-renewed');
  t.writeJson(path.join(p.mainDir, '.credentials.json'), credentials('alt', 200));
  t.writeJson(path.join(own('main'), '.credentials.json'), credentials('main', 100));
  t.writeJson(path.join(own('alt'), '.credentials.json'), credentials('alt-renewed', 300));
  await applyClaudeLogins({ ...logins, active: 'alt' }, p);
  t.equal(
    [token(t, linkOf(p, 'main')), token(t, linkOf(p, 'alt'))],
    ['rt-main', 'rt-alt-renewed'],
    'a switch repoints both junctions and keeps the copy that expires later',
  );
  t.equal(
    t.readJson(path.join(own('alt'), '.credentials.json')),
    { mcpOAuth: { of: 'alt-renewed' } },
    'the main login has no second live copy, and its other sign-ins stay',
  );

  // The main login is signed out (tokens blanked), then its file is empty for a moment.
  const main = path.join(p.mainDir, '.credentials.json');
  const blank = { claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0 } };
  for (const [what, write] of [
    ['blanked', (): unknown => t.writeJson(main, blank)],
    ['empty', (): unknown => t.write(main, '')],
  ] as const) {
    write();
    owned(t, p, 'alt', 'alt-' + what);
    t.writeJson(path.join(own('alt'), '.credentials.json'), credentials('alt-' + what, 100));
    await applyClaudeLogins({ ...logins, active: 'alt' }, p);
    t.equal(
      [token(t, p.mainDir), token(t, linkOf(p, 'main'))],
      ['rt-alt-' + what, 'rt-main'],
      'a ' + what + ' main file takes the active login, and another login keeps its own',
    );
  }

  t.writeJson(path.join(own('main'), '.credentials.json'), credentials('main', 100));
  await applyClaudeLogins({ active: null, logins: [], removed: [] }, p);
  t.equal(
    [token(t, linkOf(p, 'main')), token(t, own('main'))],
    ['rt-main', 'rt-main'],
    'a login with no command keeps its folder, and the link an open tab of it uses',
  );
  t.equal(token(t, p.mainDir), 'rt-alt-empty', 'and the main folder is left');
}

/** A copy whose account is not proven is held: never moved over another login, never deleted. */
async function held(t: Harness): Promise<void> {
  t.section('whose the copy is');
  for (const [what, ownerNamed, mainNamed] of [
    ['named as another account', 'c', 'b'],
    ['named by nobody', null, 'b'],
    ['over another account', 'b', 'c'],
  ] as const) {
    const p = places(t, 'held-' + what.replaceAll(' ', '-'));
    const own = path.join(p.stateRoot, 'b', '.credentials.json');
    signedIn(t, p.mainDir, mainNamed);
    t.writeJson(path.join(p.mainDir, '.credentials.json'), credentials('main-' + mainNamed, 100));
    t.writeJson(own, credentials('later', 500));
    if (ownerNamed) owned(t, p, 'b', 'later', ownerNamed);
    await applyClaudeLogins({ active: 'b', logins: [sub('b', 'b')], removed: [] }, p);
    t.equal(
      [token(t, p.mainDir), token(t, path.dirname(own))],
      ['rt-main-' + mainNamed, 'rt-later'],
      'a copy ' + what + ' stays, and so does the main login',
    );
  }
}

/** A tab starts only on a token proven to be its login's account. */
async function proof(t: Harness): Promise<void> {
  t.section('which account a tab would use');
  const p = places(t, 'proof');
  const login = sub('a', 'a');
  await applyClaudeLogins({ active: 'a', logins: [login], removed: [] }, p);
  signedIn(t, p.mainDir, 'a');
  t.writeJson(path.join(p.mainDir, '.credentials.json'), credentials('a', 100));
  t.equal(await tabAccount(login, p), 'unknown', 'no account.json yet: it cannot be told');
  await noteOwner(login, p);
  await noteOwner(login, p);
  t.equal(await tabAccount(login, p), 'same', 'the main login is noted without any view');

  // /login as x in the main session: the link of a still leads there.
  signedIn(t, p.mainDir, 'x');
  t.writeJson(path.join(p.mainDir, '.credentials.json'), credentials('x', 200));
  t.equal(await tabAccount(login, p), 'unknown', 'a token nobody has named yet is not proven');
  await noteOwner(login, p);
  await noteOwner(login, p);
  t.equal(await tabAccount(login, p), 'different', 'the main login is another account now');

  const settings = path.join(t.dir('proof', 'settings'), 'settings.json');
  const found = async (value: unknown, of: ClaudeLogin): Promise<boolean> => {
    t.writeJson(settings, value);
    return (await otherSignIn(of, [settings])) !== null;
  };
  t.equal(
    [
      await found({ env: { ANTHROPIC_API_KEY: KEY } }, key),
      await found({ env: { ANTHROPIC_API_KEY: KEY + 'x' } }, key),
      await found({ env: { ANTHROPIC_AUTH_TOKEN: 't' } }, login),
      await found({ apiKeyHelper: 'h' }, login),
      await found({ env: { FOO: '1' } }, login),
    ],
    [false, true, true, true, false],
    'settings that would sign the tab in as something else are found',
  );
  // A view's settings.json is a link to the main one.
  t.writeJson(settings, { env: { FOO: '1' } });
  const linked = path.join(t.dir('proof', 'linked'), 'settings.json');
  fs.symlinkSync(settings, linked, 'file');
  t.equal(await otherSignIn(login, [linked]), null, 'a linked settings file is read, not refused');
}

/** The main login's token and the two configs that share it, round by round. */
class Shared {
  private made = 0;
  private boots = 0;
  p: LoginPlaces;
  private constructor(
    private readonly t: Harness,
    private readonly name: string,
  ) {
    this.p = places(t, 'shared-' + name);
  }

  /** Closes the sandbox and boots another: the state folder stays, everything on its own disk is new. */
  async reboot(): Promise<void> {
    this.p = { ...this.p, localRoot: this.t.dir('shared-' + this.name, 'local-' + ++this.boots) };
    await applyClaudeLogins({ active: 'a', logins: [sub('a', 'a')], removed: [] }, this.p);
    await this.rounds();
  }

  static async make(t: Harness, name: string, active: string | null = 'a'): Promise<Shared> {
    const shared = new Shared(t, name);
    signedIn(t, shared.p.mainDir, 'a');
    shared.renew();
    await applyClaudeLogins({ active, logins: [sub('a', 'a')], removed: [] }, shared.p);
    return shared;
  }

  get view(): string {
    return viewOf(this.p, 'a').viewDir;
  }

  /** New tokens in the shared file, as a renewal or a /login writes them. */
  renew(): void {
    this.t.writeJson(path.join(this.p.mainDir, '.credentials.json'), credentials('t' + ++this.made, 100));
  }

  async login(dir: string, who: string): Promise<void> {
    this.renew();
    signedIn(this.t, dir, who);
    await this.rounds();
  }

  async rounds(): Promise<void> {
    await noteMain(this.p);
    await noteMain(this.p);
  }

  /** Whom main-account.json proves the live token to be, or null when it is held. */
  owner(): string | null {
    const file = path.join(this.p.stateRoot, 'main-account.json');
    if (!fs.existsSync(file)) return null;
    const owner = this.t.readJson(file);
    return owner.refresh === sha('rt-t' + this.made) ? owner.oauthAccount.accountUuid : null;
  }

  says(dir: string): string {
    return this.t.readJson(path.join(dir, '.claude.json')).oauthAccount.accountUuid;
  }

  async renewed(): Promise<string | null> {
    this.renew();
    await this.rounds();
    return this.owner();
  }
}

async function owners(t: Harness): Promise<void> {
  t.section("whose the main login's token is");
  for (const active of ['a', null]) {
    const s = await Shared.make(t, 'plain-' + String(active), active);
    await s.rounds();
    t.equal([s.owner(), await s.renewed()], ['u-a', 'u-a'], 'first start, then a renewal, active ' + String(active));
    await s.login(s.p.mainDir, 'x');
    t.equal([s.owner(), await s.renewed()], ['u-x', 'u-x'], 'a /login in main, then a renewal');
  }

  const s = await Shared.make(t, 'tab');
  signedIn(t, s.view, 'a');
  await s.rounds();
  await s.login(s.view, 'y');
  t.equal([s.owner(), s.says(s.p.mainDir)], ['u-y', 'u-y'], 'a /login in the tab: main follows it');
  t.equal(await s.renewed(), 'u-y', 'and a renewal after it');

  // A running Claude writes back the account main had before it was corrected.
  signedIn(t, s.p.mainDir, 'a');
  await s.rounds();
  t.equal([s.owner(), s.says(s.p.mainDir)], ['u-y', 'u-y'], 'written back with no new token: the owner stays');
  signedIn(t, s.p.mainDir, 'a');
  s.renew();
  await s.rounds();
  t.equal([s.owner(), s.says(s.p.mainDir)], [null, 'u-a'], 'written back with a new token: held, nothing corrected');
  t.equal(await s.renewed(), null, 'and a renewal of a held token is held too');
  signedIn(t, s.p.mainDir, 'z');
  signedIn(t, s.view, 'z');
  await s.rounds();
  t.equal(s.owner(), 'u-z', 'until the configs agree on a login again');

  // The hole: after /login as x in main, /login back as a in a tab that still showed a changes no identity.
  const back = await Shared.make(t, 'back');
  signedIn(t, back.view, 'a');
  await back.rounds();
  await back.login(back.p.mainDir, 'x');
  t.equal(back.says(back.view), 'u-x', 'the view follows a /login in main');
  await back.login(back.view, 'a');
  t.equal(back.owner(), null, 'so going back shows, and is never taken for a renewal of x');

  const late = await Shared.make(t, 'late');
  await late.rounds();
  late.renew();
  await noteMain(late.p);
  signedIn(t, late.p.mainDir, 'x');
  await late.rounds();
  t.equal(late.owner(), 'u-x', 'the identity written a round after the token');
  await late.renewed();
  signedIn(t, late.p.mainDir, 'w');
  await late.rounds();
  t.equal(late.owner(), 'u-w', 'or after it was taken for a renewal');

  // The correction of the view cannot be written: its lock is held.
  const locked = await Shared.make(t, 'locked');
  signedIn(t, locked.view, 'a');
  await locked.rounds();
  const lock = path.join(locked.view, '.claude.json.lock');
  fs.mkdirSync(lock);
  await locked.login(locked.p.mainDir, 'x');
  t.equal([locked.owner(), locked.says(locked.view)], ['u-x', 'u-a'], 'a locked file is left as it is');
  fs.utimesSync(lock, new Date(), new Date());
  t.equal(await locked.renewed(), null, 'and while the two disagree a new token is held');
  fs.rmdirSync(lock);

  // The PC switches: it writes the token, main's config and, earlier, the folder's account.json.
  const pc = await Shared.make(t, 'pc');
  await pc.rounds();
  await pc.login(pc.p.mainDir, 'x');
  pc.renew();
  signedIn(t, pc.p.mainDir, 'a');
  owned(t, pc.p, 'a', 't3', 'a');
  await pc.rounds();
  t.equal(pc.owner(), 'u-a', 'what the PC itself put there is its owner');
}

/** Closing the sandbox loses the views and everything else on its disk, not what was learnt about the tokens. */
async function reboots(t: Harness): Promise<void> {
  t.section('close and boot again');
  const named = async (name: string, before: (s: Shared) => Promise<void>): Promise<string | null> => {
    const s = await Shared.make(t, name);
    signedIn(t, s.view, 'a');
    await s.rounds();
    await before(s);
    await s.reboot();
    return s.owner();
  };
  t.equal(await named('kept', async () => undefined), 'u-a', 'a named token stays named');
  const seenOnce = await named('seen-once', async (s) => {
    s.renew();
    signedIn(t, s.view, 'x');
    await noteMain(s.p);
  });
  t.check(seenOnce !== 'u-a', 'a /login in the tab seen once before closing is not the old account', String(seenOnce));
  const unseen = await named('unseen', async (s) => {
    s.renew();
    signedIn(t, s.view, 'x');
  });
  t.equal(unseen, null, 'nor one nothing saw: the token is held');
  // Main is signed out when the tab starts: there is no token to look at, and the tab is still written down.
  const blank = await named('blank', async (s) => {
    fs.rmSync(path.join(s.p.mainDir, '.credentials.json'));
    fs.rmSync(path.join(s.p.stateRoot, 'main-record.json'));
    fs.rmSync(path.join(s.p.stateRoot, 'main-account.json'));
    await noteStart(sub('a', 'a'), s.p);
    s.renew();
    signedIn(t, s.view, 'x');
  });
  t.equal(blank, null, 'a /login in a tab that started without a login is not taken for the old account');
  const held = await named('held', async (s) => {
    await s.login(s.p.mainDir, 'x');
    await s.login(s.view, 'a');
  });
  t.equal(held, null, 'a held token stays held');
  const cut = await named('cut', async (s) => {
    const record = path.join(s.p.stateRoot, 'main-record.json');
    const text = fs.readFileSync(record, 'utf8');
    t.check(!text.includes('rt-') && !text.includes('at-'), 'the record holds no token');
    t.write(record, text.slice(0, text.length / 2));
    s.renew();
  });
  t.equal(cut, null, 'with a half-written record nothing is taken as proven');
  const lost = await named('lost', async (s) => {
    fs.rmSync(path.join(s.p.stateRoot, 'main-record.json'));
    s.renew();
  });
  t.equal(lost, null, 'without a record, an account.json of another token proves main is not to be trusted');
  const delivered = await named('delivered', async (s) => {
    s.renew();
    const oauthAccount = { accountUuid: 'u-a' };
    t.writeJson(path.join(s.p.stateRoot, 'main-account.json'), { refresh: sha('rt-t2'), oauthAccount });
  });
  t.equal(delivered, 'u-a', 'a token the PC names itself is taken at its word');
}

/** A login saved without account ids has nothing to compare: it is the token the PC delivered. */
async function withoutIds(t: Harness): Promise<void> {
  t.section('a login saved without ids');
  const p = places(t, 'noids');
  const login: ClaudeLogin = { name: 'n', command: 'claude-n', folder: 'n', kind: 'subscription' };
  const list: ClaudeLogins = { active: null, logins: [login], removed: [] };
  const file = path.join(p.stateRoot, 'n', '.credentials.json');
  t.writeJson(file, credentials('n', 100));
  await applyClaudeLogins(list, p);
  t.equal(await tabAccount(login, p), 'same', 'the delivered token starts');
  const view = viewOf(p, 'n').viewDir;
  signedIn(t, view, 'n');
  await noteOwner(login, p);
  t.writeJson(file, credentials('other', 100));
  t.equal(await tabAccount(login, p), 'unknown', 'another token is not it');
  await applyClaudeLogins(list, p);
  t.equal(await tabAccount(login, p), 'unknown', 'nor after the list comes again: a tab could have made it');
}

/** A tab of the main login follows main; once it is moved back, what it saw there names nothing. */
async function repointed(t: Harness): Promise<void> {
  t.section('a tab moved off the main login');
  const s = await Shared.make(t, 'moved');
  signedIn(t, s.view, 'a');
  await s.rounds();
  const own = path.join(s.p.stateRoot, 'a', '.credentials.json');
  t.writeJson(own, credentials('own', 100));
  owned(t, s.p, 'a', 'own', 'a');
  signedIn(t, s.p.mainDir, 'x');
  signedIn(t, s.view, 'x');
  await applyClaudeLogins({ active: null, logins: [sub('a', 'a')], removed: [] }, s.p);
  t.writeJson(own, credentials('own-renewed', 200));
  await noteOwner(sub('a', 'a'), s.p);
  await noteOwner(sub('a', 'a'), s.p);
  const note = t.readJson(path.join(s.p.stateRoot, 'a', 'account.json'));
  t.equal(
    [note.refresh, note.oauthAccount.accountUuid],
    [sha('rt-own-renewed'), 'u-a'],
    "the renewal of the login's own token is not filed as the account the tab showed",
  );
}

/** The main config is large and on the share: an unchanged one is not opened again. */
async function unchanged(t: Harness): Promise<void> {
  t.section('an unchanged main config');
  const s = await Shared.make(t, 'unchanged', null);
  const config = path.join(s.p.mainDir, '.claude.json');
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(config, old, old);
  await s.rounds();
  const count = configReads.count;
  await s.rounds();
  t.equal(configReads.count, count, 'no config was opened');
}

/** The view and its base belong to one account. */
async function views(t: Harness): Promise<void> {
  t.section('a view goes with its login');
  const p = places(t, 'views');
  const view = viewOf(p, 'work');
  const make = (): void => {
    signedIn(t, view.viewDir, 'work');
    t.writeJson(view.baseFile, { units: {} });
  };
  const left = (): boolean[] => [fs.existsSync(view.viewDir), fs.existsSync(view.baseFile)];
  const list = (logins: ClaudeLogin[], removed: string[]): ClaudeLogins => ({ active: null, logins, removed });
  const work = sub('work', 'work');
  await applyClaudeLogins(list([work], []), p);
  make();
  await applyClaudeLogins(list([], []), p);
  t.equal(left(), [true, true], 'a login with no command keeps its view');
  await applyClaudeLogins(list([{ ...work, account: { accountUuid: 'u-other' } }], []), p);
  t.equal(left(), [false, false], 'another account under the same folder name: view and base go');
  make();
  t.write(path.join(p.mainDir, 'CLAUDE.md'), 'x');
  fs.symlinkSync(p.mainDir, path.join(view.viewDir, 'projects'), 'junction');
  await applyClaudeLogins(list([], ['work']), p);
  t.equal(left(), [false, false], 'a removed login loses view and base');
  t.check(fs.existsSync(path.join(p.mainDir, 'CLAUDE.md')), 'and nothing is deleted through a link');
}

async function starts(t: Harness): Promise<void> {
  t.section('what a tab starts with');
  const p = places(t, 'env');
  const base: NodeJS.ProcessEnv = {
    anthropic_auth_token: 'x',
    Claude_Code_OAuth_Token: 'x',
    CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'x',
    Anthropic_Api_Key: 'x',
    claude_config_dir: p.mainDir,
    PATH: 'p',
  };
  const own = (login: ClaudeLogin): NodeJS.ProcessEnv => ({
    PATH: 'p',
    CLAUDE_CONFIG_DIR: viewOf(p, login.folder).viewDir,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: linkOf(p, login.folder),
    CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(p.mainDir, 'plugins'),
  });
  t.equal(loginEnv(base, sub('alt', 'alt'), p), own(sub('alt', 'alt')), 'a subscription: no token of any other');
  t.equal(loginEnv(base, key, p), { ...own(key), ANTHROPIC_API_KEY: KEY }, 'a key login: its key');
  t.equal(Object.keys(base).length, 6, 'the caller environment is not changed');
  t.equal(
    loginEnv({ claude_code_plugin_cache_dir: 'mine' }, key, p).CLAUDE_CODE_PLUGIN_CACHE_DIR,
    undefined,
    'a plugin folder already chosen stays',
  );

  t.check(saysLoggedIn('{ "loggedIn": true, "email": "a@b" }\n'), 'the status says yes');
  t.check(
    ['', 'loggedIn: true', '{"loggedIn":"true"}', '{"loggedIn":false}', 'null', 'warning\n{"loggedIn":true}'].every(
      (output) => !saysLoggedIn(output),
    ),
    'anything else is a no',
  );
}

async function commands(t: Harness): Promise<void> {
  t.section('commands and owners');
  const planned = planLoginShims([sub('alt', 'alt'), key, sub('Other', 'mem')], new Set(['claude-mem']), runner);
  t.equal(
    planned.shims.map((s) => s.file),
    ['claude-alt.cmd', 'claude-alt', 'claude-api.cmd', 'claude-api'],
    'each login gets its command, for cmd and Git Bash',
  );
  t.equal(
    planned.skipped.map((s) => s.login.name),
    ['Other'],
    "another program's command is not taken",
  );
  t.check(!planned.shims.some((s) => s.text.includes(KEY)), 'no key in a command file');

  const p = places(t, 'owner');
  await applyClaudeLogins({ active: null, logins: [sub('alt', 'alt'), key], removed: [] }, p);
  t.check(!contents(p.stateRoot).includes(KEY), 'no key in the kept state folder');
  t.writeJson(path.join(p.stateRoot, 'alt', '.credentials.json'), credentials('alt', 100));
  t.writeJson(path.join(viewOf(p, 'alt').viewDir, '.claude.json'), { oauthAccount: { accountUuid: 'u' } });
  await noteOwner(sub('alt', 'alt'), p);
  await noteOwner(sub('alt', 'alt'), p);
  t.equal(
    t.readJson(path.join(p.stateRoot, 'alt', 'account.json')),
    { refresh: createHash('sha256').update('rt-alt').digest('hex'), oauthAccount: { accountUuid: 'u' } },
    'account.json says whose the live token is',
  );
}

export const claudeLoginsGuestSuite: Suite = {
  name: 'claude-logins-guest',
  title: 'saved Claude logins in the sandbox: junctions, the start environment, commands',
  run: async (t) => {
    await apply(t);
    await held(t);
    await proof(t);
    await views(t);
    await owners(t);
    await reboots(t);
    await withoutIds(t);
    await repointed(t);
    await unchanged(t);
    await starts(t);
    await commands(t);
  },
};
