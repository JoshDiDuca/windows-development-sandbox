// Live: compiles GitShim.cs with the .NET Framework compiler and runs real git through it in a scratch repository,
// as git.exe and through Git Bash, in each git access mode.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findOnPath } from '../core/util/index.js';
import { hasConfigHooks, writeGitHooks } from '../guest/setup/attribution.js';
import { sandboxScriptsDir } from '../shared/scripts.js';
import { CSC } from './support/live.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

export const liveGitSuite: Suite = {
  name: 'live-git',
  runsEntries: ['src/guest/entries/gitguard.ts'],
  covers: ['sandbox/csharp/GitShim.cs'],
  title: 'live: the git access guard (compiled git.exe stand-in, Git Bash)',
  live: true,
  run: async (t, f) => {
    const realGit = findOnPath(['git.exe']);
    if (!realGit) {
      t.skip('git guard (no git.exe on PATH)');
      return;
    }
    const gen = await f.launch();
    const shimDir = t.dir('gitshim');
    const compiled = spawnSync(
      CSC,
      [
        '/nologo',
        '/optimize',
        '/out:' + path.join(shimDir, 'git.exe'),
        path.join(gen.launchPath, 'sandbox', 'csharp', 'GitShim.cs'),
      ],
      { encoding: 'utf8' },
    );
    t.check(
      compiled.status === 0,
      'GitShim.cs compiles with the .NET Framework compiler',
      compiled.stdout + compiled.stderr,
    );
    if (compiled.status !== 0) return;

    const repo = t.dir('guard-repo');
    spawnSync(realGit, ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello');
    const guard = path.join(gen.launchPath, 'runtime', 'gitguard.js');
    const env = (access: string): NodeJS.ProcessEnv => ({
      ...process.env,
      PATH: shimDir + path.delimiter + process.env.PATH,
      AGENT_GIT_ACCESS: access,
      AGENT_REAL_GIT: access === 'readonly' ? realGit : '',
      AGENT_GUARD_NODE: process.execPath,
      AGENT_GUARD_SCRIPT: guard,
      GIT_CONFIG_NOSYSTEM: '1',
    });
    // `git` is found through PATH, where the shim comes first (that is the point of the test).
    const git = (access: string, args: string[]) =>
      spawnSync('git', args, { cwd: repo, env: env(access), encoding: 'utf8' });

    t.section('git.exe stand-in');
    const status = git('readonly', ['status', '--porcelain']);
    t.check(
      status.status === 0 && status.stdout.includes('a.txt'),
      'readonly: `git status` works through the git.exe stand-in (exact arguments preserved)',
      'exit ' + status.status + ' ' + status.stdout + status.stderr,
    );
    const add = git('readonly', ['add', 'a.txt']);
    t.check(add.status === 128, 'readonly: `git add` is refused with exit code 128', 'exit ' + add.status);
    t.includes(add.stderr, 'read-only', 'readonly: the refusal says why');
    t.includes(
      git('readonly', ['status', '--porcelain']).stdout,
      '??',
      'readonly: after the refused `git add` nothing has changed',
    );
    const none = git('none', ['status']);
    t.check(
      none.status === 128 && none.stderr.includes('disabled'),
      'none: every git call is refused',
      'exit ' + none.status + ' ' + none.stderr,
    );

    t.section('Git Bash');
    const gitRoot = path.dirname(path.dirname(realGit));
    const bash = [path.join(gitRoot, 'bin', 'bash.exe'), path.join(gitRoot, 'usr', 'bin', 'bash.exe')].find((b) =>
      fs.existsSync(b),
    );
    if (!bash) {
      t.skip('Git Bash check (no bash.exe next to git)');
      return;
    }
    const posix = (p: string): string => p.replace(/\\/g, '/');
    const bashEnv = t.write(
      t.at('gitshim', 'bashenv.sh'),
      'git() { "' + posix(process.execPath) + '" "' + posix(guard) + '" "$@"; }\nexport -f git\n',
    );
    const viaBash = spawnSync(bash, ['-c', 'git commit -m x'], {
      cwd: repo,
      env: { ...env('readonly'), BASH_ENV: posix(bashEnv) },
      encoding: 'utf8',
    });
    t.check(
      viaBash.status === 128 && viaBash.stderr.includes('read-only'),
      'readonly: git inside Git Bash goes through the guard too (BASH_ENV)',
      'exit ' + viaBash.status + ' ' + viaBash.stderr,
    );
  },
};

async function checkGitHooks(t: Harness, realGit: string, configHooks: boolean): Promise<void> {
  const mode = configHooks ? 'config' : 'path';
  const hooks = t.dir('attribution-hooks-' + mode);
  const settings = await writeGitHooks(hooks, path.join(sandboxScriptsDir(), 'githooks'), configHooks);
  const set = settings.flatMap(([key, value]) => ['-c', key + '=' + value]);
  t.section(configHooks ? 'hook in the git configuration' : 'hooks through core.hooksPath');
  // Only this config: never the real global or system git config.
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: t.write(t.at('attribution-hooks-cfg-' + mode, 'gitconfig'), ''),
  };
  const git = (cwd: string, ...args: string[]) =>
    spawnSync(realGit, [...set, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
      cwd,
      env,
      encoding: 'utf8',
    });
  const message =
    'Add a thing\n\nBody.\n\nCo-authored-by: Alice <alice@example.com>\n' +
    'Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>\n\n' +
    '🤖 Generated with [Claude Code](https://claude.com/claude-code)\n';
  const msgFile = t.write(t.at('attribution-hooks-cfg-' + mode, 'msg.txt'), message);

  t.section('no hook in the repo');
  const plain = t.dir('hooks-plain-' + mode);
  git(plain, 'init', '-q');
  fs.writeFileSync(path.join(plain, 'a.txt'), 'a');
  git(plain, 'add', 'a.txt');
  const made = git(plain, 'commit', '-q', '-F', msgFile);
  const body = git(plain, 'log', '-1', '--format=%B').stdout;
  t.check(made.status === 0, 'the commit goes through', made.stderr);
  t.check(
    body.includes('Co-authored-by: Alice') && !/claude|anthropic|generated with/i.test(body),
    'the Claude trailer and the Generated with line are gone, the human co-author stays',
    body,
  );

  t.section("the repo's own hooks");
  const own = t.dir('hooks-own-' + mode);
  git(own, 'init', '-q');
  const dir = path.join(own, '.git', 'hooks');
  fs.writeFileSync(
    path.join(dir, 'commit-msg'),
    '#!/bin/sh\ngrep -qi claude "$1" && exit 7\necho "$1" > "$(dirname "$0")/ran-commit-msg"\nexit 0\n',
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(dir, 'pre-commit'), '#!/bin/sh\n[ -f blocked ] && exit 3\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(own, 'a.txt'), 'a');
  git(own, 'add', 'a.txt');
  const chained = git(own, 'commit', '-q', '-F', msgFile);
  t.check(
    chained.status === 0 && fs.existsSync(path.join(dir, 'ran-commit-msg')),
    "the repo's commit-msg hook still runs, and it sees the message already cleaned",
    'exit ' + chained.status + ' ' + chained.stderr,
  );
  fs.writeFileSync(path.join(own, 'blocked'), '');
  fs.writeFileSync(path.join(own, 'b.txt'), 'b');
  git(own, 'add', 'b.txt');
  const refused = git(own, 'commit', '-q', '-m', 'second');
  t.check(refused.status !== 0, "the repo's pre-commit hook can still refuse a commit (its exit code is kept)");
}

/**
 * Live: the sandbox's git hook strips AI attribution and the repo's own hooks still run, both ways it is installed: in
 * the configuration (Git 2.54 and later) and through core.hooksPath.
 */
export const liveGitHooksSuite: Suite = {
  name: 'live-git-hooks',
  title: 'live: git hooks remove AI attribution and keep the repo hooks working',
  live: true,
  run: async (t) => {
    const realGit = findOnPath(['git.exe']);
    if (!realGit) {
      t.skip('git hooks (no git.exe on PATH)');
      return;
    }
    const version = spawnSync(realGit, ['--version'], { encoding: 'utf8' }).stdout;
    if (hasConfigHooks(version)) await checkGitHooks(t, realGit, true);
    else t.skip('hooks in the git configuration (' + version.trim() + ' is older than 2.54)');
    await checkGitHooks(t, realGit, false);
  },
};
