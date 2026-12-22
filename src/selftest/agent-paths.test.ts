// Agent commands in every terminal, SQLite folders of agents, and the PATH rules (planner, rebuild, shell start-up).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULTS, mergeConfig, validateConfig } from '../core/config/index.js';
import { isWin } from '../core/util/index.js';
import { SYSTEM } from '../shared/system.js';
import {
  agentCommand,
  agentShims,
  bootResetPaths,
  defaultOpenCodeSnapshotsOff,
  isCopyableDatabaseFile,
  isDatabaseFile,
  isNewer,
  launcherProgram,
  localStateEntries,
  npmSpec,
  pendingPath,
  shellShimText,
  shimText,
  versionOf,
} from '../guest/agents/agent-files.js';
import {
  appendMissing,
  expandVars,
  installedToolPaths,
  compactPath,
  isGitUsrBin,
  isMsvcToolsDir,
  pathContributors,
  isPinnedNodeDir,
  msvcBeforeGitUsr,
  nodeShimsBeforeBin,
  parseRegPath,
  pathKey,
  planPath,
  rebuildPath,
  remainingDirs,
  sessionPath,
  splitPath,
} from '../guest/setup/path-plan.js';
import { addedPathFolders } from './support/machine-path.js';
import { disableStrayWrappers, findStrayWrappers } from '../guest/toolchains/stray-wrappers.js';
import { ensureClaudeKeybindings, withUnboundChords } from '../guest/setup/claude-keybindings.js';
import { withClipboardKeys, withCopyOnSelect, withReloadEnvironment } from '../host/tools/index.js';
import { HarnessSchema } from '../core/schema/index.js';
import type { Suite } from './support/suite.js';

