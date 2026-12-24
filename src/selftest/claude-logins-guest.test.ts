// Saved Claude logins inside the sandbox: the junctions of each login, the switch of the main one, what a claude-<name>
// tab starts with, and its command files. Temp folders and made-up tokens only.
import fs from 'node:fs';
import path from 'node:path';
import { planLoginShims } from '../guest/agents/agent-accounts.js';
import {
  applyClaudeLogins,
  configOf,
  leadsToMain,
  linkOf,
  loginEnv,
  markMainTab,
  otherSignIn,
  pairOwner,
  readClaudeLogins,
  saysLoggedIn,
  startCheck,
  tabOnMain,
  viewOf,
  type LoginPlaces,
} from '../guest/agents/claude-logins.js';
import { prepareView, syncView } from '../guest/agents/claude-view.js';
import type { ClaudeLogin, ClaudeLogins } from '../shared/accounts/claude-logins.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

const KEY = 'sk-ant-api03-made-up-0000000000000000000000';
const runner = { node: 'C:\\n\\node.exe', script: 'C:\\r\\agent-account.js' };

const sub = (name: string): ClaudeLogin => ({
  name,
  command: 'claude-' + name,
  folder: name,
  kind: 'subscription',
  account: { accountUuid: 'u-' + name },
});
const key: ClaudeLogin = { name: 'api', command: 'claude-api', folder: 'api', kind: 'api-key', apiKey: KEY };
const credentials = (token: string, expiresAt: number): unknown => ({
  claudeAiOauth: { accessToken: 'at-' + token, refreshToken: 'rt-' + token, expiresAt },
  mcpOAuth: { of: token },
});
const list = (active: string | null, logins: ClaudeLogin[], removed: string[] = []): ClaudeLogins => ({
  active,
  logins,
  removed,
});

function places(t: Harness, name: string): LoginPlaces {
  return {
    stateRoot: t.dir(name, 'state', 'claude-logins'),
    mainDir: t.dir(name, 'state', 'claude'),
    localRoot: t.dir(name, 'local-1'),
    warn: () => undefined,
  };
}

/** Closing the sandbox and booting another: the state folder stays, everything on its own disk is new. */
const reboot = (t: Harness, p: LoginPlaces, name: string): LoginPlaces => ({
  ...p,
  localRoot: t.dir(name, 'local-2'),
});

const own = (p: LoginPlaces, folder: string): string => path.join(p.stateRoot, folder);
const tabFile = (p: LoginPlaces): string => path.join(p.stateRoot, 'main-tab.json');

/** Writes a pair, or one half of it, as Claude does. */
function write(t: Harness, dir: string, token: string | null, who: string | null, expiresAt = 100): void {
  if (token !== null) t.writeJson(path.join(dir, '.credentials.json'), credentials(token, expiresAt));
  if (who !== null) t.writeJson(path.join(dir, '.claude.json'), { oauthAccount: { accountUuid: 'u-' + who } });
}

const tokenIn = (t: Harness, dir: string): unknown => {
  const file = path.join(dir, '.credentials.json');
  return fs.existsSync(file) ? (t.readJson(file).claudeAiOauth?.refreshToken ?? null) : null;
};
const ownerIn = async (dir: string): Promise<string | null> => (await pairOwner(dir))?.accountUuid ?? null;

/** What a tab of the login reads: its token and whose it says it is. */
const tabReads = async (t: Harness, p: LoginPlaces, folder: string): Promise<unknown[]> => [
  tokenIn(t, linkOf(p, folder)),
  await ownerIn(configOf(p, folder)),
];

/** An old time on both files, so that a later one shows they were touched. */
function age(t: Harness, dir: string): void {
  for (const name of ['.credentials.json', '.claude.json']) t.touch(path.join(dir, name), -3600);
}
const touched = (dir: string): boolean[] =>
  ['.credentials.json', '.claude.json'].map((n) => Date.now() - fs.statSync(path.join(dir, n)).mtimeMs < 60_000);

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

