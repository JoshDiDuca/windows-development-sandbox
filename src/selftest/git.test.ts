// The PC's git for a project: a hostile repository (hooks, fsmonitor, filter drivers, textconv, includes, alternates
// and a .git that points outside) must never run anything on this PC while it is read, staged and committed; paths and
// revisions are checked; the commit box starts with the right message; a branch that moved is never overwritten.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findOnPath } from '../core/util/index.js';
import {
  GitRunner,
  assertSafeRemoteUrl,
  failedLookup,
  hostOf,
  PUSH_CONFIG,
  PUSH_ENV,
  redactSecrets,
  isTrustedHost,
  pushArgs,
  type PushPlan,
  GitService,
  locateRepo,
  parseConfigIni,
  parseStatusV2,
  parseUnifiedDiff,
  prefillMessage,
  assertRelPath,
  assertRev,
  validRefName,
  updateBranchRef,
} from '../host/git/index.js';
import { cleanMessage, layoutGraph, patchForHunk, typedWordMatches } from '../app/kernel/index.js';
import type { Suite } from './support/suite.js';

export const gitSuite: Suite = {
  name: 'git',
  title:
    "the PC's git for a project: hostile repos run nothing, paths are checked, the commit message prefill, commits",
  live: true,
  covers: ['docs/git.md'],
  run: async (t) => {
    const realGit = findOnPath(['git.exe']);
    if (!realGit) {
      t.skip('git (no git.exe on PATH)');
      return;
    }
    const base = t.dir('git-suite');
    const globalConfig = path.join(base, 'global.gitconfig');
    fs.writeFileSync(globalConfig, '[user]\n\tname = Pc Owner\n\temail = owner@example.com\n');
    const savedEnv = { g: process.env.GIT_CONFIG_GLOBAL, s: process.env.GIT_CONFIG_NOSYSTEM };
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    let service: GitService | undefined;
    try {
      const git = (cwd: string, args: string[]): string => {
        const r = spawnSync(realGit, args, {
          cwd,
          encoding: 'utf8',
          env: { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1' },
        });
        if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
        return r.stdout.trim();
      };

      t.section('pure checks');
      t.equal(
        cleanMessage('# comment\n\n\nSubject  \n\n\n\nBody\n\n# more\n\n'),
        'Subject\n\nBody',
        'cleanMessage drops comments, trailing spaces and blank runs',
      );
      for (const bad of ['', '/abs', 'a/../b', '-x', 'a:b', 'a\u0000b', '.git/config', 'a//b'])
        await t.throws(() => assertRelPath(bad), '', 'the path "' + JSON.stringify(bad).slice(0, 20) + '" is refused');
      t.equal(assertRelPath('src\\a b.ts'), 'src/a b.ts', 'a normal path is kept, with forward slashes');
      await t.throws(() => assertRev('HEAD'), 'commit id', 'a name is not a commit id');
      await t.throws(() => assertRev('--upload-pack=x'), 'commit id', 'an option is not a commit id');
      t.check(
        validRefName('feature/x') && !validRefName('-x') && !validRefName('a..b') && !validRefName('a.lock'),
        'ref names follow git rules',
      );
      const ini = parseConfigIni('[remote "origin"]\n\turl = https://x.test/a.git\n[include]\n\tpath = evil\n', (k) =>
        k.startsWith('remote.'),
      );
      t.equal(
        [...ini.values.entries()],
        [['remote.origin.url', 'https://x.test/a.git']],
        'the config reader takes the keys asked for',
      );
      t.check(ini.includes, 'the config reader notices include sections without reading them');
      const st = parseStatusV2(
        '# branch.oid ' +
          'a'.repeat(40) +
          '\0# branch.head main\0# branch.ab +2 -1\0' +
          '1 .M N... 100644 100644 100644 ' +
          'a'.repeat(40) +
          ' ' +
          'b'.repeat(40) +
          ' sub dir/f.txt\0? new\x1b[31m.txt\0',
      );
      t.equal(
        [st.branch, st.ahead, st.behind, st.unstaged[0]?.path, st.untracked[0]],
        ['main', 2, 1, 'sub dir/f.txt', 'new.txt'],
        'status v2 parses; control characters are cleaned',
      );

      const storage = t.dir('git-suite', 'storage');
      const runner = new GitRunner({ storage });

      t.section('a hostile project');
      const project = t.dir('git-suite', 'hostile');
      const marker = path.join(base, 'MARKER').replace(/\\/g, '/');
      git(project, ['init', '-q', '-b', 'main']);
      fs.writeFileSync(path.join(project, 'a.txt'), 'one\ntwo\nthree\n');
      fs.writeFileSync(path.join(project, 'big.txt'), 'x\n');
      git(project, ['add', '-A']);
      git(project, ['commit', '-q', '-m', 'first']);
      fs.writeFileSync(path.join(project, 'a.txt'), 'one\nTWO\nthree\n');
      fs.writeFileSync(path.join(project, 'fresh.txt'), 'new file\n');
      // Now the sandbox turns the repository hostile.
      const touch = '"touch ' + marker + '"';
      const hostile = [
        '[core]',
        '\thooksPath = hooks-evil',
        '\tfsmonitor = ' + touch.slice(1, -1),
        '\tsshCommand = touch ' + marker,
        '\teditor = touch ' + marker,
        '[filter "x"]',
        '\tclean = touch ' + marker,
        '\tsmudge = touch ' + marker,
        '\trequired = true',
        '[diff "x"]',
        '\ttextconv = touch ' + marker,
        '\tcommand = touch ' + marker,
        '[include]',
        '\tpath = ' + marker,
        '[url "https://evil.test/"]',
        '\tinsteadOf = https://github.com/',
        '[credential]',
        '\thelper = !touch ' + marker,
        '[log]',
        '\tshowSignature = true',
        '[gpg]',
        '\tprogram = touch ' + marker,
        '[commit]',
        '\tgpgsign = true',
        '',
      ].join('\n');
      fs.appendFileSync(path.join(project, '.git', 'config'), hostile);
      fs.writeFileSync(path.join(project, '.gitattributes'), '* filter=x diff=x\n');
      const hookBody = '#!/bin/sh\ntouch ' + marker + '\n';
      for (const dir of [path.join(project, '.git', 'hooks'), path.join(project, 'hooks-evil')]) {
        fs.mkdirSync(dir, { recursive: true });
        for (const name of [
          'pre-commit',
          'prepare-commit-msg',
          'commit-msg',
          'post-commit',
          'reference-transaction',
          'post-index-change',
          'pre-push',
        ])
          fs.writeFileSync(path.join(dir, name), hookBody);
      }
      const svc = new GitService(runner, project);
      service = svc;
      const state = await svc.state();
      t.equal([state.branch, state.changed >= 2], ['main', true], 'state shows the branch and the changed files');
      const status = await svc.status();
      t.equal(
        status.unstaged.map((c) => c.path),
        ['a.txt'],
        'status lists the changes',
      );
      t.check(status.untracked.includes('fresh.txt'), 'and the untracked files');
      const log = await svc.log({ ref: 'HEAD' });
      t.equal(
        log.commits.map((c) => c.subject),
        ['first'],
        'log lists the commit',
      );
      const first = log.commits[0].oid;
      const shown = await svc.commit(first);
      t.equal(shown.files.map((f) => f.path).sort(), ['a.txt', 'big.txt'], 'a commit lists its files');
      t.check((await svc.diff({ against: 'unstaged', path: 'a.txt' })).additions === 1, 'diff of an unstaged file');
      t.check(
        (await svc.diff({ against: 'untracked', path: 'fresh.txt' })).additions === 1,
        'diff of an untracked file',
      );
      t.check((await svc.diff({ oid: first, path: 'a.txt' })).additions === 3, 'diff of a file in a commit');
      t.equal((await svc.file('HEAD', 'a.txt')).lines, ['one', 'two', 'three'], 'file at HEAD');
      t.equal((await svc.file('worktree', 'a.txt')).lines, ['one', 'TWO', 'three'], 'file on disk');
      t.equal(
        (await svc.blame('HEAD', 'a.txt')).blame?.map((b) => b.subject),
        ['first', 'first', 'first'],
        'blame',
      );
      t.equal((await svc.tree('HEAD')).map((e) => e.name).sort(), ['a.txt', 'big.txt'], 'tree');
      t.equal((await svc.message()).from, 'none', 'no message prepared yet');
      t.equal(await svc.stage(['a.txt', 'fresh.txt']), 2, 'stage two files');
      t.equal((await svc.status()).staged.map((c) => c.path).sort(), ['a.txt', 'fresh.txt'], 'they are staged');
      await svc.unstage(['fresh.txt']);
      t.equal(
        (await svc.status()).staged.map((c) => c.path),
        ['a.txt'],
        'unstage one',
      );

      t.section('hunks');
      fs.writeFileSync(
        path.join(project, 'big.txt'),
        Array.from({ length: 40 }, (_v, i) => 'line ' + i).join('\n') + '\n',
      );
      await svc.stage(['big.txt']);
      fs.writeFileSync(
        path.join(project, 'big.txt'),
        Array.from({ length: 40 }, (_v, i) => (i === 2 || i === 35 ? 'CHANGED ' + i : 'line ' + i)).join('\n') + '\n',
      );
      const diff = await svc.diff({ against: 'unstaged', path: 'big.txt' });
      t.equal(diff.hunks.length, 2, 'two separate changes');
      await svc.stageHunk(
        'big.txt',
        { oldStart: diff.hunks[1].oldStart, newStart: diff.hunks[1].newStart, header: diff.hunks[1].header },
        false,
      );
      const staged = await svc.diff({ against: 'staged', path: 'big.txt' });
      t.check(
        staged.hunks.length === 1 && staged.hunks[0].lines.some((l) => l.text === 'CHANGED 35'),
        'only the second change is staged',
      );
      t.check(patchForHunk(diff, diff.hunks[0]).includes('@@'), 'a hunk becomes a patch');
      await t.throws(
        () => svc.stageHunk('big.txt', { oldStart: 99, newStart: 99, header: '@@ x @@' }, false),
        'moved',
        'a change that is not there is refused',
      );
      await svc.unstage(['big.txt']);

      t.section('commit: no hooks, the PC identity');
      const before = git(project, ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', 'rev-parse', 'HEAD']);
      const made = await svc.commitChanges('Change a\n\n# comment\n', null);
      t.equal(
        [made.identity.name, made.signed, made.subject, made.branch],
        ['Pc Owner', false, 'Change a', 'main'],
        'committed as the PC identity, unsigned',
      );
      const after = git(project, [
        '-c',
        'core.fsmonitor=false',
        '-c',
        'log.showSignature=false',
        '-c',
        'core.hooksPath=' + path.join(base, 'none'),
        'log',
        '-1',
        '--format=%H%n%an%n%ae%n%P%n%B',
      ]).split('\n');
      t.equal(
        [after[0] === made.oid, after[1], after[2], after[3] === before],
        [true, 'Pc Owner', 'owner@example.com', true],
        "the project's own git sees the commit",
      );
      const reflog = fs.readFileSync(path.join(project, '.git', 'logs', 'HEAD'), 'utf8');
      t.check(reflog.includes('commit: Change a'), 'the reflog has the commit');
      await t.throws(() => svc.commitChanges('again', null), 'Nothing is staged', 'nothing staged is refused');
      await svc.stage(['fresh.txt']);
      await t.throws(
        () => svc.commitChanges('# only a comment', null),
        'commit message',
        'an empty message is refused',
      );
      const other = await svc.commitChanges('Second', { name: 'Saved Person', email: 'saved@example.com' });
      t.equal(other.identity.name, 'Saved Person', 'a saved identity commits');
      t.check(
        !fs.existsSync(marker),
        'NOTHING of the hostile repository ran on this PC (no hook, fsmonitor, filter, textconv, helper)',
      );

      t.section('signing');
      fs.appendFileSync(
        globalConfig,
        '[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[user]\n\tsigningkey = ' +
          path.join(base, 'no-such-key').replace(/\\/g, '/') +
          '\n',
      );
      svc.pc.forget();
      t.check((await svc.signing()).on, "the PC's own signing setup is read from its global config");
      fs.writeFileSync(path.join(project, 'sign.txt'), 'x\n');
      await svc.stage(['sign.txt']);
      const head = git(project, ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', 'rev-parse', 'HEAD']);
      await t.throws(() => svc.commitChanges('Signed?', null), 'Signing', 'a signing failure stops the commit');
      t.equal(
        git(project, ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', 'rev-parse', 'HEAD']),
        head,
        'the branch did not move',
      );
      fs.writeFileSync(globalConfig, '[user]\n\tname = Pc Owner\n\temail = owner@example.com\n');
      svc.pc.forget();

      t.section('a repository that points outside');
      const outside = t.dir('git-suite', 'outside');
      git(outside, ['init', '-q']);
      const pointer = t.dir('git-suite', 'pointer');
      fs.writeFileSync(path.join(pointer, '.git'), 'gitdir: ' + path.join(outside, '.git') + '\n');
      await t.throws(() => locateRepo(pointer), "isn't available", 'a .git file pointing outside is refused');
      const alt = t.dir('git-suite', 'alt');
      git(alt, ['init', '-q']);
      fs.writeFileSync(
        path.join(alt, '.git', 'objects', 'info', 'alternates'),
        path.join(outside, '.git', 'objects') + '\n',
      );
      await t.throws(() => locateRepo(alt), 'alternates', 'an alternates entry outside the project is refused');
      const linked = t.dir('git-suite', 'linked');
      fs.symlinkSync(path.join(outside, '.git'), path.join(linked, '.git'), 'junction');
      await t.throws(() => locateRepo(linked), 'link', 'a .git that is a link is refused');
      await t.throws(
        () => locateRepo(t.dir('git-suite', 'plain')),
        'git repository',
        'a folder without .git is refused',
      );

      t.section('the message prefill');
      const repo = locateRepo(project);
      const gd = repo.gitDir;
      const head0 = { committedAt: Math.floor(Date.now() / 1000) - 3600, message: 'Old message' };
      const put = (name: string, text: string, ageSeconds = 0): void => {
        const f = path.join(gd, name);
        fs.writeFileSync(f, text);
        const when = new Date(Date.now() - ageSeconds * 1000);
        fs.utimesSync(f, when, when);
      };
      for (const n of ['MERGE_MSG', 'SQUASH_MSG', 'COMMIT_EDITMSG']) fs.rmSync(path.join(gd, n), { force: true });
      t.equal(prefillMessage(repo, head0).from, 'none', 'nothing prepared');
      put('COMMIT_EDITMSG', 'Old message\n', 0);
      t.equal(prefillMessage(repo, head0).from, 'none', 'COMMIT_EDITMSG equal to the last commit is ignored');
      put('COMMIT_EDITMSG', 'Older text\n', 7200);
      t.equal(prefillMessage(repo, head0).from, 'none', 'a COMMIT_EDITMSG older than the last commit is ignored');
      put('COMMIT_EDITMSG', 'Prepared by an agent\n', 0);
      t.equal(
        [prefillMessage(repo, head0).from, prefillMessage(repo, head0).text],
        ['prepared', 'Prepared by an agent\n'],
        'a fresh, different COMMIT_EDITMSG is used',
      );
      put('SQUASH_MSG', 'Squashed\n');
      t.equal(prefillMessage(repo, head0).from, 'squash', 'SQUASH_MSG comes before COMMIT_EDITMSG');
      put('MERGE_MSG', 'Merge branch x\n');
      t.equal(prefillMessage(repo, head0).from, 'merge', 'MERGE_MSG comes first');
      for (const n of ['MERGE_MSG', 'SQUASH_MSG', 'COMMIT_EDITMSG']) fs.rmSync(path.join(gd, n), { force: true });
      fs.writeFileSync(path.join(project, 'tpl.txt'), 'Template line\n');
      fs.appendFileSync(path.join(gd, 'config'), '[commit]\n\ttemplate = tpl.txt\n');
      t.equal(prefillMessage(repo, head0).from, 'template', 'the template comes last');
      fs.appendFileSync(path.join(gd, 'config'), '[commit]\n\ttemplate = ../../outside.txt\n');
      t.equal(prefillMessage(repo, head0).from, 'none', 'a template outside the project is not read');
      put('MERGE_MSG', 'x'.repeat(200 * 1024));
      t.check(prefillMessage(repo, head0).text.length <= 64 * 1024, 'a message file is read with a bound');

      t.section('the branch moves only from where it was');
      const ref = 'refs/heads/main';
      const tip = git(project, ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', 'rev-parse', 'HEAD']);
      await t.throws(
        () => updateBranchRef(repo, ref, 'f'.repeat(40), 'a'.repeat(40), { name: 'N', email: 'n@x.test' }, 's'),
        'moved',
        'a branch that moved is not overwritten',
      );
      t.check(!fs.existsSync(path.join(gd, ref + '.lock')), 'and its lock file is removed');
      t.equal(
        git(project, ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', 'rev-parse', 'HEAD']),
        tip,
        'the branch is unchanged',
      );
      fs.writeFileSync(path.join(gd, ref + '.lock'), '');
      await t.throws(
        () => updateBranchRef(repo, ref, tip, tip, { name: 'N', email: 'n@x.test' }, 's'),
        'agent is using git',
        'an existing lock means an agent is using git',
      );
      fs.rmSync(path.join(gd, ref + '.lock'));
      // A ref the sandbox's git holds open: a few tries, then BUSY, lock removed, nothing changed.
      const held = (): Promise<void> => Promise.reject(Object.assign(new Error('held'), { code: 'EPERM' }));
      let tries = 0;
      await t.throws(
        () =>
          updateBranchRef(repo, ref, tip, tip, { name: 'N', email: 'n@x.test' }, 's', () => {
            tries++;
            return held();
          }),
        'agent is using git',
        'a ref held open ends as "busy", not a raw error',
      );
      t.check(tries > 1 && !fs.existsSync(path.join(gd, ref + '.lock')), 'after a few tries, and its lock is removed');
      let flaky = 0;
      await updateBranchRef(repo, ref, tip, tip, { name: 'N\nX<y>', email: 'a\n@b.test' }, 's', (a, b) => {
        if (++flaky < 3) return held();
        return fs.promises.rename(a, b);
      });
      t.check(flaky === 3, 'a ref that is free on the third try is updated');
      const lines = fs
        .readFileSync(path.join(gd, 'logs', 'HEAD'), 'utf8')
        .trimEnd()
        .split('\n');
      t.check(
        / NXy <a@b\.test> \d+ [+-]\d{4}\tcommit: s$/.test(lines[lines.length - 1]),
        'reflog name and email lose control characters and <>',
      );
      fs.writeFileSync(path.join(gd, 'index.lock'), '');
      await svc.stage(['a.txt']).then(
        () => t.check(false, 'an index.lock means busy'),
        (e: Error) =>
          t.check(/agent is using git/.test(e.message), 'an index.lock means an agent is using git, nothing changes'),
      );
      fs.rmSync(path.join(gd, 'index.lock'));
      const planted = t.dir('git-suite', 'planted');
      fs.writeFileSync(path.join(planted, 'git.exe'), '');
      const pathBefore = process.env.PATH;
      process.env.PATH = planted;
      try {
        let used = '';
        try {
          used = new GitRunner({ storage, refuseInside: () => [planted] }).gitPath();
        } catch {
          // no other git on this PC: refused is the right answer too
        }
        t.check(
          path.dirname(used).toLowerCase() !== planted.toLowerCase(),
          'a git.exe inside a project or data folder is never used',
        );
      } finally {
        process.env.PATH = pathBefore;
      }

      t.section('log: unpushed commits without a second process');
      const up = t.dir('git-suite', 'upstream-proj');
      git(up, ['init', '-q', '-b', 'main']);
      const commitFile = (name: string): string => {
        fs.writeFileSync(path.join(up, name), name + '\n');
        git(up, ['add', name]);
        git(up, ['commit', '-q', '-m', 'add ' + name]);
        return git(up, ['rev-parse', 'HEAD']);
      };
      const base0 = commitFile('a');
      git(up, ['update-ref', 'refs/remotes/origin/main', base0]);
      fs.appendFileSync(
        path.join(up, '.git', 'config'),
        '[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n',
      );
      const c2 = commitFile('b');
      const c3 = commitFile('c');
      const upSvc = new GitService(runner, up);
      try {
        const flags = async (): Promise<[string, boolean][]> =>
          (await upSvc.log({ ref: 'HEAD' })).commits.map((c) => [c.oid, c.pushed]);
        await upSvc.state();
        const procs = runner.started;
        t.equal(
          await flags(),
          [
            [c3, false],
            [c2, false],
            [base0, true],
          ],
          'a plain chain: the two newest are not pushed',
        );
        t.equal(runner.started - procs, 1, 'and one git process made the page (not two)');
        // A merge among the unpushed commits: the count is not a chain, git is asked.
        git(up, ['checkout', '-q', '-b', 'side', base0]);
        const side = commitFile('side');
        git(up, ['checkout', '-q', 'main']);
        git(up, ['merge', '-q', '--no-ff', '-m', 'merge side', 'side']);
        const merged = git(up, ['rev-parse', 'HEAD']);
        upSvc.invalidate();
        await upSvc.state();
        const procs2 = runner.started;
        const second = await flags();
        t.equal(
          [
            second.find(([o]) => o === merged)?.[1],
            second.find(([o]) => o === side)?.[1],
            second.find(([o]) => o === base0)?.[1],
          ],
          [false, false, true],
          'with a merge the unpushed commits still include the side branch',
        );
        t.equal(runner.started - procs2, 2, 'and the second process is used');
      } finally {
        upSvc.close();
      }

      {
        t.section('push: the address, the lease and whose credentials');
        t.equal(
          [
            hostOf('https://github.com/a/b.git'),
            hostOf('https://GitHub.com:443/a/b'),
            hostOf('https://git.example.org:8443/a'),
            hostOf('https://user:pw@github.com/a/b'),
            hostOf('ssh://git@github.com/a/b'),
            hostOf('http://github.com/a/b'),
            hostOf('C:/repos/x'),
            hostOf('https://github.com.evil.example/a'),
          ],
          ['github.com', 'github.com', 'git.example.org:8443', null, null, null, null, 'github.com.evil.example'],
          'only https addresses without a login have a host',
        );
        t.equal(
          [
            isTrustedHost('github.com', []),
            isTrustedHost('github.com.evil.example', []),
            isTrustedHost('git.example.org:8443', ['git.example.org:8443']),
            isTrustedHost('git.example.org', ['git.example.org:8443']),
          ],
          [true, false, true, false],
          'github.com and listed hosts are trusted, lookalikes and other ports are not',
        );
        t.equal(
          [
            redactSecrets('https://user:ghp_SECRET@github.com/a/b'),
            redactSecrets('fatal: unable to access ssh://git:tok@host:22/x and https://t@h/y'),
          ],
          ['https://***@github.com/a/b', 'fatal: unable to access ssh://***@host:22/x and https://***@h/y'],
          'a login in an address never reaches the screen',
        );
        for (const bad of [
          '--upload-pack=calc',
          '-oProxyCommand=x',
          'https://github.com/a\nb',
          'https://h/a b',
          'https://h/\u0000',
        ])
          await t.throws(
            () => assertSafeRemoteUrl(bad),
            'not allowed',
            'the address ' + JSON.stringify(bad).slice(0, 24) + ' never reaches git',
          );
        process.env.GIT_TRACE_CURL = 'C:/trace.txt';
        process.env.GIT_CURL_VERBOSE = '1';
        try {
          const traced = runner.environment('pc', PUSH_ENV);
          t.check(
            traced.GIT_TRACE_REDACT === '1' && !('GIT_TRACE_CURL' in traced) && !('GIT_CURL_VERBOSE' in traced),
            "the owner's trace variables are dropped and any trace is redacted",
          );
        } finally {
          delete process.env.GIT_TRACE_CURL;
          delete process.env.GIT_CURL_VERBOSE;
        }
        t.check(PUSH_CONFIG.includes('http.followRedirects=false'), "a redirect never gets the owner's credentials");
        const leaky = t.dir('git-suite', 'leaky-proj');
        git(leaky, ['init', '-q', '-b', 'main']);
        fs.writeFileSync(path.join(leaky, 'f'), 'f');
        git(leaky, ['add', 'f']);
        git(leaky, ['-c', 'user.name=o', '-c', 'user.email=o@example.com', 'commit', '-q', '-m', 'f']);
        fs.appendFileSync(
          path.join(leaky, '.git', 'config'),
          '[remote "origin"]\n\turl = https://user:ghp_SECRET99@example.org/a/b\n',
        );
        const leakySvc = new GitService(runner, leaky);
        try {
          let said = '';
          try {
            await leakySvc.pushPlan([]);
          } catch (e) {
            said = String((e as Error).message);
          }
          t.check(said !== '' && !said.includes('SECRET99'), 'a refused address with a token does not show the token');
        } finally {
          leakySvc.close();
        }
        let lookup = '';
        try {
          failedLookup({ stderr: "fatal: bad url 'https://user:ghp_SECRET77@h/x'\n", code: 128, timedOut: false });
        } catch (e) {
          lookup = String((e as Error).message);
        }
        t.check(
          lookup.includes('Git could not read') && !lookup.includes('SECRET77') && lookup.includes('***@'),
          'git failing on an address with a token does not show the token',
        );
        const pp = t.dir('git-suite', 'push-proj');
        const remoteDir = t.dir('git-suite', 'push-remote.git');
        git(pp, ['init', '-q', '-b', 'main']);
        git(remoteDir, ['init', '-q', '--bare']);
        // The test's own commits must not trigger the planted hooks: only the host's push is being watched.
        const quiet = ['-c', 'core.hooksPath=' + t.dir('git-suite', 'no-hooks-here')];
        const ppCommit = (name: string): string => {
          fs.writeFileSync(path.join(pp, name), name + '\n');
          git(pp, ['add', name]);
          git(pp, [...quiet, 'commit', '-q', '-m', 'add ' + name]);
          return git(pp, ['rev-parse', 'HEAD']);
        };
        const marker = path.join(pp, 'ran-something.txt');
        fs.mkdirSync(path.join(pp, '.git', 'hooks'), { recursive: true });
        const hookBody = '#!/bin/sh\necho hook > "' + marker.replace(/\\/g, '/') + '"\n';
        for (const hook of ['pre-push', 'reference-transaction'])
          fs.writeFileSync(path.join(pp, '.git', 'hooks', hook), hookBody);
        const remoteUrl = remoteDir.replace(/\\/g, '/');
        fs.appendFileSync(
          path.join(pp, '.git', 'config'),
          '[credential]\n\thelper = !echo ran > "' +
            marker.replace(/\\/g, '/') +
            '"\n[remote "origin"]\n\turl = ssh://git@github.com/a/b\n\tpushurl = ssh://git@github.com/a/b\n',
        );
        const first = ppCommit('one');
        const pushSvc = new GitService(runner, pp);
        const filePlan = (oid: string, leaseOid: string | null): PushPlan => ({
          branch: 'main',
          oid,
          remote: 'origin',
          url: remoteUrl,
          host: 'local',
          trusted: true,
          leaseOid,
        });
        // A bare repository on disk needs the file protocol, which a real push never has.
        const testConfig = ['protocol.file.allow=always', 'protocol.allow=always'];
        try {
          await t.throws(() => pushSvc.pushPlan([]), 'https', 'an ssh remote is refused');
          t.equal(
            pushArgs('S', filePlan(first, null), false).filter((a) => a.startsWith('--force')),
            [],
            'a plain push has no force option',
          );
          await t.throws(
            async () => pushArgs('S', filePlan(first, null), true),
            'nothing to compare',
            'a force push without a lease is refused',
          );
          t.check(
            pushArgs('S', filePlan(first, first), true).includes('--force-with-lease=refs/heads/main:' + first) &&
              !pushArgs('S', filePlan(first, first), true).includes('--force'),
            'a force push is only ever a lease on what was fetched',
          );
          const sent = await pushSvc.push(filePlan(first, null), false, testConfig);
          t.equal(git(remoteDir, ['rev-parse', 'refs/heads/main']), first, 'the push arrived');
          t.equal(sent.forced, false, 'and it was not forced');
          t.check(!fs.existsSync(marker), "the project's hooks and credential helper never ran");
          // The remote moves on without us; our branch is rewritten.
          const other = t.dir('git-suite', 'push-other');
          git(other, ['clone', '-q', '-b', 'main', '-c', 'protocol.file.allow=always', remoteDir, '.']);
          fs.writeFileSync(path.join(other, 'theirs'), 'x\n');
          git(other, ['add', 'theirs']);
          git(other, ['-c', 'user.name=o', '-c', 'user.email=o@example.com', 'commit', '-q', '-m', 'theirs']);
          git(other, ['push', '-q', 'origin', 'main']);
          const theirs = git(other, ['rev-parse', 'HEAD']);
          git(pp, [...quiet, 'commit', '-q', '--amend', '-m', 'rewritten']);
          const mine = git(pp, ['rev-parse', 'HEAD']);
          pushSvc.invalidate();
          await t.throws(
            () => pushSvc.push(filePlan(mine, null), false, testConfig),
            'commits you do not have',
            'a push that is not a fast-forward is refused',
          );
          await t.throws(
            () => pushSvc.push(filePlan(mine, first), true, testConfig),
            'changed since you last fetched',
            'a force push with a stale lease overwrites nothing',
          );
          t.equal(git(remoteDir, ['rev-parse', 'refs/heads/main']), theirs, 'the remote branch is untouched');
          await pushSvc.push(filePlan(mine, theirs), true, testConfig);
          t.equal(git(remoteDir, ['rev-parse', 'refs/heads/main']), mine, 'with the right lease the force push lands');
          t.check(!fs.existsSync(marker), 'still nothing of the project ran');
        } finally {
          pushSvc.close();
        }

        t.equal(
          [
            typedWordMatches('Main', 'Main'),
            typedWordMatches(' Main ', 'Main'),
            typedWordMatches('main', 'Main'),
            typedWordMatches('Main', 'main'),
          ],
          [true, true, false, false],
          'a typed branch name must match exactly, capitals included',
        );

        t.section('the graph');
        const lanes = layoutGraph([
          { oid: 'm', parents: ['a', 'b'] },
          { oid: 'a', parents: ['r'] },
          { oid: 'b', parents: ['r'] },
          { oid: 'r', parents: [] },
        ]);
        t.equal(
          lanes.map((r) => [r.lane, r.ends.length]),
          [
            [0, 0],
            [0, 0],
            [1, 0],
            [0, 0],
          ],
          'a merge and its root: two lanes',
        );
        t.equal(
          lanes[2].edges,
          [
            { from: 1, to: 0 },
            { from: 0, to: 0 },
          ],
          'and the second lane joins the first at the root',
        );
        t.equal(layoutGraph([{ oid: 'x', parents: ['y'] }]).length, 1, 'a parent outside the list is just a lane');
      }
      t.section('limits');
      t.check(
        parseUnifiedDiff('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-a\n+b\n').length === 1,
        'a unified diff parses',
      );
      const started = runner.started;
      t.check(started > 0, 'git processes were counted');
    } finally {
      service?.close();
      if (savedEnv.g === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = savedEnv.g;
      if (savedEnv.s === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = savedEnv.s;
    }
  },
};