export const agentPathsSuite: Suite = {
  name: 'agent-paths',
  title: 'agent commands, agent SQLite folders and PATH rules',
  run: async (t) => {
    t.section('agent commands');
    const tools = 'C:\\AgentData\\tools';
    const shims = agentShims(tools, DEFAULTS.harnesses);
    const codex = shims.find((s) => s.name === 'codex');
    t.equal(codex?.command, 'codex', 'codex is typed as codex');
    t.equal(codex?.target, tools + '\\agents\\codex\\codex.cmd', 'an npm agent runs its .cmd');
    t.equal(
      shims.find((s) => s.name === 'claude')?.target,
      tools + '\\agents\\claude\\claude.exe',
      'claude runs its .exe',
    );
    t.check(shims.length === Object.keys(DEFAULTS.harnesses).length, 'every built-in agent gets a command');
    t.equal(agentCommand('aider', DEFAULTS.harnesses.aider), 'aider', 'a uv agent is typed as its uv command');
    const text = shimText(codex!, { node: 'C:\\n\\node.exe', script: 'C:\\r\\agent.js' });
    t.check(
      text.includes('\r\n') && text.includes('install codex') && text.endsWith('%*\r\n'),
      'the command installs on first use',
    );
    t.check(text.includes('if exist "%SBX_REAL%" goto run'), 'an installed agent starts at once');
    t.includes(text, 'if /i "%~1"=="update" goto update', '`codex update` goes to the sandbox updater');
    const claudeShim = shimText(
      shims.find((s) => s.name === 'claude')!,
      { node: 'n.exe', script: 'agent.js' },
    );
    t.includes(claudeShim, 'if /i "%~1"=="update" goto update', '`claude update` goes to the sandbox updater');
    t.includes(claudeShim, '"n.exe" "agent.js" update claude', 'which updates the copy the sandbox runs');
    t.includes(
      claudeShim,
      'if not exist "%SBX_REAL%" ren "%SBX_REAL%.new" "claude.exe"',
      'a waiting update takes over once no claude runs',
    );
    t.check(claudeShim.endsWith('%*\r\n'), 'claude itself still runs last');
    const claudeEntry = shims.find((s) => s.name === 'claude')!;
    const wrapped = shimText({ ...claudeEntry, jobrun: 'C:\\t\\jobrun.exe' }, { node: 'n.exe', script: 'agent.js' });
    t.includes(
      wrapped,
      ':run\r\nif not exist "C:\\t\\jobrun.exe" goto direct\r\nendlocal & "C:\\t\\jobrun.exe" --session "%SBX_REAL%" %*\r\nexit /b %errorlevel%\r\n:direct\r\nendlocal & "%SBX_REAL%" %*\r\n',
      'with jobrun, the shim runs the agent through it and falls back to the program itself',
    );
    t.equal(
      shimText(claudeEntry, { node: 'n.exe', script: 'agent.js' }),
      claudeShim,
      'a shim without jobrun is the text it always was',
    );
    const sh = shellShimText(claudeEntry, 'C:\\nvm\\bin\\claude.cmd', 'C:\\nvm\\bin\\claude.exe');
    t.check(
      sh.startsWith('#!/bin/sh\n') && !sh.includes('\r') && sh.endsWith('exec \'/c/nvm/bin/claude.exe\' "$@"\n'),
      'Git Bash gets an extensionless shim (LF) that hands everything to the .exe beside it',
    );
    const noExe = shellShimText(claudeEntry, 'C:\\nvm\\bin\\claude.cmd', null);
    t.includes(
      noExe,
      '[ "$1" = \'update\' ] && exec cmd //c \'C:\\nvm\\bin\\claude.cmd\' "$@"',
      'without the .exe, `update` is left to the .cmd',
    );
    t.check(!noExe.includes('.new'), 'a waiting update never sends the arguments through cmd');

    const npmLauncher = (tail: string): ReturnType<typeof launcherProgram> =>
      launcherProgram('@ECHO off\r\nSETLOCAL\r\n\r\n' + tail + '\r\n', 'C:\\a', 'C:\\n\\node.exe', () => false);
    t.equal(
      npmLauncher(
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\x\\cli.js" %*',
      ),
      { file: 'C:\\n\\node.exe', args: ['C:\\a\\node_modules\\x\\cli.js'] },
      'a session starts an npm agent with node and its script, not through the .cmd',
    );
    t.equal(
      npmLauncher('"%dp0%\\node_modules\\x\\x.exe"   %*'),
      { file: 'C:\\a\\node_modules\\x\\x.exe', args: [] },
      'or with its .exe',
    );
    t.equal(npmLauncher('"%dp0%\\x.exe" --flag %*'), null, 'a launcher of another form is left to cmd');

    t.section('agent updates');
    t.equal(versionOf('2.1.325 (Claude Code)'), '2.1.325', 'the version in `claude --version`');
    t.check(isNewer('2.1.325', '2.1.296'), 'a later patch is newer');
    t.check(isNewer('2.10.0', '2.9.9'), 'versions compare as numbers, not text');
    t.check(!isNewer('2.1.296', '2.1.296 (Claude Code)'), 'the same version is not newer');
    t.check(!isNewer('1.0.0', '2.0.0'), 'an older release is not newer');
    t.check(isNewer('2.1.325', null), 'an unknown installed version updates');
    t.check(!isNewer('<html>', '2.1.0'), 'an answer without a version never updates');
    t.equal(npmSpec('@anthropic-ai/claude-code@latest'), { name: '@anthropic-ai/claude-code', tag: 'latest' }, 'scope');
    t.equal(npmSpec('@openai/codex'), { name: '@openai/codex', tag: 'latest' }, 'no tag means latest');
    t.equal(npmSpec('aider-chat@1.2.3'), { name: 'aider-chat', tag: null }, 'a pinned version is left alone');
    t.equal(npmSpec('pkg@next'), { name: 'pkg', tag: 'next' }, 'another tag follows that tag');
    t.equal(pendingPath('C:\\a\\claude.exe'), 'C:\\a\\claude.exe.new', 'the update waits beside the program');
    t.equal(DEFAULTS.provisioning.updateAgents, true, 'agents update when the sandbox starts by default');
    t.equal(
      agentShims(tools, { 'bad name': DEFAULTS.harnesses.codex }).length,
      0,
      'an agent name that is not a plain word gets no command file',
    );

    t.section('agent SQLite folders');
    const defaultOpenCodeConfig = defaultOpenCodeSnapshotsOff('{\n  "providers": {}\n}');
    t.includes(
      defaultOpenCodeConfig,
      '"snapshots": false',
      'OpenCode does not fill the sandbox with project snapshots',
    );
    t.equal(
      defaultOpenCodeSnapshotsOff(defaultOpenCodeConfig),
      defaultOpenCodeConfig,
      'the OpenCode snapshot default is idempotent',
    );
    t.equal(
      defaultOpenCodeSnapshotsOff('{ "snapshots": true }'),
      '{ "snapshots": true }',
      'an explicit OpenCode snapshot choice is preserved',
    );
    t.equal(DEFAULTS.harnesses.codex.localState, { CODEX_SQLITE_HOME: 'sqlite' }, 'codex runs its databases locally');
    t.equal(
      DEFAULTS.harnesses.opencode.localState,
      { XDG_DATA_HOME: 'sqlite' },
      'opencode runs its nested XDG database on the sandbox disk',
    );
    const entries = localStateEntries(DEFAULTS.harnesses, 'C:\\AgentData\\state', 'C:\\nvm\\agent-state');
    t.equal(
      entries.map((e) => [e.agent, e.env, e.store, e.local, e.processes[0]]),
      [
        [
          'codex',
          'CODEX_SQLITE_HOME',
          'C:\\AgentData\\state\\codex\\sqlite',
          'C:\\nvm\\agent-state\\codex\\sqlite',
          'codex.exe',
        ],
        [
          'opencode',
          'XDG_DATA_HOME',
          'C:\\AgentData\\state\\opencode\\sqlite',
          'C:\\nvm\\agent-state\\opencode\\sqlite',
          'opencode.exe',
        ],
      ],
      'the two agents save their databases in state and work on the sandbox disk',
    );
    // A user's own harnesses.codex is merged over the built-in one: fields it leaves out (localState) stay.
    const { localState: _omitted, ...pinned } = DEFAULTS.harnesses.codex;
    const merged = (harnesses: unknown): Record<string, { localState?: unknown }> =>
      validateConfig(mergeConfig(DEFAULTS, { harnesses }), 'test').harnesses;
    t.equal(
      [
        merged({ codex: { npmPackage: '@openai/codex@0.9.0' } }).codex.localState,
        merged({ codex: pinned }).codex.localState,
      ],
      [{ CODEX_SQLITE_HOME: 'sqlite' }, { CODEX_SQLITE_HOME: 'sqlite' }],
      'a customized or pinned built-in agent keeps localState from the defaults',
    );
    t.check(
      HarnessSchema.safeParse({ ...DEFAULTS.harnesses.codex, localState: { X: '..\\up' } }).success === false,
      'a local state folder cannot leave the agent state folder',
    );
    t.equal(
      ['state_5.sqlite', 'x.sqlite-wal', 'x.sqlite-shm', 'a.db', 'auth.json'].map(isDatabaseFile),
      [true, true, true, true, false],
      'database files are told apart',
    );
    t.equal(
      ['state_5.sqlite', 'x.sqlite-wal', 'x.sqlite-shm'].map(isCopyableDatabaseFile),
      [true, true, false],
      'the -shm file is not copied (SQLite rebuilds it)',
    );

    t.section('agent files sealed to the last sandbox');
    t.equal(
      bootResetPaths(DEFAULTS.harnesses, 'C:\\AgentData\\state')
        .filter((p) => p.agent === 'codex')
        .map((p) => p.path),
      [
        'C:\\AgentData\\state\\codex\\.sandbox-secrets',
        'C:\\AgentData\\state\\codex\\.sandbox\\setup_marker.json',
        'C:\\AgentData\\state\\codex\\.sandbox\\deny_read_acl_state.json',
        'C:\\AgentData\\state\\codex\\tmp\\arg0',
        'C:\\AgentData\\state\\codex\\tmp\\arg0-windows',
      ],
      "codex's DPAPI-sealed sandbox users and setup marker are removed at boot (CryptUnprotectData otherwise)",
    );
    t.check(
      HarnessSchema.safeParse({ ...DEFAULTS.harnesses.codex, bootReset: ['..\\login'] }).success === false &&
        HarnessSchema.safeParse({ ...DEFAULTS.harnesses.codex, bootReset: ['C:\\Windows'] }).success === false,
      'bootReset takes only plain paths below the agent state folder',
    );

    t.section('PATH planner');
    const present = new Set(['c:\\a', 'c:\\b', 'c:\\c\\d', 'c:\\nvm\\v24.1.0']);
    const exists = (f: string): boolean => present.has(pathKey(f));
    t.equal(
      planPath({ entries: ['C:\\A\\;c:\\b', 'C:\\a', 'C:\\missing;"C:\\C\\D"', '', 'c:/B'], exists }),
      ['C:\\A\\', 'c:\\b', 'C:\\C\\D'],
      'ordered, no duplicates (case, slash, quotes), no missing folders',
    );
    t.equal(
      planPath({ entries: ['C:\\a;C:\\nvm\\v24.1.0'], exists, drop: (f) => isPinnedNodeDir(f, 'C:\\NVM') }),
      ['C:\\a'],
      'a pinned node version is never machine-wide',
    );
    const agentPath = sessionPath({
      commands: 'C:\\nvm\\bin',
      prepend: ['C:\\AgentData\\tools\\bin', 'C:\\AgentData\\tools\\nvm', 'C:\\nvm\\nodejs'],
      base: ['C:\\Windows\\system32', 'c:\\NVM\\bin\\'],
      append: ['C:\\AgentData\\tools\\agents\\codex'],
    });
    t.equal(
      agentPath,
      [
        'C:\\nvm\\bin',
        'C:\\AgentData\\tools\\bin',
        'C:\\AgentData\\tools\\nvm',
        'C:\\nvm\\nodejs',
        'C:\\Windows\\system32',
        'C:\\AgentData\\tools\\agents\\codex',
      ],
      "the sandbox's agent shims come first, before nvm's node folder (an npm -g codex there) and the agent's own folder",
    );
    t.equal(
      planPath({ entries: [agentPath.join(';')], exists: () => true })[0],
      'C:\\nvm\\bin',
      'and stay first on the machine PATH that terminal tabs get',
    );
    t.equal(
      rebuildPath({ machine: agentPath.join(';'), user: 'C:\\nvm\\nodejs', process: '', env: {} }).split(';')[0],
      'C:\\nvm\\bin',
      'a new shell keeps them first',
    );
    t.check(
      isPinnedNodeDir('C:\\nvm\\v24.1.0\\', 'C:\\nvm') && !isPinnedNodeDir('C:\\nvm', 'C:\\nvm'),
      'only versions are pinned',
    );
    t.equal(pathKey('C:\\'), 'c:\\', 'a drive root keeps its slash');
    t.equal(splitPath(' "C:\\a" ;; C:\\b;'), ['C:\\a', 'C:\\b'], 'splitting drops empty parts and quotes');
    t.equal(
      expandVars('%SystemRoot%\\x;%nope%', { SYSTEMROOT: 'C:\\W' }),
      'C:\\W\\x;%nope%',
      'variables expand in any case',
    );
    t.equal(
      appendMissing('C:\\a;C:\\b', 'c:\\B;C:\\n;C:\\skip', (f) => f === 'C:\\skip'),
      'C:\\a;C:\\b;C:\\n',
      'missing folders go last',
    );
    t.equal(
      rebuildPath({
        machine: 'C:\\a\\;%SystemRoot%;C:\\b',
        user: 'c:\\B;C:\\u',
        process: 'C:\\only;C:\\A;C:\\AgentData\\tools\\node',
        env: { SystemRoot: 'C:\\Windows' },
        skip: (f) => pathKey(f) === 'c:\\agentdata\\tools\\node',
      }),
      'C:\\only;C:\\a\\;C:\\Windows;C:\\b;C:\\u',
      'a new shell: process-only entries first, then the registry, no duplicates, no runner node',
    );
    t.equal(
      parseRegPath('\r\nHKEY_LOCAL_MACHINE\\X\r\n    Path    REG_EXPAND_SZ    C:\\a;%SystemRoot%\r\n\r\n'),
      'C:\\a;%SystemRoot%',
      'reg query output is parsed',
    );
    t.equal(parseRegPath('ERROR: nothing'), '', 'no Path value is an empty PATH');

    t.section('MSVC link before Git coreutils link');
    const gitUsr = 'C:\\AgentData\\tools\\git\\usr\\bin';
    const msvcBin = 'C:\\AgentData\\tools\\msvc\\VC\\Tools\\MSVC\\14.44.35207\\bin\\Hostx64\\x64';
    t.check(
      isGitUsrBin(gitUsr) && isGitUsrBin('C:\\Program Files\\Git\\usr\\bin\\') && !isGitUsrBin('C:\\x\\usr\\bin'),
      "only Git's usr\\bin is recognised",
    );
    t.check(isMsvcToolsDir(msvcBin) && !isMsvcToolsDir('C:\\a\\bin'), "MSVC's compiler folder is recognised");
    t.equal(
      msvcBeforeGitUsr(['C:\\a', gitUsr, 'C:\\b', msvcBin, 'C:\\c']),
      ['C:\\a', msvcBin, gitUsr, 'C:\\b', 'C:\\c'],
      'MSVC found after Git usr\\bin moves just before it',
    );
    t.equal(msvcBeforeGitUsr([msvcBin, 'C:\\a', gitUsr]), [msvcBin, 'C:\\a', gitUsr], 'already in order: unchanged');
    t.equal(msvcBeforeGitUsr(['C:\\a', gitUsr]), ['C:\\a', gitUsr], 'no MSVC: unchanged');
    t.equal(
      nodeShimsBeforeBin(['C:\\x', 'C:\\T\\bin', 'C:\\y', 'C:\\T\\shims\\node-pm']),
      ['C:\\x', 'C:\\T\\shims\\node-pm', 'C:\\T\\bin', 'C:\\y'],
      'the npm / pnpm / yarn shims come before tools\\bin, where corepack writes pnpm.cmd',
    );
    t.equal(
      planPath({ entries: [gitUsr, msvcBin], exists: () => true }),
      [msvcBin, gitUsr],
      'the machine PATH plan puts MSVC first',
    );
    t.equal(
      appendMissing(gitUsr, msvcBin).split(';'),
      [msvcBin, gitUsr],
      'a process that gains the MSVC folder later still finds its link first',
    );

    t.equal(
      remainingDirs(['C:\\Tools\\Claude\\', 'C:\\Other'], new Set([pathKey('c:/tools/claude')])),
      ['C:\\Other'],
      'folders the boot already put on the machine PATH are not sent again (matched like pathKey)',
    );

    t.section('installed python and rust on every project');
    const tree = new Set(
      [
        'python\\python-3.9.1\\python.exe',
        'python\\python-3.15.2\\python.exe',
        'python\\python-3.15.2',
        'python\\python2-2.7.18\\python.exe',
        'python\\python-3.20.0',
        'shims\\py.cmd',
        'rust\\cargo\\bin\\rustup.exe',
      ].map((p) => 'c:\\t\\' + p.toLowerCase()),
    );
    const names: Record<string, string[]> = {
      'c:\\t\\python': ['python-3.9.1', 'python-3.15.2', 'python2-2.7.18', 'python-3.20.0'],
    };
    const toolsFs = {
      exists: (f: string): boolean => tree.has(f.toLowerCase()),
      list: (d: string): string[] => names[d.toLowerCase()] ?? [],
    };
    const both = installedToolPaths('C:\\T', toolsFs, new Set(), {});
    t.equal(
      both.append,
      [
        'C:\\T\\python\\python-3.15.2',
        'C:\\T\\python\\python-3.15.2\\Scripts',
        'C:\\T\\shims',
        'C:\\T\\rust\\cargo\\bin',
      ],
      'the newest complete Python (not Python 2, not an unfinished folder) and rust go on PATH',
    );
    t.equal(
      both.vars,
      { PIP_CACHE_DIR: 'C:\\T\\pip-cache', RUSTUP_HOME: 'C:\\T\\rust\\rustup', CARGO_HOME: 'C:\\T\\rust\\cargo' },
      "rust's own tools find their homes",
    );
    t.check(both.summary.length === 2, 'the guide can say what is there');
    t.equal(
      installedToolPaths('C:\\T', toolsFs, new Set(['python', 'rust'])).append,
      [],
      'a toolchain whose step runs brings its own entries',
    );
    t.equal(
      installedToolPaths('C:\\Empty', { exists: () => false, list: () => [] }).append,
      [],
      'nothing installed: nothing added',
    );

    const rustTree = new Set([
      'c:\\t\\rust\\cargo\\bin\\rustup.exe',
      'c:\\t\\rust\\cargo\\bin\\cargo.exe',
      'c:\\t\\shims\\lld-link.exe',
      'c:\\t\\shims\\cargo\\cargo.exe',
    ]);
    const rustFs = { exists: (f: string): boolean => rustTree.has(f.toLowerCase()), list: () => [] };
    // {}: this sandbox itself sets the linker variable, which would count as the user's own.
    const wired = installedToolPaths('C:\\T', rustFs, new Set(['python']), {});
    t.equal(wired.prepend, ['C:\\T\\shims\\cargo'], 'the cargo shim goes first so targets are local');
    t.check(
      wired.vars.AGENT_REAL_CARGO === 'C:\\T\\rust\\cargo\\bin\\cargo.exe' &&
        wired.vars.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER === 'C:\\T\\shims\\lld-link.exe',
      'persisted rust gets lld and the real cargo path',
    );
    rustTree.delete('c:\\t\\shims\\lld-link.exe');
    rustTree.delete('c:\\t\\shims\\cargo\\cargo.exe');
    const bare = installedToolPaths('C:\\T', rustFs, new Set(['python']), {});
    t.check(!bare.prepend.length && !bare.vars.AGENT_REAL_CARGO, 'without the shim files nothing is wired');
    t.equal(
      findStrayWrappers('C:\\bin', () => [
        'cargo.cmd',
        'Python.exe',
        'pnpm.cmd',
        'yarn',
        'npm.cmd',
        'pip3.cmd',
        'x.exe',
      ]),
      ['Python.exe', 'cargo.cmd', 'npm.cmd', 'pip3.cmd'],
      'hand-made cargo/python/npm wrappers are found, the sandbox’s own pnpm/yarn are not',
    );
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stray-bin-'));
    try {
      for (const f of ['cargo', 'cargo.cmd', 'cargo.cmd.disabled', 'node.exe', 'pnpm.cmd'])
        fs.writeFileSync(path.join(binDir, f), f);
      const report = await disableStrayWrappers(binDir, findStrayWrappers(binDir));
      t.equal(
        report.lines.map((l) => l.replace(/ \(rename it back to undo\)$/, '')),
        [
          'Renamed tools\\bin\\cargo to cargo.disabled: it sent Rust builds to the share',
          'Renamed tools\\bin\\cargo.cmd to cargo.cmd.disabled-2: it sent Rust builds to the share',
          "tools\\bin\\node.exe shadows the sandbox's own tool (it shadowed the sandbox's own node); it is a program, so it was left as it is",
        ],
        'text wrappers are renamed, a program is only reported',
      );
      t.check(
        fs.readFileSync(path.join(binDir, 'cargo.cmd.disabled'), 'utf8') === 'cargo.cmd.disabled' &&
          fs.existsSync(path.join(binDir, 'node.exe')) &&
          fs.existsSync(path.join(binDir, 'pnpm.cmd')) &&
          !fs.existsSync(path.join(binDir, 'cargo.cmd')) &&
          !report.warnings.length,
        'an existing .disabled is never overwritten; node.exe and the sandbox’s own pnpm.cmd stay',
      );
    } finally {
      fs.rmSync(binDir, { recursive: true, force: true });
    }
    rustTree.add('c:\\t\\shims\\lld-link.exe');
    t.check(
      installedToolPaths('C:\\T', rustFs, new Set(['python']), {
        CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER: 'D:\\mine\\link.exe',
      }).vars.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER === undefined,
      'a linker the user already set wins',
    );

    t.section('compactPath');
    const there = (d: string): boolean => !/later|gone|agent-sandbox-test-/.test(d);
    const kept = compactPath(
      'C:\\A;%ROOT%\\b;;c:\\a\\;"C:\\Q";C:\\later;C:\\T\\agent-sandbox-test-x1\\bin;C:\\B',
      { ROOT: 'C:' },
      there,
    );
    t.equal(
      kept,
      ['C:\\A', 'C:\\b', 'C:\\Q', 'C:\\later'],
      'expands %VAR%, drops empties, duplicates and test leftovers, keeps a folder not made yet, keeps the order',
    );
    const long = Array.from({ length: 900 }, (_, i) => 'C:\\gone\\' + i).join(';');
    t.equal(compactPath('C:\\A;' + long, {}, there), ['C:\\A'], 'near the limit every missing folder goes');
    t.equal(
      pathContributors(['C:\\a', 'C:\\longer\\one', 'C:\\bb'], 2),
      ['13 C:\\longer\\one', '5 C:\\bb'],
      'the longest folders are named first',
    );

    const regOut = (value: string): string => '    Path    REG_EXPAND_SZ    ' + value + '\r\n';
    t.equal(
      addedPathFolders(regOut('C:\\A;C:\\B'), regOut('c:\\a;C:\\B;C:\\new')),
      ['C:\\new'],
      'the machine PATH guard names only the folders a run added',
    );

    t.section('Windows Terminal reloads the environment');
    t.equal(
      withReloadEnvironment({ compatibility: { reloadEnvironmentVariables: true } }),
      null,
      'already set: unchanged',
    );
    t.equal(
      withReloadEnvironment({ theme: 'dark', compatibility: { other: 1 } })?.compatibility,
      { other: 1, reloadEnvironmentVariables: true },
      'set without touching the rest of compatibility',
    );

    t.equal(withCopyOnSelect({ theme: 'dark' })?.copyOnSelect, true, 'copy on select is added when the key is missing');
    t.equal(withCopyOnSelect({ copyOnSelect: false }), null, 'a copy-on-select value the user set stays');
    t.equal(
      withClipboardKeys({})?.keybindings?.map((b) => b.keys),
      ['ctrl+c', 'ctrl+v'],
      'Ctrl+C (copy) and Ctrl+V (paste) are bound when nothing binds them',
    );
    t.equal(
      withClipboardKeys({ keybindings: [{ id: 'User.x', keys: 'Ctrl+C' }] })?.keybindings?.map((b) => b.keys),
      ['Ctrl+C', 'ctrl+v'],
      "the user's own Ctrl+C binding stays, only Ctrl+V is added",
    );
    t.equal(
      withClipboardKeys({ actions: [{ command: 'unbound', keys: ['ctrl+v'] }] })?.keybindings?.map((b) => b.keys),
      ['ctrl+c'],
      'a Ctrl+V the user unbound stays unbound',
    );
    t.equal(
      withClipboardKeys({ keybindings: [{ keys: 'ctrl+c' }, { keys: 'ctrl + v' }] }),
      null,
      'both keys bound: unchanged',
    );

    t.section('Claude keybindings: no Ctrl chord stops the subagents');
    const kb = t.at('claude-keybindings');
    fs.mkdirSync(kb, { recursive: true });
    const kbFile = path.join(kb, 'keybindings.json');
    t.check(ensureClaudeKeybindings(kbFile), 'a missing file is created');
    const made = JSON.parse(fs.readFileSync(kbFile, 'utf8')) as { bindings: { context: string; bindings: object }[] };
    t.equal(
      made.bindings,
      [{ context: 'Chat', bindings: { 'ctrl+x ctrl+k': null } }],
      'Ctrl+X Ctrl+K is unbound in the Chat context',
    );
    t.check(!ensureClaudeKeybindings(kbFile), 'a second run changes nothing');
    t.equal(
      withUnboundChords({ bindings: [{ context: 'Chat', bindings: { 'Ctrl+X  Ctrl+K': 'chat:killAgents' } }] }),
      null,
      "the owner's own binding of that chord stays",
    );
    t.equal(
      withUnboundChords({ bindings: [{ context: 'Chat', bindings: { 'ctrl+e': 'chat:externalEditor' } }] })?.bindings,
      [{ context: 'Chat', bindings: { 'ctrl+e': 'chat:externalEditor', 'ctrl+x ctrl+k': null } }],
      "the owner's other bindings are kept",
    );
    fs.writeFileSync(kbFile, '{ not json');
    t.check(
      !ensureClaudeKeybindings(kbFile) && fs.readFileSync(kbFile, 'utf8') === '{ not json',
      'a broken file is left alone',
    );

    if (!isWin) return;
    t.section('shell start-up (pathsync.exe and the start-up files)');
    const dir = t.at('pathsync');
    const exe = path.join(dir, 'pathsync.exe');
    fs.mkdirSync(dir, { recursive: true });
    const csc = spawnSync(
      SYSTEM.csc(),
      ['/nologo', '/out:' + exe, path.join(t.packageRoot, 'sandbox', 'csharp', 'PathSync.cs')],
      { encoding: 'utf8', windowsHide: true },
    );
    t.check(csc.status === 0, 'PathSync.cs compiles', csc.stdout);
    if (csc.status !== 0) return;
    const sync = spawnSync(
      exe,
      [
        '--machine',
        'C:\\a\\;%SystemRoot%;C:\\b',
        '--user',
        'c:\\B;C:\\u',
        '--process',
        'C:\\only;C:\\A;C:\\AgentData\\tools\\node',
      ],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, AGENT_TOOLS: 'C:\\AgentData\\tools' } },
    );
    t.equal(
      sync.stdout,
      'C:\\only;C:\\a\\;' + (process.env.SystemRoot ?? 'C:\\Windows') + ';C:\\b;C:\\u',
      'pathsync.exe follows the same rules',
    );
    const root = t.at('shell-root');
    const install = spawnSync(
      SYSTEM.powershell(),
      [
        '-NoLogo',
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(t.packageRoot, 'sandbox', 'scripts', 'install-shell-path.ps1'),
        '-Helper',
        exe,
        '-Root',
        root,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    t.check(install.status === 0, 'install-shell-path.ps1 runs (to a temp folder, no registry)', install.stderr);
    const cmdFile = path.join(dir, 'shell-path.cmd');
    // Quotes and & in the command line of cmd /c must not run the script again (that once looped for ever).
    const nested = spawnSync(SYSTEM.cmd(), ['/d', '/c', 'echo "a & b" & call "' + cmdFile + '" && echo guard-ok'], {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    t.check(
      nested.stdout.includes('guard-ok') && !nested.stdout.includes('RECURSION'),
      'the cmd start-up file leaves `cmd /c` alone',
    );
  },
};