async function takeOver(t: Harness): Promise<void> {
  t.section('taking over, and switching the main login');
  const p = places(t, 'apply');
  const logins = [sub('main'), sub('alt'), key];
  write(t, p.mainDir, 'main', 'main');
  write(t, own(p, 'alt'), 'alt', 'alt');
  write(t, own(p, 'gone'), 'gone', 'gone');
  await applyClaudeLogins(list('main', logins), p);
  // As a start of claude-alt does; the main login's tab is in the main folder itself.
  await prepareView(viewOf(p, sub('alt')));
  t.equal(
    [await tabReads(t, p, 'main'), await tabReads(t, p, 'alt')],
    [
      ['rt-main', 'u-main'],
      ['rt-alt', 'u-alt'],
    ],
    'the main login is reached in the main folder, every other in its own',
  );
  t.equal(
    tokenIn(t, own(p, 'gone')),
    'rt-gone',
    'a folder that is not on the list keeps its login: only the PC deletes',
  );
  t.equal((await readClaudeLogins(p)).active, 'main', 'the list is kept');

  // The PC switches to alt: main is written first, then the list arrives.
  write(t, p.mainDir, 'alt', 'alt');
  write(t, own(p, 'main'), 'main', 'main');
  age(t, p.mainDir);
  await applyClaudeLogins(list('alt', logins), p);
  t.equal(
    [await leadsToMain(p, linkOf(p, 'alt')), await leadsToMain(p, configOf(p, 'alt')), tokenIn(t, own(p, 'alt'))],
    [true, true, null],
    'the new main login is the main folder, and its own folder keeps no token',
  );
  t.equal(touched(p.mainDir), [true, true], 'both files of the pair are new to a running Claude');
  t.equal(await tabReads(t, p, 'main'), ['rt-main', 'u-main'], 'and the other goes to its own folder');

  // alt renewed in its own tab after the PC laid main: the later token is the one that lives.
  write(t, own(p, 'alt'), 'alt-renewed', 'alt', 300);
  await applyClaudeLogins(list('alt', logins), p);
  t.equal(
    [tokenIn(t, p.mainDir), t.readJson(path.join(p.mainDir, '.credentials.json')).mcpOAuth, tokenIn(t, own(p, 'alt'))],
    ['rt-alt-renewed', { of: 'alt' }, null],
    'a later token of the same account goes into main; MCP sign-ins of main stay',
  );

  // A token main does not hold, and not older: it was made since the look at it, and stays.
  write(t, own(p, 'alt'), 'alt-sibling', 'alt', 300);
  await applyClaudeLogins(list('alt', logins), p);
  t.equal(
    [tokenIn(t, p.mainDir), tokenIn(t, own(p, 'alt'))],
    ['rt-alt-renewed', 'rt-alt-sibling'],
    'it is not dropped',
  );

  write(t, own(p, 'alt'), 'other', 'other', 900);
  const failed = await applyClaudeLogins(list('alt', logins), p).then(
    () => null,
    (e: unknown) => String(e),
  );
  t.check(
    failed !== null,
    'a token of another account is not moved, and the list is not answered as taken',
    failed ?? '',
  );
  t.equal([tokenIn(t, p.mainDir), tokenIn(t, own(p, 'alt'))], ['rt-alt-renewed', 'rt-other'], 'both stay');
}

