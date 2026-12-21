// Git access modes ("full", "readonly", "none"): which git commands the guard allows and the matching Claude deny
// rules.
import os from 'node:os';
import { gitDecision } from '../guest/git/decision.js';
import { gitDenyRules } from '../guest/setup/git-rules.js';
import { attributionEnvironment, stripAttribution } from '../guest/setup/attribution.js';
import fs from 'node:fs';
import path from 'node:path';
import { msysRuntimeOk, msysRuntimeOld, PORTABLE_GIT, portableGitAsset, swapGit } from '../shared/git/index.js';
import { claudeManagedSettings } from '../shared/apps/index.js';
import { DEFAULTS } from '../core/config/index.js';
import { normalizeOverrides } from '../core/local-config/index.js';
import type { Suite } from './support/suite.js';

export const gitAccessSuite: Suite = {
  name: 'git-access',
  title: 'git access modes and Claude deny rules',
  run: async (t) => {
    t.section('readonly');
    const allowed = (args: string[], mode = 'readonly'): boolean => gitDecision(args, mode).allow;
    const reading = [
      'status',
      'log --oneline',
      'diff HEAD~1',
      'show HEAD',
      'blame a.ts',
      'branch',
      'branch -a',
      'branch --contains HEAD',
      'tag',
      'tag -l v*',
      'remote -v',
      'config --get user.name',
      'stash list',
      '-C sub status',
      '--no-pager log',
    ];
    t.equal(
      reading.filter((command) => !allowed(command.split(' '))),
      [],
      'readonly: reading commands are allowed',
    );
    const writing = [
      'commit -m x',
      'push',
      'add .',
      'checkout main',
      'switch -c x',
      'reset --hard',
      'stash',
      'stash pop',
      'branch new',
      'branch -D x',
      'tag v1',
      'merge x',
      'rebase main',
      'fetch',
      'pull',
      'config user.name x',
      'remote add o u',
      '-c core.hooksPath=x status',
      '--git-dir=x status',
      'clean -fd',
      'apply p.diff',
      // reading commands with options that run a program or write a file
      'grep -Ocalc.exe x',
      'grep --open-files-in-pager=calc.exe x',
      'ls-remote --upload-pack=calc.exe origin',
      'ls-remote -ucalc.exe origin',
      'diff --output=C:/x.txt',
      'log --output C:/x.txt',
      'diff --ext-diff',
    ];
    t.equal(
      writing.filter((command) => allowed(command.split(' '))),
      [],
      'readonly: anything that writes (or overrides config) is refused',
    );

    t.section('none and full');
    t.check(!allowed(['status'], 'none') && !allowed(['--version'], 'none'), 'none: every git call is refused');
    t.check(allowed(['commit'], 'full'), 'full: everything is allowed');

    t.section('Claude managed deny rules');
    const readonlyRules = gitDenyRules('readonly');
    const noneRules = gitDenyRules('none');
    t.equal(gitDenyRules('full').length, 0, 'full: no deny rules');
    t.includes(readonlyRules.join('\n'), 'Bash(git push:*)', 'readonly: pushing is denied');
    t.check(!readonlyRules.some((r) => r.startsWith('Read(')), 'readonly: reading .git is not denied');
    t.check(noneRules.includes('Bash(git:*)'), 'none: every git command is denied');
    t.check(noneRules.includes('Read(**/.git/**)'), 'none: reading .git is denied too');

    t.section('AI attribution');
    const trailer = 'Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>';
    t.equal(
      stripAttribution('Fix the thing\n\nBody line.\n\n' + trailer + '\n'),
      'Fix the thing\n\nBody line.\n',
      'a Claude trailer is removed, with the blank line before it',
    );
    t.equal(
      stripAttribution('Add x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n' + trailer + '\n'),
      'Add x\n',
      'the Generated with line and the trailer both go',
    );
    t.equal(
      stripAttribution(
        'Fix\n\nco-authored-by: CODEX <codex@openai.com>\nCo-authored-by: GitHub Copilot <c@github.com>\nCo-authored-by: Cursor Agent <x@cursor.com>\n',
      ),
      'Fix\n',
      'Codex, Copilot and Cursor trailers go, whatever the case',
    );
    t.equal(
      stripAttribution(
        'Fix\n\nCo-authored-by: Alice <alice@example.com>\n' + trailer + '\nSigned-off-by: Bob <b@example.com>\n',
      ),
      'Fix\n\nCo-authored-by: Alice <alice@example.com>\nSigned-off-by: Bob <b@example.com>\n',
      'other co-authors and trailers stay',
    );
    for (const plain of [
      'Fix the parser\n\nIt now reads claude.json and the codex folder.\n',
      'Generated with the schema tool\n',
      'Co-authored-by: Alice <alice@example.com>\n',
      '',
    ])
      t.equal(stripAttribution(plain), plain, 'a message with no attribution is unchanged: ' + JSON.stringify(plain));
    t.equal(stripAttribution('Fix\r\n\r\n' + trailer + '\r\n'), 'Fix\r\n', 'CRLF messages keep their line endings');
    t.equal(stripAttribution(trailer + '\n'), '', 'a message that was only attribution becomes empty');

    t.section('Claude managed attribution settings');
    const off = claudeManagedSettings([], null, null, true);
    t.equal(
      [off?.attribution, off?.includeCoAuthoredBy],
      [{ commit: '', pr: '' }, false],
      'attribution off: empty commit and pull request text, and the older switch false',
    );
    const on = claudeManagedSettings(['Bash(git push:*)'], null, 'http://127.0.0.1:8787');
    t.check(
      claudeManagedSettings([], null) === null &&
        on?.attribution === undefined &&
        on?.includeCoAuthoredBy === undefined,
      'attribution allowed: neither key is written, and nothing at all when nothing else is needed',
    );
    const mixed = claudeManagedSettings(['Bash(git push:*)'], null, 'http://127.0.0.1:8787', true);
    t.check(
      mixed?.permissions?.deny.length === 1 &&
        mixed.env?.ANTHROPIC_BASE_URL === 'http://127.0.0.1:8787' &&
        mixed.attribution?.pr === '',
      'the other managed keys (deny rules, env) are untouched',
    );
    t.section('auto mode told it is in a sandbox');
    const places = [
      { guest: 'F:\\SteamLibrary', readOnly: false },
      { guest: 'C:\\PcInstalls\\unreal', readOnly: true },
      { guest: 'C:\\PcState\\Game', readOnly: false },
    ];
    const am = claudeManagedSettings([], null, null, false, { gitFull: true, folders: places });
    const env = am?.autoMode?.environment[1] ?? '';
    t.check(
      env.includes('F:\\SteamLibrary (also C:\\Mirror\\F\\SteamLibrary)') &&
        env.includes('C:\\PcInstalls\\unreal (read-only)') &&
        env.includes('C:\\PcState\\Game') &&
        env.includes('real PC folders') &&
        env.includes('Everything else on C: is temporary'),
      'the environment text names every mapped folder (a drive with its Mirror form, read-only marked)',
    );
    t.check(
      am?.autoMode?.allow.some((r) => r.includes('never') === false && r.includes('merged into the current branch')) ===
        true && am.autoMode.allow.some((r) => r.includes('git clean') && r.includes('uncommitted')),
      'branch delete is limited to merged branches; the delete rule excludes uncommitted work and git clean',
    );
    t.check(
      am?.autoMode?.environment[0] === '$defaults' &&
        am.autoMode.environment[1]?.includes('disposable Windows Sandbox') === true &&
        am.autoMode.allow[0] === '$defaults' &&
        am.autoMode.allow.some((r) => r.includes('merge') && r.includes('Pushing is not covered')) &&
        am.autoMode.allow.some(
          (r) => r.includes('%TEMP%') && r.includes('git clean') && r.includes('C:\\AgentData\\state'),
        ) &&
        am.autoMode.allow.some((r) => r.includes('process id')) &&
        am.permissions === undefined,
      'on: environment and allow start with $defaults and hold the sandbox text, the git, cleanup and process rules',
    );
    t.check(
      !claudeManagedSettings([], null, null, false, { gitFull: false, folders: [] })?.autoMode?.allow.some((r) =>
        r.includes('Local git housekeeping'),
      ) &&
        claudeManagedSettings(['Bash(git push:*)'], null, null, false, null)?.autoMode === undefined &&
        claudeManagedSettings([], null, null, false, null) === null,
      'git access not full: no git rule; off: no autoMode key and no file when nothing else is needed',
    );
    await t.throws(
      () => normalizeOverrides({ provisioning: { claude: { autoModeSandboxContext: true } } }, os.tmpdir(), 'x'),
      'not allowed',
      'a project file cannot set it at all',
    );
    t.check(DEFAULTS.provisioning.claude.autoModeSandboxContext === true, 'on by default');
    t.check(
      attributionEnvironment('aider', false).AIDER_ATTRIBUTE_CO_AUTHORED_BY === 'false' &&
        Object.keys(attributionEnvironment('aider', true)).length === 0 &&
        Object.keys(attributionEnvironment('claude', false)).length === 0,
      'aider gets its attribution variables only while attribution is off',
    );
    t.section('msys runtime');
    t.check(
      !msysRuntimeOk('3.4.9-be82.x86_64') && !msysRuntimeOk('3.5.7') && !msysRuntimeOk('') && !msysRuntimeOk('garbage'),
      'an old or unreadable MSYS runtime does not pass as new',
    );
    t.check(
      msysRuntimeOld('3.4.9-be82.x86_64') &&
        msysRuntimeOld('3.5.7') &&
        !msysRuntimeOld('') &&
        !msysRuntimeOld('garbage'),
      'only a runtime that was read and is old is replaced: an unreadable one keeps the current Git',
    );
    t.check(
      msysRuntimeOk('3.6.12-d25c02bd.x86_64') && msysRuntimeOk('3.6.0') && msysRuntimeOk('4.0.1'),
      'MSYS 3.6 and newer is kept',
    );
    const x64 = portableGitAsset('x64');
    const arm = portableGitAsset('arm64');
    t.check(
      /^v2\.\d+\.\d+(\.\d+)?\.windows\.\d+$/.test(PORTABLE_GIT.tag) &&
        x64.url.includes('/' + PORTABLE_GIT.tag + '/') &&
        /^[0-9a-f]{64}$/.test(x64.sha256) &&
        /^[0-9a-f]{64}$/.test(arm.sha256) &&
        x64.sha256 !== arm.sha256 &&
        arm.name.includes('arm64') &&
        x64.name.includes('64-bit'),
      'the PortableGit download is a fixed Git 2.x release with a checksum for each architecture',
    );
    const verify = async (candidate: string): Promise<void> => {
      if (!fs.existsSync(path.join(candidate, 'bin', 'bash.exe'))) throw new Error('bash.exe missing');
    };
    const root = t.dir('swap-git', 'git');
    t.write(path.join(root, 'cmd', 'git.exe'), 'old git');
    const badWork = t.dir('swap-git', 'git.staging-1');
    t.write(path.join(badWork, 'cmd', 'git.exe'), 'new git without bash');
    const failed = await swapGit(root, badWork, root + '.old-1', verify).then(
      () => false,
      () => true,
    );
    t.check(
      failed && fs.existsSync(path.join(root, 'cmd', 'git.exe')) && !fs.existsSync(root + '.old-1'),
      'a new Git without bash leaves the current one in place and no git.old folder',
    );
    const goodWork = t.dir('swap-git', 'git.staging-2');
    t.write(path.join(goodWork, 'bin', 'bash.exe'), 'bash');
    await swapGit(root, goodWork, root + '.old-2', verify);
    t.check(
      fs.existsSync(path.join(root, 'bin', 'bash.exe')) && fs.existsSync(path.join(root + '.old-2', 'cmd', 'git.exe')),
      'a good new Git takes the place, and the old one waits as git.old-<ms>',
    );
  },
};
