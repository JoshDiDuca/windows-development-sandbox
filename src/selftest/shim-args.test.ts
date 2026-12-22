// The programs that stand in front of npm, pnpm, yarn and the agents (sandbox/csharp/NodePmShim.cs, JobRun.cs,
// NodeLauncher.cs) must hand a caller's arguments over exactly as the real tool would get them: a batch file or cmd on
// the way changes `react@^18`, runs what follows `a&b` and writes a file for `a>=2`. A table of such arguments goes
// through each of them from Node, PowerShell and Git Bash and is compared with the same call to the tool's script.
import fs from 'node:fs';
import path from 'node:path';
import { exeShimText, shellShimText, type AgentShim } from '../guest/agents/agent-files.js';
import { SYSTEM } from '../shared/system.js';
import type { Suite } from './support/suite.js';
import { runProcess, type ProcResult } from './support/spawn.js';

const CSC = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

const ARGS = [
  'view',
  'react@^18',
  'a&b',
  'a&echo x>stray.txt',
  'a>=2',
  'a|b',
  '<x',
  '%PATH%',
  '%not%',
  '!x!',
  '(x)',
  'two words',
  'say "hi" & ver',
  'trail\\',
  'dir with space\\',
  '',
  'ünï €',
  'line1\nline2 & ver',
  'a;b,c=d',
];

/** Writes what it was started with to the file in ECHO_OUT. */
const ECHO = 'require("fs").writeFileSync(process.env.ECHO_OUT, JSON.stringify(process.argv.slice(2)));\n';