/** The PC is about to change main: every tab has to be off the main folder before the answer. */
async function release(t: Harness): Promise<void> {
  t.section('releasing the main folder');
  const p = places(t, 'release');
  const work = sub('work');
  write(t, p.mainDir, 'work', 'work');
  await applyClaudeLogins(list('work', [work]), p);
  await markMainTab(p);
  age(t, p.mainDir);
  const before = contents(p.mainDir);
  await applyClaudeLogins(list(null, [work]), p);
  t.equal(
    [await leadsToMain(p, linkOf(p, 'work')), await leadsToMain(p, configOf(p, 'work'))],
    [false, false],
    'both junctions lead off main',
  );
  t.equal(await tabReads(t, p, 'work'), ['rt-work', 'u-work'], 'a tab reads the same token and account there');
  t.equal(touched(own(p, 'work')), [true, true], 'as new files');
  t.equal(contents(p.mainDir).includes(before), true, 'main is not changed');
  t.check(!fs.existsSync(tabFile(p)), 'no tab is noted on main any more');

  const r = places(t, 'release-removed');
  write(t, r.mainDir, 'work', 'work');
  await applyClaudeLogins(list('work', [work]), r);
  await applyClaudeLogins(list(null, [], ['work']), r);
  t.equal(
    [tokenIn(t, own(r, 'work')), await leadsToMain(r, linkOf(r, 'work'))],
    [null, false],
    'a removed login gets no copy of the token main still has, and leaves main',
  );

  // A tab starting while the PC changes main waits, and goes where the link leads then.
  const s = places(t, 'release-start');
  write(t, s.mainDir, 'work', 'work');
  await applyClaudeLogins(list('work', [work]), s);
  fs.mkdirSync(path.join(s.mainDir, '.oauth_refresh.lock'));
  const starting = tabOnMain(s, 'work');
  await t.waitFor(() => (fs.existsSync(tabFile(s)) ? true : null), 5000);
  fs.unlinkSync(linkOf(s, 'work'));
  fs.symlinkSync(own(s, 'work'), linkOf(s, 'work'), 'junction');
  fs.rmdirSync(path.join(s.mainDir, '.oauth_refresh.lock'));
  t.equal(await starting, false, 'a tab started during a switch is not taken for one on main');

  // Main is already another account: nothing of it is copied.
  const q = places(t, 'release-other');
  write(t, q.mainDir, 'x', 'x');
  await applyClaudeLogins(list('work', [work]), q).catch(() => undefined);
  await applyClaudeLogins(list(null, [work]), q);
  t.equal([tokenIn(t, own(q, 'work')), await ownerIn(own(q, 'work'))], [null, null], 'another account is not copied');

  const lock = path.join(p.mainDir, '.oauth_refresh.lock');
  write(t, p.mainDir, 'work', 'work');
  await applyClaudeLogins(list('work', [work]), p);
  fs.mkdirSync(lock);
  let done = false;
  const released = applyClaudeLogins(list(null, [work]), p).then(() => (done = true));
  await t.waitFor(() => (fs.existsSync(path.join(p.localRoot, 'logins.json')) ? true : null), 5000);
  t.check(!done, 'a renewal under way is waited for');
  fs.rmdirSync(lock);
  await released;
  t.check(done, 'and then the folder is left');
}

/** A view, its links and the tab in it stay, whatever the list says about the folder. */
async function views(t: Harness): Promise<void> {
  t.section('a view stays');
  const p = places(t, 'views');
  const home = sub('home');
  write(t, p.mainDir, null, 'work');
  t.write(path.join(p.mainDir, 'projects', 'p', 's.jsonl'), '1\n2\n');
  write(t, own(p, 'home'), 'home', 'home');
  await applyClaudeLogins(list(null, [home]), p);
  const view = viewOf(p, home);
  await prepareView(view);
  const transcript = path.join(view.viewDir, 'projects', 'p', 's.jsonl');
  for (const [what, next, line] of [
    ['gives the folder to another account', list(null, [{ ...home, account: { accountUuid: 'u-x' } }]), '3\n'],
    ['has no command for it', list(null, []), '4\n'],
    ['removes it', list(null, [], ['home']), '5\n'],
  ] as const) {
    await applyClaudeLogins(next, p);
    fs.appendFileSync(transcript, line);
    await syncView(view);
    t.check(
      fs.lstatSync(path.join(view.viewDir, 'projects')).isSymbolicLink(),
      'the links are there after a list that ' + what,
    );
  }
  t.equal(
    fs.readFileSync(path.join(p.mainDir, 'projects', 'p', 's.jsonl'), 'utf8'),
    '1\n2\n3\n4\n5\n',
    'and the transcript has all its lines',
  );
}

