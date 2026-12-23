// Agent accounts: names, commands, the store, environments and shims. Temp folders only.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from '../core/config/defaults.js';
import {
  ACCOUNT_KINDS,
  AgentAccountStore,
  KNOWN_COMMANDS,
  NOT_SUPPORTED,
  RESERVED_NAMES,
  accountCommand,
  accountEnv,
  accountKind,
  accountShimText,
  accountTable,
  joinPasted,
  agentsTable,
  cleanToken,
  commandProblem,
  legacyArguments,
  nameProblem,
  planShims,
  syncShims,
  type Account,
  type TokenKind,
} from '../guest/agents/agent-accounts.js';
import type { Suite } from './support/suite.js';

const runner = { node: 'C:\\n\\node.exe', script: 'C:\\r\\agent-account.js' };
const CLAUDE_TOKEN = 'sk-ant-oat01-' + 'a'.repeat(20);
const H = DEFAULTS.harnesses;

export const agentAccountsSuite: Suite = {
  name: 'agent-accounts',
  covers: ['src/guest/entries/agent-account.ts'],
  title: 'agent accounts: names, commands, the store, environments and shims',
  run: async (t) => {
    t.section('names');
    t.check(
      ['personal', 'work-2', 'a', 'a'.repeat(32)].every((n) => nameProblem(n) === null),
      'kebab-case names are fine',
    );
    t.check(
      ['', 'Personal', 'a_b', '-a', 'a-', 'a--b', 'a'.repeat(33), 'ä', 'a b', '..'].every(
        (n) => nameProblem(n) !== null,
      ),
      'capitals, underscores, edge or double hyphens, long and non-ASCII names are refused',
    );
    t.check(
      RESERVED_NAMES.every((n) => nameProblem(n) !== null),
      'command words are reserved',
    );

    t.section('commands');
    t.equal(
      accountCommand('claude', H.claude!, 'personal'),
      'claude-personal',
      'the command is the agent word, a hyphen, the name',
    );
    t.equal(accountCommand('continue', H.continue!, 'work'), 'cn-work', 'continue starts with cn');
    const taken = new Set<string>(KNOWN_COMMANDS);
    t.check(commandProblem('claude-mem', taken) !== null, 'a name that makes an existing command is refused');
    t.check(commandProblem('claude-alt', taken) === null, 'a free command is fine');

    t.section('kinds');
    t.check(
      Object.keys(ACCOUNT_KINDS).every((k) => Object.hasOwn(H, k)),
      'every supported agent is one the sandbox installs',
    );
    t.check(
      accountKind('opencode') === null && !!NOT_SUPPORTED.opencode,
      'opencode cannot have accounts, with a reason',
    );
    t.check(accountKind('toString') === null && accountKind('constructor') === null, 'only own entries count');

    t.section('tokens');
    t.equal(
      joinPasted('\u001b[200~sk-ant-oat01-aaaa\r\n   bbbb\r\ncccc\u001b[201~\r\n'),
      'sk-ant-oat01-aaaabbbbcccc',
      'a token pasted over several lines is put back together',
    );
    const claude = accountKind('claude') as TokenKind;
    const amp = accountKind('amp') as TokenKind;
    t.check(cleanToken(claude, ' ' + CLAUDE_TOKEN + '\n') === CLAUDE_TOKEN, 'a Claude token is accepted and trimmed');
    t.check(
      cleanToken(claude, 'sk-ant-api03-' + 'a'.repeat(20)) === null &&
        cleanToken(claude, CLAUDE_TOKEN + ' x') === null &&
        cleanToken(claude, 'sk-ant-oat01-' + 'a'.repeat(500)) === null,
      'api keys, spaces and 501+ characters are refused',
    );
    t.check(
      cleanToken(amp, 'x'.repeat(30)) !== null && cleanToken(amp, 'x'.repeat(10)) === null,
      'tokens are checked per agent',
    );

    t.section('store');
    const root = t.at('store');
    const warnings: string[] = [];
    const store = new AgentAccountStore(root, (m) => warnings.push(m));
    t.equal(await store.list(), [], 'an empty root has no accounts');
    await store.save('claude', 'personal', CLAUDE_TOKEN);
    t.equal((await store.get('claude', 'personal'))?.token, CLAUDE_TOKEN, 'a saved account comes back');
    await store.save('claude', 'personal', CLAUDE_TOKEN + 'z');
    t.equal((await store.list()).length, 1, 'saving again replaces the account');
    const msg = await t.thrownMessage(() => store.save('claude', 'x', 'secret-value-not-a-token'));
    t.check(msg !== '' && !msg.includes('secret-value'), 'an error never contains the token');
    await store.save('codex', 'work', null);
    t.check(fs.existsSync(path.join(store.homeDir('codex', 'work'))), 'a home account gets its home folder');
    await store.save('crush', 'a', null);
    t.check(
      fs.existsSync(path.join(store.homeDir('crush', 'a'), 'config')) &&
        fs.existsSync(path.join(store.homeDir('crush', 'a'), 'data')),
      'crush gets config and data folders',
    );
    t.writeJson(path.join(root, 'claude', 'bad', 'account.json'), { agent: 'claude', name: 'bad' });
    t.write(path.join(root, 'claude', 'big', 'account.json'), ' '.repeat(70 * 1024));
    t.writeJson(path.join(root, 'claude', 'mismatch', 'account.json'), {
      agent: 'claude',
      name: 'other',
      savedAt: 'x',
      token: CLAUDE_TOKEN,
    });
    t.writeJson(path.join(root, 'codex', 'tok', 'account.json'), {
      agent: 'codex',
      name: 'tok',
      savedAt: 'x',
      token: CLAUDE_TOKEN,
    });
    t.dir('store', 'opencode', 'x');
    warnings.length = 0;
    const listed = await store.list();
    t.equal(
      listed.map((a) => a.agent + '/' + a.name),
      ['claude/personal', 'codex/work', 'crush/a'],
      'invalid, oversized, mismatched and wrong-kind accounts are skipped',
    );
    t.check(warnings.length === 4 && warnings.every((w) => !w.includes('sk-ant')), 'four warnings, none with a token');
    t.check(
      (await store.remove('codex', 'work')) && !fs.existsSync(store.folder('codex', 'work')),
      'remove deletes the folder',
    );
    t.check(
      !(await store.remove('codex', 'nope')) && !(await store.remove('codex', '..')),
      'removing nothing is false',
    );

    t.section('migration');
    const legacy = t.dir('legacy');
    const old = (name: string): string =>
      JSON.stringify({ name, token: 'sk-ant-oat01-' + name.padEnd(20, 'q'), savedAt: '2026-01-01T00:00:00Z' });
    t.write(path.join(legacy, 'Main.json'), old('Main'));
    t.write(path.join(legacy, 'alt_2.json'), old('alt_2'));
    t.write(path.join(legacy, 'bad.json'), '{"name":"bad","token":"x"}');
    const mroot = t.at('migrated');
    const mwarn: string[] = [];
    const mstore = new AgentAccountStore(mroot, (m) => mwarn.push(m));
    await mstore.migrateLegacy(legacy);
    t.equal(
      (await mstore.list()).map((a) => a.name),
      ['alt-2', 'main'],
      'old accounts move, names lowercased and _ to -',
    );
    t.equal(fs.readdirSync(legacy), ['bad.json'], 'moved files are gone, the unreadable one stays');
    t.equal(mwarn.length, 1, 'one warning for the unreadable one');
    await mstore.migrateLegacy(legacy);
    t.equal([(await mstore.list()).length, mwarn.length], [2, 2], 'migration runs again safely');

    t.section('environment');
    const account = (agent: string, name: string, token?: string): Account => ({
      agent,
      name,
      savedAt: 'x',
      kind: accountKind(agent)!,
      ...(token ? { token } : {}),
    });
    const base: NodeJS.ProcessEnv = { anthropic_api_key: 'k', ANTHROPIC_AUTH_TOKEN: 'k', PATH: 'p' };
    const dirs = { home: 'C:\\s\\home', local: 'C:\\n\\local' };
    const cenv = accountEnv(base, account('claude', 'personal', CLAUDE_TOKEN), dirs);
    t.equal(
      cenv,
      { PATH: 'p', CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN },
      'Claude: the token, and nothing that outranks it',
    );
    t.equal(
      accountEnv({ Claude_SecureStorage_Config_Dir: 'x' }, account('claude', 'personal', CLAUDE_TOKEN), dirs),
      { CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN },
      'Claude: nor the login file of the tab it was started in',
    );
    t.equal(Object.keys(base).length, 3, 'the caller environment is not changed');
    const xenv = accountEnv({ codex_home: 'old', OPENAI_API_KEY: 'k', PATH: 'p' }, account('codex', 'work'), dirs);
    t.equal(
      xenv,
      { PATH: 'p', CODEX_HOME: 'C:\\s\\home', CODEX_SQLITE_HOME: path.join('C:\\n\\local', 'sqlite') },
      "Codex: its own folder, its database on the sandbox's disk",
    );
    t.equal(
      accountEnv(
        { GH_TOKEN: 'a', github_token: 'b', COPILOT_GITHUB_TOKEN: 'c', PATH: 'p' },
        account('copilot', 'w'),
        dirs,
      ),
      { PATH: 'p', COPILOT_HOME: 'C:\\s\\home' },
      'Copilot: the GitHub token variables are removed',
    );
    t.equal(
      accountEnv({}, account('crush', 'w'), dirs),
      { CRUSH_GLOBAL_CONFIG: path.join('C:\\s\\home', 'config'), CRUSH_GLOBAL_DATA: path.join('C:\\s\\home', 'data') },
      'Crush: both variables point below home',
    );

    t.section('shims');
    t.equal(
      accountShimText('codex', 'work', runner),
      '@rem agent-account codex work\r\n@"C:\\n\\node.exe" "C:\\r\\agent-account.js" run codex work %*\r\n',
      'a shim is the marker and one run line',
    );
    const accounts = [
      account('claude', 'personal', CLAUDE_TOKEN),
      account('codex', 'work'),
      account('amp', 'x', 'x'.repeat(30)),
    ];
    const agents = { claude: H.claude!, codex: H.codex! };
    const plan = planShims(accounts, agents, new Set(), runner);
    t.equal(
      plan.shims.map((s) => s.file).sort(),
      [
        'claude-personal',
        'claude-personal.cmd',
        'claude-user-personal',
        'claude-user-personal.cmd',
        'codex-work',
        'codex-work.cmd',
      ],
      'only configured agents get commands; Claude keeps its old command too',
    );
    t.equal(
      plan.skipped.map((s) => s.account.agent),
      ['amp'],
      'an agent that is off is skipped',
    );
    t.equal(
      planShims(accounts, agents, new Set(['codex-work']), runner)
        .skipped.map((s) => s.account.agent)
        .sort(),
      ['amp', 'codex'],
      'a taken command is skipped',
    );
    const clash = planShims(
      [account('claude', 'user-x', CLAUDE_TOKEN), account('claude', 'x', CLAUDE_TOKEN)],
      agents,
      new Set(),
      runner,
    );
    t.equal(
      clash.shims.map((s) => s.file).sort(),
      [
        'claude-user-user-x',
        'claude-user-user-x.cmd',
        'claude-user-x',
        'claude-user-x.cmd',
        'claude-x',
        'claude-x.cmd',
      ],
      'an old alias never replaces an account command',
    );
    const saved = planShims(accounts, agents, new Set(), runner, new Set(['claude-personal']));
    t.equal(
      saved.shims.map((s) => s.file).sort(),
      ['claude-user-personal', 'claude-user-personal.cmd', 'codex-work', 'codex-work.cmd'],
      "a saved login's command wins: the account of that name keeps only claude-user-<name>",
    );

    const bin = t.dir('bin');
    t.write(path.join(bin, 'codex.cmd'), '@echo codex\r\n');
    t.write(path.join(bin, 'claude-mem.cmd'), '@echo mem\r\n');
    t.write(path.join(bin, 'old-gone.cmd'), '@rem agent-account claude old\r\n@echo x\r\n');
    t.write(path.join(bin, 'claude-user-old.cmd'), '@claude-user old %*\r\n');
    t.write(path.join(bin, 'claude-old'), '#!/bin/sh\n# agent-account\nexec x "$@"\n');
    const kept = await syncShims(bin, [...plan.shims, { file: 'codex.cmd', text: 'overwrite' }]);
    t.equal(
      fs.readdirSync(bin).sort(),
      [
        'claude-mem.cmd',
        'claude-personal',
        'claude-personal.cmd',
        'claude-user-personal',
        'claude-user-personal.cmd',
        'codex-work',
        'codex-work.cmd',
        'codex.cmd',
      ],
      'old shims go; files the sandbox did not write stay',
    );
    t.check(
      fs.readFileSync(path.join(bin, 'codex.cmd'), 'utf8') === '@echo codex\r\n' && kept[0] === 'codex.cmd',
      'a foreign file is never overwritten',
    );

    t.section('text');
    const table = accountTable(listed, (a) => a.agent + '-' + a.name);
    t.check(
      table.includes('personal') && table.includes('claude-personal') && !table.includes('sk-ant'),
      'the table lists accounts, no token',
    );
    t.equal(
      accountTable([], () => ''),
      'No accounts saved. Add one with: agent-account add <agent> <name>',
      'the empty table says how to add',
    );
    const agentsText = agentsTable();
    t.check(
      Object.keys(ACCOUNT_KINDS).every((k) => agentsText.includes(k)) && agentsText.includes('opencode'),
      'agents lists every kind and why opencode cannot',
    );

    t.section('claude-user');
    t.equal(legacyArguments([]), ['list', 'claude'], 'no arguments lists');
    t.equal(legacyArguments(['list']), ['list', 'claude'], 'list lists Claude accounts');
    t.equal(
      legacyArguments(['add', 'n', '--token-stdin']),
      ['add', 'claude', 'n', '--token-stdin'],
      'add keeps its arguments',
    );
    t.equal(legacyArguments(['remove', 'n']), ['remove', 'claude', 'n'], 'remove names Claude');
    t.equal(legacyArguments(['--help']), ['help'], 'help is help');
    t.equal(
      legacyArguments(['Main', '-p', 'x']),
      ['run', 'claude', 'Main', '-p', 'x'],
      'a name runs Claude with the rest',
    );
  },
};