const psQuote = (s: string): string => "'" + s.replace(/'/g, "''") + "'";
const shQuote = (s: string): string => "'" + s.replace(/'/g, "'\\''") + "'";

export const shimArgsSuite: Suite = {
  name: 'shim-args',
  title: 'shims: arguments reach npm, pnpm, yarn and the agents unchanged, with no cmd on the way',
  live: true,
  lane: 'live',
  timeoutMs: 5 * 60 * 1000,
  covers: [
    'sandbox/csharp/NodeLauncher.cs',
    'sandbox/csharp/NodePmShim.cs',
    'sandbox/csharp/JobRun.cs',
    'sandbox/csharp/WorkspaceMembers.cs',
    'sandbox/csharp/HeavySlot.cs',
  ],
  run: async (t) => {
    const bin = fs.realpathSync.native(t.dir('bin'));
    const work = fs.realpathSync.native(t.dir('work dir'));
    const csharp = (file: string): string => path.join(t.packageRoot, 'sandbox', 'csharp', file);
    const compile = async (sources: string[], out: string, extra: string[] = []): Promise<string> => {
      const r = await runProcess(CSC, ['/nologo', '/optimize', '/out:' + out, ...extra, ...sources.map(csharp)]);
      return r.status === 0 ? '' : r.out + r.err;
    };
    t.section('build');
    const npm = path.join(bin, 'npm.exe');
    const jobrun = path.join(bin, 'jobrun.exe');
    const failed = [
      await compile(['NodePmShim.cs', 'NodeLauncher.cs', 'WorkspaceMembers.cs', 'HeavySlot.cs'], npm),
      await compile(['JobRun.cs', 'NodeLauncher.cs'], jobrun, ['/r:System.Management.dll']),
    ].filter(Boolean);
    t.check(!failed.length, 'NodePmShim.cs and JobRun.cs compile', failed.join('\n'));
    if (failed.length) return;
    for (const name of ['pnpm', 'yarn']) fs.copyFileSync(npm, path.join(bin, name + '.exe'));

    const real = fs.realpathSync.native(t.dir('real tools'));
    const write = (file: string, text: string): string => {
      const full = path.join(real, file);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
      return full;
    };
    const echo = write('echo.js', ECHO);
    // npm.cmd's layout, a corepack launcher and an npm "cmd-shim".
    write('node_modules\\npm\\bin\\npm-cli.js', ECHO);
    const npmCmd = write('npm.cmd', '@echo off\r\nrem never run\r\nexit /b 9\r\n');
    const pnpmCmd = write(
      'pnpm.cmd',
      '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\echo.js" %*\r\n) ELSE (\r\n' +
        '  @SET PATHEXT=%PATHEXT:;.JS;=;%\r\n  node  "%~dp0\\echo.js" %*\r\n)\r\n',
    );
    const cmdShim =
      '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n' +
      'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n' +
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\echo.js" %*\r\n';
    const yarnCmd = write('yarn.cmd', cmdShim);

    const out = path.join(t.dir('out'), 'argv.json');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: path.dirname(process.execPath) + ';' + process.env.PATH,
      ECHO_OUT: out,
      AGENT_REAL_NPM: npmCmd,
      AGENT_REAL_PNPM: pnpmCmd,
      AGENT_REAL_YARN: yarnCmd,
      AGENT_NODE_BIND: '0',
      PTYHOST_JOBS_DIR: t.dir('jobs'),
    };
    // No config of the machine's may name another npm prefix here.
    for (const key of Object.keys(env))
      if (/^npm_config_(prefix|globalconfig|userconfig)$|^PREFIX$/i.test(key)) delete env[key];

    // The agents: `<name>.exe` (a copy of jobrun), its .shim and the Git Bash script, as the boot writes them.
    const installJs = write(
      'install.js',
      'const fs = require("fs");\nif (process.argv[2] === "install") fs.copyFileSync(__dirname + "/yarn.cmd", ' +
        '__dirname + "/" + process.argv[3] + ".cmd");\nelse fs.writeFileSync(process.env.ECHO_OUT, ' +
        'JSON.stringify(process.argv.slice(2)));\n',
    );
    const install = { node: process.execPath, script: installJs };
    const agent = (name: string, target: string, flags: string[] = []): string => {
      const exe = path.join(bin, name + '.exe');
      const shim: AgentShim = { name, command: name, target, ...(flags.length ? { arguments: flags } : {}) };
      fs.copyFileSync(jobrun, exe);
      fs.writeFileSync(path.join(bin, name + '.shim'), exeShimText(shim, install));
      fs.writeFileSync(path.join(bin, name), shellShimText(shim, path.join(bin, name + '.cmd'), exe));
      return exe;
    };
    const npmAgent = agent('npmagent', write('npmagent.cmd', cmdShim), ['--flag', 'model="m"']);
    const exeAgent = agent('exeagent', process.execPath, ['"' + echo + '"']);

    const node = process.execPath;
    const cases: { label: string; exe: string; script: string; fixed: string[] }[] = [
      { label: 'npm', exe: npm, script: echo, fixed: [] },
      { label: 'pnpm', exe: path.join(bin, 'pnpm.exe'), script: echo, fixed: [] },
      { label: 'yarn', exe: path.join(bin, 'yarn.exe'), script: echo, fixed: [] },
      { label: 'npm agent', exe: npmAgent, script: echo, fixed: ['--flag', 'model=m'] },
      { label: 'exe agent', exe: exeAgent, script: echo, fixed: [] },
    ];
    const read = (): string[] | null => {
      try {
        const got = JSON.parse(fs.readFileSync(out, 'utf8')) as string[];
        fs.rmSync(out);
        return got;
      } catch {
        return null; // nothing ran
      }
    };
    const strays = (): string[] => fs.readdirSync(work).filter((f) => !/\.(ps1|sh)$/.test(f));
    const check = (label: string, r: ProcResult, expected: string[] | null): void => {
      t.equal(read(), expected, label + ': the same arguments as the tool itself gets');
      t.check(r.status === 0, label + ': exit code 0', r.out + r.err);
      t.equal(strays(), [], label + ': no stray file');
    };

    t.section('from a program');
    for (const c of cases)
      check('node ' + c.label, await runProcess(c.exe, ARGS, { cwd: work, env }), [...c.fixed, ...ARGS]);

    /** Runs `<program> ...ARGS` from a shell script: once the tool's script with node, once the shim. */
    const fromShell = async (
      shell: string,
      file: string,
      text: (program: string, fixed: string[]) => string,
      start: (script: string) => [string, string[]],
      list: typeof cases,
    ): Promise<void> => {
      for (const c of list) {
        const script = path.join(work, file);
        const run = async (program: string, fixed: string[]): Promise<ProcResult> => {
          fs.writeFileSync(script, text(program, fixed));
          return runProcess(...start(script), { cwd: work, env });
        };
        const direct = await run(node, [c.script, ...c.fixed]);
        const expected = read();
        t.check(expected !== null, shell + ' ' + c.label + ': the script itself runs', direct.out + direct.err);
        check(shell + ' ' + c.label, await run(c.exe, []), expected);
      }
    };

    t.section('from PowerShell');
    await fromShell(
      'PowerShell',
      'run.ps1',
      (program, fixed) =>
        '\ufeff& ' + [program, ...fixed, ...ARGS].map(psQuote).join(' ') + '\r\nexit $LASTEXITCODE\r\n',
      (script) => [SYSTEM.powershell(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script]],
      cases,
    );

    t.section('from Git Bash');
    const bash = [process.env.AGENT_TOOLS, process.env.ProgramFiles]
      .flatMap((root) => (root ? [path.join(root, 'git'), path.join(root, 'Git')] : []))
      .map((root) => path.join(root, 'usr', 'bin', 'bash.exe'))
      .find((exe) => fs.existsSync(exe));
    if (!bash) t.skip('Git Bash (not found)');
    else {
      const posix = (p: string): string => p.replace(/\\/g, '/');
      await fromShell(
        'Git Bash',
        'run.sh',
        (program, fixed) => [posix(program), ...fixed, ...ARGS].map(shQuote).join(' ') + '\n',
        (script) => [bash, [posix(script)]],
        // The extensionless agent scripts are what Git Bash finds by name.
        cases.map((c) => (c.label.endsWith('agent') ? { ...c, exe: c.exe.replace(/\.exe$/, '') } : c)),
      );
    }

    t.section('first use, a waiting update, the update word');
    const later = agent('later', path.join(real, 'later.cmd'));
    check('first use', await runProcess(later, ARGS, { cwd: work, env }), ARGS);
    fs.writeFileSync(path.join(real, 'later.cmd.new'), '@exit /b 9\r\n');
    check('a waiting update', await runProcess(later, ARGS, { cwd: work, env }), ARGS);
    t.check(fs.existsSync(path.join(real, 'later.cmd.new')), 'the waiting update is left for the next session start');
    const claude = path.join(bin, 'claude.exe');
    fs.copyFileSync(jobrun, claude);
    fs.writeFileSync(
      path.join(bin, 'claude.shim'),
      exeShimText({ name: 'claude', command: 'claude', target: node }, install),
    );
    check('update', await runProcess(claude, ['update'], { cwd: work, env }), ['update', 'claude']);

    t.section('a launcher that is not understood');
    const odd = write('odd.cmd', '@echo off\r\necho ran>"%ECHO_OUT%"\r\n');
    const plain = await runProcess(npm, ['view', 'x'], { cwd: work, env: { ...env, AGENT_REAL_NPM: odd } });
    t.check(plain.status === 0 && fs.existsSync(out), 'plain arguments still go to it', plain.out + plain.err);
    fs.rmSync(out, { force: true });
    const refused = await runProcess(npm, ['view', 'a&ver'], { cwd: work, env: { ...env, AGENT_REAL_NPM: odd } });
    t.check(
      refused.status === 1 && !fs.existsSync(out),
      'arguments cmd would change are refused, not run',
      refused.out,
    );
    t.includes(refused.err, 'cmd.exe would change these arguments', 'and it says why');
    t.equal(strays(), [], 'no stray file');

    t.section('a newer npm under the prefix');
    write('node_modules\\npm\\bin\\npm-prefix.js', 'console.log(process.env.npm_config_prefix);\n');
    write('newer\\node_modules\\npm\\bin\\npm-cli.js', ECHO.replace('slice(2))', 'slice(2).concat("newer"))'));
    const newer = await runProcess(npm, ['view'], {
      cwd: work,
      env: { ...env, npm_config_prefix: path.join(real, 'newer') },
    });
    check('the npm of the prefix', newer, ['view', 'newer']);
  },
};
