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
  noteOwner,
  readClaudeLogins,
  saysLoggedIn,
  viewOf,
  type LoginPlaces,
} from '../guest/agents/claude-logins.js';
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
  };
}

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
  const logins: ClaudeLogins = { active: 'main', logins: [sub('main', 'main'), sub('alt', 'alt'), key] };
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
  t.check(!fs.existsSync(own('gone')), 'a login that is not on the list loses its folder');

  // The PC switched to alt, and a tab of main renewed in between: its copy waits in main's own folder.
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
    t.writeJson(path.join(own('alt'), '.credentials.json'), credentials('alt-' + what, 100));
    await applyClaudeLogins({ ...logins, active: 'alt' }, p);
    t.equal(
      [token(t, p.mainDir), token(t, linkOf(p, 'main'))],
      ['rt-alt-' + what, 'rt-main'],
      'a ' + what + ' main file takes the active login, and another login keeps its own',
    );
  }

  await applyClaudeLogins({ active: null, logins: [] }, p);
  t.equal(fs.readdirSync(path.join(p.localRoot, 'links')), [], 'an empty list removes every junction');
  t.equal(token(t, p.mainDir), 'rt-alt-empty', 'and leaves the main folder');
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
  await applyClaudeLogins({ active: null, logins: [sub('alt', 'alt'), key] }, p);
  t.check(!contents(p.stateRoot).includes(KEY), 'no key in the kept state folder');
  t.writeJson(path.join(p.stateRoot, 'alt', '.credentials.json'), credentials('alt', 100));
  t.writeJson(path.join(viewOf(p, 'alt').viewDir, '.claude.json'), { oauthAccount: { accountUuid: 'u' } });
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
    await starts(t);
    await commands(t);
  },
};