async function starting(t: Harness): Promise<void> {
  t.section('which account a tab would use');
  const p = places(t, 'start');
  const home = sub('home');
  write(t, own(p, 'home'), 'home', 'home');
  await applyClaudeLogins(list(null, [home]), p);
  await prepareView(viewOf(p, home));
  t.equal(await startCheck(home, p), 'start', 'the login laid in the folder starts');

  // Renewed, and the window closed before anything looked.
  write(t, own(p, 'home'), 'home-renewed', null, 200);
  const q = reboot(t, p, 'start');
  await applyClaudeLogins(list(null, [home]), q);
  await prepareView(viewOf(q, home));
  t.equal(await startCheck(home, q), 'start', 'a renewed token starts in the next sandbox');

  write(t, own(p, 'home'), 'x', 'x', 300);
  t.equal(await startCheck(home, q), 'different', 'another account in the pair');
  t.writeJson(path.join(own(p, 'home'), '.claude.json'), {});
  t.equal(await startCheck(home, q), 'unknown', 'a pair that names nobody');
  t.equal(await startCheck({ ...home, account: undefined }, q), 'start', 'a login saved without identity starts');
  t.write(path.join(own(p, 'home'), '.claude.json'), '{ half');
  t.equal(await startCheck(home, q), 'unknown', 'an unreadable state file refuses');
  t.writeJson(path.join(own(p, 'home'), '.credentials.json'), {});
  t.equal(await startCheck(home, q), 'ended', 'no token: the login has ended');

  const settings = path.join(t.dir('start', 'settings'), 'settings.json');
  const found = async (value: unknown, of: ClaudeLogin): Promise<boolean> => {
    t.writeJson(settings, value);
    return (await otherSignIn(of, [settings])) !== null;
  };
  t.equal(
    [
      await found({ env: { ANTHROPIC_API_KEY: KEY } }, key),
      await found({ env: { ANTHROPIC_API_KEY: KEY + 'x' } }, key),
      await found({ env: { ANTHROPIC_AUTH_TOKEN: 't' } }, home),
      await found({ apiKeyHelper: 'h' }, home),
      await found({ env: { FOO: '1' } }, home),
    ],
    [false, true, true, true, false],
    'settings that would sign the tab in as something else are found',
  );
  // A view's settings.json is a link to the main one.
  t.writeJson(settings, { env: { FOO: '1' } });
  const linked = path.join(t.dir('start', 'linked'), 'settings.json');
  fs.symlinkSync(settings, linked, 'file');
  t.equal(await otherSignIn(home, [linked]), null, 'a linked settings file is read, not refused');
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
  const expected = (login: ClaudeLogin): NodeJS.ProcessEnv => ({
    PATH: 'p',
    CLAUDE_CONFIG_DIR: configOf(p, login.folder),
    CLAUDE_SECURESTORAGE_CONFIG_DIR: linkOf(p, login.folder),
    CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(p.mainDir, 'plugins'),
  });
  t.equal(loginEnv(base, sub('alt'), p), expected(sub('alt')), 'a subscription: no token of any other');
  t.equal(loginEnv(base, key, p), { ...expected(key), ANTHROPIC_API_KEY: KEY }, 'a key login: its key');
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
  t.section('commands, and what is kept');
  const planned = planLoginShims([sub('alt'), key, { ...sub('mem'), name: 'Other' }], new Set(['claude-mem']), runner);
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

  const p = places(t, 'kept');
  await applyClaudeLogins(list(null, [sub('alt'), key]), p);
  await prepareView(viewOf(p, key));
  t.check(!contents(p.stateRoot).includes(KEY), 'no key in the kept state folder');
}

export const claudeLoginsGuestSuite: Suite = {
  name: 'claude-logins-guest',
  title: 'saved Claude logins in the sandbox: junctions, the start environment, commands',
  run: async (t) => {
    await takeOver(t);
    await release(t);
    await views(t);
    await starting(t);
    await starts(t);
    await commands(t);
  },
};
