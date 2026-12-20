// Claude accounts: the store, names, the shims and the environment a launch gets. Temp folders only.
import fs from 'node:fs';
import path from 'node:path';
import {
  ClaudeUserStore,
  accountEnv,
  accountShimText,
  accountTable,
  nameProblem,
  syncAccountShims,
} from '../guest/agents/claude-users.js';
import type { Suite } from './support/suite.js';

const TOKEN = 'sk-ant-oat01-abcdef';

export const claudeUsersSuite: Suite = {
  name: 'claude-users',
  covers: ['src/guest/entries/claude-user.ts', 'src/guest/agents/claude-user.ts'],
  title: 'claude-user: saved Claude accounts and their commands',
  run: (t) => {
    const dir = t.at('claude-users');
    const bin = t.dir('claude-users-bin');
    const warnings: string[] = [];
    const store = new ClaudeUserStore(dir, (m) => warnings.push(m));

    t.section('names');
    t.check(nameProblem('main') === null && nameProblem('alt-2_x') === null, 'plain names are fine');
    t.check(
      ['', 'a b', 'a/b', 'x'.repeat(41), 'ÄÖ'].every((n) => nameProblem(n) !== null),
      'empty, spaced, path-like, long and non-ASCII names are refused',
    );
    t.check(
      ['add', 'List', 'REMOVE', 'help'].every((n) => nameProblem(n) !== null),
      'command words are reserved',
    );

    t.section('the store');
    t.equal(store.list(), [], 'no folder: no accounts');
    store.save('Main', TOKEN);
    t.equal(store.get('main')?.token, TOKEN, 'a saved account is found by name, in any case');
    await_throws(t, () => store.save('MAIN2', 'nope'), 'a token that is not a Claude token is refused');
    t.check(
      !(() => {
        try {
          store.save('x', 'secret-value');
        } catch (e) {
          return String(e).includes('secret-value');
        }
        return false;
      })(),
      'an error never contains the token',
    );
    store.save('main', TOKEN + 'z');
    t.equal(store.list().length, 1, 'the same name (any case) replaces the account');
    t.write(path.join(dir, 'bad.json'), '{"name":"bad","token":"x"}');
    t.write(path.join(dir, 'big.json'), ' '.repeat(70 * 1024));
    t.equal(
      store.list().map((u) => u.name),
      ['Main'],
      'invalid and oversized files are skipped',
    );
    t.check(warnings.length >= 2, 'each skipped file is warned about');

    t.section('commands');
    t.equal(accountShimText('alt'), '@claude-user alt %*\r\n', 'the shim runs claude-user with the name');
    store.save('alt', TOKEN);
    syncAccountShims(
      bin,
      store.list().map((u) => u.name),
    );
    t.write(path.join(bin, 'claude-user-gone.cmd'), 'old');
    syncAccountShims(
      bin,
      store.list().map((u) => u.name),
    );
    t.equal(
      fs.readdirSync(bin).sort(),
      ['claude-user-Main.cmd', 'claude-user-alt.cmd'],
      'one shim per account, stale ones removed',
    );
    t.check(store.remove('alt') && !store.remove('alt'), 'remove reports whether the account existed');
    syncAccountShims(
      bin,
      store.list().map((u) => u.name),
    );
    t.equal(fs.readdirSync(bin), ['claude-user-Main.cmd'], 'a removed account loses its shim');
    t.includes(accountTable(store.list()), 'Main', 'the table lists accounts');

    t.section('launch environment');
    const env = accountEnv(
      { PATH: 'p', ANTHROPIC_API_KEY: 'k', anthropic_auth_token: 'a', CLAUDE_CONFIG_DIR: 'c' },
      TOKEN,
    );
    t.equal(
      env,
      { PATH: 'p', CLAUDE_CONFIG_DIR: 'c', CLAUDE_CODE_OAUTH_TOKEN: TOKEN },
      'the token is set, API key variables are removed, the rest passes through',
    );
  },
};

function await_throws(t: Parameters<Suite['run']>[0], fn: () => unknown, name: string): void {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  t.check(threw, name);
}
