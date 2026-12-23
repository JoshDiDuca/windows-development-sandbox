// Saved Claude logins as their own commands: which command a name gets, which login in a .credentials.json is usable,
// and that a project file cannot hand them to the sandbox.
import os from 'node:os';
import { DEFAULTS } from '../core/config/index.js';
import { applyOverrides, normalizeOverrides } from '../core/local-config/index.js';
import type { Config } from '../core/types.js';
import { loginCommands, usableLogin, withLogin, withoutLogin } from '../shared/accounts/index.js';
import type { Suite } from './support/suite.js';

export const claudeLoginsSuite: Suite = {
  name: 'claude-logins',
  title: 'saved Claude logins as claude-<name>: command names, usable logins, the setting',
  run: (t) => {
    t.section('command names');
    const of = (...names: string[]): unknown[] => {
      const commands = loginCommands(names);
      return names.map((n) => {
        const c = commands.get(n);
        return c && 'command' in c ? c.command : null;
      });
    };
    t.equal(
      of('Main_New', '--Alt--new_', 'api-key', 'mcp'),
      ['claude-main-new', 'claude-alt-new', 'claude-api-key', 'claude-mcp'],
      'lowercase, _ as -, runs of - as one, none at the ends',
    );
    t.equal(
      of('mem', 'code', 'User', 'desktop', 'user_work', '___', 'users'),
      [null, null, null, null, null, null, 'claude-users'],
      'commands that belong to something else, and a name with nothing left, get none',
    );
    t.equal(
      [of('work_1', 'Work-1'), of('Work-1', 'work_1')],
      [
        [null, 'claude-work-1'],
        ['claude-work-1', null],
      ],
      'two names with one command: the first by name gets it, in whatever order they are given',
    );

    t.section('the login keys');
    t.equal(
      [
        usableLogin({ claudeAiOauth: { refreshToken: '', accessToken: '', expiresAt: 5 } }),
        usableLogin({ claudeAiOauth: {} }),
        usableLogin({ mcpOAuth: {} }),
        usableLogin(null),
        usableLogin({ claudeAiOauth: { refreshToken: 'fake', expiresAt: 5 } }),
        usableLogin({ claudeAiOauth: { accessToken: 'fake' } }),
      ],
      [null, null, null, null, { refreshToken: 'fake', expiresAt: 5 }, { refreshToken: null, expiresAt: null }],
      'blank or missing tokens are no login',
    );
    const current = { claudeAiOauth: { refreshToken: 'old' }, organizationUuid: 'o', mcpOAuth: { linear: 'fake' } };
    t.equal(
      [
        withLogin(current, { claudeAiOauth: { refreshToken: 'new' }, mcpOAuth: { other: 'x' } }),
        withoutLogin(current),
        withoutLogin({ claudeAiOauth: {} }),
      ],
      [
        { mcpOAuth: { linear: 'fake' }, claudeAiOauth: { refreshToken: 'new' } },
        { mcpOAuth: { linear: 'fake' } },
        null,
      ],
      'only the login keys move; MCP server sign-ins stay where they are',
    );

    t.section('the setting');
    const off: Config = { ...DEFAULTS, claudeProfile: { ...DEFAULTS.claudeProfile, loginCommands: false } };
    const asked = normalizeOverrides({ claudeProfile: { loginCommands: true } }, os.tmpdir(), 'test');
    t.equal(
      applyOverrides(off, asked).claudeProfile.loginCommands,
      false,
      'a project file cannot hand the saved logins to a sandbox you turned it off for',
    );
  },
};
