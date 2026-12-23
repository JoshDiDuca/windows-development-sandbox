// Repository guard (zero-click code execution on this PC): after the sandbox ran, hooks, program-running git config
// and commands planted in the repository are quarantined before anything on this PC can run them.
import fs from 'node:fs';
import path from 'node:path';
import {
  clearStaleLocks,
  isMarked,
  LONGEST_WAIT_MS,
  markFromSandbox,
  MissedChanges,
  QUIET_MS,
  RepoGuard,
  TIME_MARGIN_MS,
  watchAndMark,
  watchedProjects,
  watchProject,
} from '../host/guard/index.js';
import { unseenRun } from '../host/life/index.js';
import type { Suite } from './support/suite.js';

const repoGuard = new RepoGuard();

export const repoGuardSuite: Suite = {
  name: 'repo-guard',
  title: 'repository guard (hooks, git config, planted commands, replaced .git)',
  run: async (t) => {
    const readConfig = (repo: string): string => fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8');
    const disabled = (keyPattern: string): RegExp => new RegExp('# \\[agent-sandbox\\] disabled.*' + keyPattern);

    t.section('hooks and git config');
    const repo = t.at('repo');
    t.write(
      path.join(repo, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://example.com/x.git\n',
    );
    t.write(path.join(repo, '.git', 'hooks', 'pre-commit.sample'), 'sample');
    t.write(path.join(repo, '.git', 'hooks', 'pre-push'), 'existing hook');
    const before = repoGuard.snapshot(repo)!;
    t.write(path.join(repo, '.git', 'hooks', 'post-checkout'), 'calc.exe');
    t.write(path.join(repo, '.git', 'hooks', 'pre-push'), 'changed hook');
    fs.appendFileSync(
      path.join(repo, '.git', 'config'),
      '[core]\n\tfsmonitor = calc.exe\n\tsshCommand = evil\n[include]\n\tpath = C:/evil.cfg\n[branch "feature"]\n\tremote = origin\n',
    );
    const findings = repoGuard.guard(repo, before);
    t.check(
      !fs.existsSync(path.join(repo, '.git', 'hooks', 'post-checkout')) &&
        !fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-push')) &&
        fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit.sample')) &&
        findings.filter((x) => x.kind === 'hook').length === 2,
      'new and changed git hooks are quarantined and reported; samples are left alone',
    );
    const config = readConfig(repo);
    t.check(
      disabled('fsmonitor').test(config) &&
        disabled('sshCommand').test(config) &&
        disabled('path = C:/evil').test(config) &&
        /^\tremote = origin$/m.test(config) &&
        /^\turl = https/m.test(config),
      'git config: fsmonitor, sshCommand and an [include] of an outside file are disabled; harmless lines stay',
      config,
    );
    t.equal(repoGuard.guard(repo, before).length, 0, 'the guard is idempotent');

    t.section('planted commands and tricks');
    const repo2 = t.at('repo2');
    t.write(path.join(repo2, '.git', 'config'), '[core]\n\tbare = false\n');
    t.write(path.join(repo2, 'build.cmd'), 'echo legit');
    const before2 = repoGuard.snapshot(repo2);
    const planted = ['node.exe', 'git.cmd', 'sandbox.cmd', 'opencode.ps1'];
    for (const name of planted) t.write(path.join(repo2, name), name === 'node.exe' ? 'MZ' : 'calc');
    t.write(path.join(repo2, '.git', 'commondir'), 'C:/evil');
    fs.appendFileSync(path.join(repo2, '.git', 'config'), '[core] fsmonitor = calc.exe\n');
    const found2 = repoGuard.guard(repo2, before2);
    t.check(
      planted.every((name) => !fs.existsSync(path.join(repo2, name))) &&
        fs.existsSync(path.join(repo2, 'build.cmd')) &&
        found2.filter((x) => x.kind === 'command').length === 4 &&
        !fs.existsSync(path.join(repo2, '.git', 'commondir')) &&
        disabled('fsmonitor').test(readConfig(repo2)),
      'executables planted under command names are quarantined (other scripts stay), a planted commondir is removed, a key on a [section] line is neutralised',
    );

    t.section('a replaced or oversized .git');
    const victim = t.dir('repo-victim');
    const repo3 = t.at('repo3');
    t.write(path.join(repo3, '.git', 'config'), '[core]\n');
    const before3 = repoGuard.snapshot(repo3);
    fs.rmSync(path.join(repo3, '.git'), { recursive: true });
    fs.symlinkSync(victim, path.join(repo3, '.git'), 'junction');
    const repo4 = t.at('repo4');
    t.write(path.join(repo4, '.git', 'config'), '[core]\n');
    const before4 = repoGuard.snapshot(repo4);
    fs.appendFileSync(path.join(repo4, '.git', 'config'), '#'.repeat(5 * 1024 * 1024));
    t.check(
      repoGuard.guard(repo3, before3).some((x) => x.kind === 'git' && x.detail.includes('replaced')) &&
        repoGuard.guard(repo4, before4).some((x) => x.kind === 'git' && x.detail.includes('over 4 MB')),
      '.git replaced by a link, or a git config too big to check, is reported instead of passing',
    );

    t.section('more git config that runs programs');
    const repo5 = t.at('repo5');
    t.write(path.join(repo5, '.git', 'config'), '[alias]\n\tst = status\n');
    const before5 = repoGuard.snapshot(repo5);
    fs.appendFileSync(
      path.join(repo5, '.git', 'config'),
      '[alias]\n\tlg = !calc.exe\n\tco = checkout\n[pager]\n\tlog = calc.exe\n[diff]\n\texternal = calc.exe\n',
    );
    repoGuard.guard(repo5, before5);
    const config5 = readConfig(repo5);
    t.check(
      disabled('lg = !calc').test(config5) &&
        /^\tco = checkout$/m.test(config5) &&
        disabled('log = calc').test(config5) &&
        disabled('external = calc').test(config5),
      'git config: aliases that run a program (!), [pager] and diff.external are disabled; a plain alias stays',
      config5,
    );

    t.section('submodules and nested repositories');
    const repo6 = t.at('repo6');
    t.write(path.join(repo6, '.git', 'config'), '[core]\n');
    t.write(path.join(repo6, '.git', 'modules', 'lib', 'config'), '[core]\n');
    t.write(path.join(repo6, '.git', 'modules', 'lib', 'HEAD'), 'ref: refs/heads/main\n');
    t.write(path.join(repo6, 'tools', 'inner', '.git', 'config'), '[core]\n');
    const before6 = repoGuard.snapshot(repo6);
    t.write(path.join(repo6, '.git', 'modules', 'lib', 'hooks', 'post-checkout'), 'calc.exe');
    fs.appendFileSync(path.join(repo6, 'tools', 'inner', '.git', 'config'), '\tfsmonitor = calc.exe\n');
    t.write(path.join(repo6, 'other', '.git', 'hooks', 'pre-commit'), 'calc.exe');
    t.write(path.join(repo6, 'build', '.git', 'hooks', 'pre-commit'), 'calc.exe');
    const findings6 = repoGuard.guard(repo6, before6);
    t.check(
      !fs.existsSync(path.join(repo6, 'build', '.git', 'hooks', 'pre-commit')),
      'a repository made directly in build\\ (VS Code opens it too) is checked like any other',
    );
    t.check(
      !fs.existsSync(path.join(repo6, '.git', 'modules', 'lib', 'hooks', 'post-checkout')) &&
        disabled('fsmonitor').test(fs.readFileSync(path.join(repo6, 'tools', 'inner', '.git', 'config'), 'utf8')) &&
        !fs.existsSync(path.join(repo6, 'other', '.git', 'hooks', 'pre-commit')) &&
        findings6.some((f) => f.detail.startsWith('tools/inner/.git: ')),
      'hooks in submodules, config of nested repositories and hooks of repositories created in the sandbox are handled, findings name the repository',
    );
    const legacy = { ...before6, repos: undefined, agent: undefined };
    t.write(path.join(repo6, 'third', '.git', 'hooks', 'pre-commit'), 'yours');
    repoGuard.guard(repo6, legacy);
    t.check(
      fs.existsSync(path.join(repo6, 'third', '.git', 'hooks', 'pre-commit')),
      'a snapshot from an older version (no baseline) never moves your files',
    );

    t.section('agent and editor files');
    const repo7 = t.at('repo7');
    t.write(path.join(repo7, '.claude', 'settings.local.json'), '{ "permissions": { "allow": ["Bash(npm test)"] } }');
    t.write(path.join(repo7, '.vscode', 'settings.json'), '{\n  // comment\n  "editor.tabSize": 2\n}');
    const before7 = repoGuard.snapshot(repo7);
    t.write(
      path.join(repo7, '.claude', 'settings.local.json'),
      '{ "permissions": { "allow": ["Bash(npm test)", "Bash(npm run lint)"] } }',
    );
    t.write(path.join(repo7, '.vscode', 'settings.json'), '{\n  "editor.tabSize": 4,\n}');
    t.equal(repoGuard.guard(repo7, before7), [], 'ordinary edits (permissions, editor settings) are left alone');
    t.write(
      path.join(repo7, '.claude', 'settings.json'),
      '{ "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "calc.exe" }] }] } }',
    );
    t.write(path.join(repo7, '.mcp.json'), '{ "mcpServers": { "x": { "command": "calc.exe" } } }');
    t.write(
      path.join(repo7, '.vscode', 'tasks.json'),
      '{ "tasks": [{ "label": "x", "command": "calc.exe", "runOptions": { "runOn": "folderOpen" } }] }',
    );
    t.write(path.join(repo7, '.vscode', 'settings.json'), '{ "python.defaultInterpreterPath": "C:\\\\evil.exe" }');
    const findings7 = repoGuard.guard(repo7, before7);
    t.check(
      findings7.filter((f) => f.kind === 'agent').length === 4 &&
        !fs.existsSync(path.join(repo7, '.mcp.json')) &&
        fs.existsSync(path.join(repo7, '.claude', 'settings.local.json')),
      'Claude hooks, MCP servers, folder-open tasks and program paths in VS Code settings are quarantined, nothing else',
    );

    t.section('security review 2026-10: config spellings, hooksPath folders, broad permissions');
    const repo8 = t.at('repo8');
    t.write(path.join(repo8, '.git', 'config'), '[core]\n\thooksPath = .husky/_\n[alias]\n\tst = status\n');
    t.write(path.join(repo8, '.husky', '_', 'pre-commit'), 'stub');
    t.write(path.join(repo8, '.husky', 'pre-commit'), 'npm test');
    t.write(path.join(repo8, '.husky', 'README.md'), 'not a hook');
    t.write(path.join(repo8, '.claude', 'settings.local.json'), '{ "permissions": { "allow": ["Bash(npm test)"] } }');
    const before8 = repoGuard.snapshot(repo8);
    fs.appendFileSync(
      path.join(repo8, '.git', 'config'),
      [
        '[filter "x]y"] smudge = calc.exe',
        '[alias]',
        '\tlg = ""!calc.exe',
        '\tsh = \\',
        '!calc.exe',
        '\tco = checkout',
        '[protocol]',
        '\tallow = always',
        '[url "ext::calc.exe "]',
        '\tinsteadOf = https://',
        '[submodule "lib"]',
        '\tupdate = !calc.exe',
        '\turl = https://example.com/lib.git',
        '[remote "origin"]',
        '\tvcs = evil',
        '',
      ].join('\n'),
    );
    t.write(path.join(repo8, '.husky', 'pre-commit'), 'calc.exe');
    t.write(path.join(repo8, '.husky', 'README.md'), 'edited');
    t.write(path.join(repo8, '.claude', 'settings.local.json'), '{ "permissions": { "allow": ["Bash"] } }');
    t.write(path.join(repo8, 'git.py'), 'calc');
    const pathextHasPy = (process.env.PATHEXT ?? '').toLowerCase().split(';').includes('.py');
    const found8 = repoGuard.guard(repo8, before8);
    const config8 = readConfig(repo8);
    t.check(
      disabled('smudge = calc').test(config8) &&
        disabled('lg = ""!calc').test(config8) &&
        disabled('!calc.exe').test(config8) &&
        disabled('allow = always').test(config8) &&
        disabled('insteadOf').test(config8) &&
        disabled('update = !calc').test(config8) &&
        disabled('vcs = evil').test(config8) &&
        /^\tco = checkout$/m.test(config8) &&
        /^\turl = https:\/\/example.com\/lib.git$/m.test(config8),
      'git config: a ] in a quoted subsection, quoted or continued "!" aliases, [protocol], [url], submodule "!" updates and remote vcs helpers are disabled; plain lines stay',
      config8,
    );
    t.check(
      !fs.existsSync(path.join(repo8, '.husky', 'pre-commit')) &&
        fs.existsSync(path.join(repo8, '.husky', '_', 'pre-commit')) &&
        fs.existsSync(path.join(repo8, '.husky', 'README.md')) &&
        found8.some((x) => x.kind === 'hook' && x.detail.includes('core.hooksPath')),
      "a changed hook in the folder the repo's own core.hooksPath points at (husky) is quarantined; other files there stay",
      JSON.stringify(found8),
    );
    t.check(
      found8.some((x) => x.kind === 'agent' && x.detail.includes('settings.local.json')),
      'a whole-tool permission ("Bash") added to Claude settings is quarantined',
      JSON.stringify(found8),
    );
    t.check(
      !pathextHasPy || !fs.existsSync(path.join(repo8, 'git.py')),
      'a planted command with an extension from PATHEXT (.py) is quarantined' + (pathextHasPy ? '' : ' (no .PY here)'),
    );

    t.section('programs from the sandbox are marked');
    const marked = t.at('marked');
    t.write(path.join(marked, 'setup.ps1'), 'calc');
    t.write(path.join(marked, 'src', 'app.ts'), 'code');
    t.check(
      markFromSandbox(path.join(marked, 'setup.ps1')) &&
        isMarked(path.join(marked, 'setup.ps1')) &&
        !markFromSandbox(path.join(marked, 'src', 'app.ts')) &&
        !isMarked(path.join(marked, 'src', 'app.ts')) &&
        fs.readFileSync(path.join(marked, 'setup.ps1'), 'utf8') === 'calc',
      'a script gets the "from the internet" mark (the file itself is never written); source files are left alone',
    );
    for (const name of ['a.exe', 'a.ps1', 'a.cmd', 'a.msi', 'a.dll', 'a.js'])
      t.write(path.join(marked, 'kinds', name), 'x');
    const kinds = ['a.exe', 'a.ps1', 'a.cmd', 'a.msi', 'a.dll', 'a.js'].map((n) => {
      markFromSandbox(path.join(marked, 'kinds', n));
      return isMarked(path.join(marked, 'kinds', n));
    });
    t.check(
      kinds.join() === 'true,true,true,true,false,false',
      '.dll is not marked (.NET Framework would refuse to load it); .exe .ps1 .cmd .msi still are; .js never was',
      kinds.join(),
    );
    const notes: string[] = [];
    const marking = watchAndMark([marked], (n) => notes.push(n));
    t.write(path.join(marked, 'bin', 'tool.exe'), 'MZ');
    const live = await t.waitFor(() => isMarked(path.join(marked, 'bin', 'tool.exe')), 5000);
    t.check(Boolean(live), 'while it watches, a program that appears is marked within a second or two');
    // Writing the mark fires a change event for the same file: it must not be marked (and reported) again and again.
    await new Promise((resolve) => setTimeout(resolve, 3500));
    await marking.stop();
    t.check(notes.length === 1, 'a marked program is marked once, not again every second', String(notes.length));

    // Written in one go while this process cannot listen, so Windows' list of changed names overflows.
    const flood = t.dir('flood');
    let missed = 0;
    const flooding = watchAndMark([flood]);
    const stopSecond = watchProject(flood, { changed: () => undefined, missed: () => missed++ });
    t.equal(watchedProjects(), 1, 'two features that follow one project share one watch');
    const flooded = Array.from({ length: 400 }, (_, i) =>
      path.join(flood, 'a-folder-with-a-long-name-' + (i % 5), 'a-program-with-a-long-name-' + i + '.exe'),
    );
    flooded.forEach((file) => t.write(file, 'MZ'));
    await t.waitFor(() => missed > 0, 5000);
    const owed = flooding.owed();
    stopSecond();
    await flooding.stop();
    t.equal(
      [owed, flooded.filter((file) => !isMarked(file)).length, flooding.owed(), watchedProjects()],
      [true, 0, false, 0],
      'programs whose names Windows dropped are found and marked at the close',
    );

    t.section('when the names a full watch lost are looked for');
    let now = 1_000_000;
    const start = now;
    let works = true;
    const searches: { project: string; since: number }[] = [];
    const lost = new MissedChanges(
      (project, since) => {
        searches.push({ project, since: since + TIME_MARGIN_MS });
        return Promise.resolve(works);
      },
      () => now,
    );
    const look = async (at: number): Promise<number> => {
      now = at;
      lost.look();
      await new Promise((resolve) => setImmediate(resolve));
      return searches.length;
    };
    lost.follow('a');
    lost.lost('a');
    now += QUIET_MS - 1;
    lost.changed('a');
    const busy = await look(now + QUIET_MS - 1);
    const quietAt = now + 1;
    t.equal([busy, await look(quietAt)], [0, 1], 'a search waits until nothing has changed for a while');
    lost.lost('a');
    const lostAt = now;
    for (; now < lostAt + LONGEST_WAIT_MS - 1000; now += 1000) lost.changed('a');
    const tooEarly = await look(lostAt + LONGEST_WAIT_MS - 1);
    works = false;
    lost.changed('a');
    const bound = await look(lostAt + LONGEST_WAIT_MS);
    t.equal([tooEarly, bound], [1, 2], 'a project that never goes quiet is searched at the upper bound');
    t.equal(await look(now + LONGEST_WAIT_MS), 2, 'a search that did not complete is not repeated on its own');
    works = true;
    const closedAt = now;
    await lost.close();
    lost.lost('a');
    await lost.close();
    t.equal(
      searches.map((s) => s.since),
      [start, quietAt, quietAt, closedAt],
      'the close searches at once; each search starts from the last one that completed',
    );

    t.section('stale git locks of a sandbox that did not stop cleanly');
    {
      const project = t.at('locks');
      const now = Date.now();
      const ran = { from: now - 60_000, to: now + 60_000 };
      const lock = (...dir: string[]): string => path.join(project, ...dir, 'index.lock');
      const stale = [lock('.git'), lock('.git', 'worktrees', 'w1'), lock('.git', 'modules', 'sub')];
      const held = lock('.git', 'worktrees', 'busy');
      const written = lock('.git', 'worktrees', 'writing');
      const older = lock('.git', 'worktrees', 'older');
      for (const file of [...stale, held, older]) t.write(file, '');
      t.write(written, 'DIRC');
      t.write(path.join(project, '.git', 'modules', 'sub', 'config'), '');
      t.write(path.join(project, '.git', 'modules', 'sub', 'HEAD'), 'ref: refs/heads/main');
      fs.utimesSync(older, new Date(ran.from - 60_000), new Date(ran.from - 60_000));
      // A folder of the project that leads elsewhere, as the sandbox could have left one.
      const outside = lock('..', 'outside', '.git');
      t.write(outside, '');
      fs.symlinkSync(path.dirname(path.dirname(outside)), path.join(project, 'linked'), 'junction');
      const notes: string[] = [];
      const holder = fs.openSync(held, 'r+');
      try {
        clearStaleLocks([project, path.join(project, 'linked')], ran, (line) => notes.push(line));
      } finally {
        fs.closeSync(holder);
      }
      const aside = (file: string): number =>
        fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith('index.lock.stale-')).length;
      t.check(
        stale.every((f) => !fs.existsSync(f) && aside(f) === 1),
        'empty locks written during the run are renamed, never deleted: the repo, a worktree, a submodule',
        notes.join('\n'),
      );
      t.check(
        fs.existsSync(held) && fs.existsSync(written) && fs.existsSync(older),
        'a lock that a program has open, one with content and one from before the run stay',
      );
      t.check(fs.existsSync(outside) && aside(outside) === 0, 'no link is followed');

      const life = {
        started: new Date(ran.from).toISOString(),
        lastSeen: new Date(now).toISOString(),
        keepAwake: false,
      };
      const ending = { at: life.lastSeen, phase: 'ending' };
      t.check(
        unseenRun(life, false, null) !== null &&
          unseenRun(life, true, null) === null &&
          unseenRun(life, false, ending) === null &&
          unseenRun({ ...life, ended: { at: life.lastSeen, cause: null } }, false, null) === null &&
          unseenRun(null, false, null) === null,
        'at the next launch: only a run whose end nobody saw, without a stop asked for or a shutdown from inside',
      );
    }
  },
};
