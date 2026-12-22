// Live: the hygiene watch (sandbox\csharp\Hygiene*.cs), only its critical rules: which programs it may end (a hung
// tree, never a busy build, a server, a window or a console host), the disk thresholds, and that cleaning never
// touches source or what a link points at. Every process here is a throwaway this test starts.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { HygieneStatusSchema } from '../shared/hygiene/status.js';
import { SYSTEM } from '../shared/system.js';
import { CSC, WAIT } from './support/live.js';
import type { Suite } from './support/suite.js';

const SOURCES = ['Hygiene.cs', 'HygieneOs.cs', 'HygieneRules.cs', 'HygieneDisk.cs'];

const compile = (sources: string[], exe: string): string => {
  const result = spawnSync(CSC, ['/nologo', '/optimize', '/target:exe', '/out:' + exe, ...sources], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return result.status === 0
    ? ''
    : ((result.stdout ?? '') + (result.stderr ?? '')).trim().slice(0, 1500) || 'csc failed';
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const stop = (pid: number): void => {
  try {
    process.kill(pid);
  } catch {
    /* gone already */
  }
};

interface Row {
  pid: number;
  parent?: number;
  name: string;
  ageMinutes: number;
  idleMinutes?: number;
  idleNow?: boolean;
  known?: boolean;
  orphan?: boolean;
  listener?: boolean;
  debugged?: boolean;
  window?: boolean;
  root?: boolean;
  command?: string;
}

export const hygieneSuite: Suite = {
  name: 'hygiene',
  title: 'live: the reaper ends only hung orphans, the disk levels, the cleaner leaves source and links alone',
  live: true,
  covers: ['src/shared/hygiene/index.ts'],
  timeoutMs: 180000,
  run: async (t) => {
    // A lane's suites share one temp folder: everything here lives in a folder of its own.
    const home = t.dir('hygiene');
    const at = (name: string): string => path.join(home, name);
    const hygiene = at('hygiene.exe');
    const root = path.join(t.packageRoot, 'sandbox', 'csharp');
    const errors = compile(
      SOURCES.map((f) => path.join(root, f)),
      hygiene,
    );
    t.check(!errors, 'hygiene compiles', errors);
    if (errors) return;
    const ask = (...args: string[]): string =>
      spawnSync(hygiene, args, { encoding: 'utf8', windowsHide: true }).stdout.trim();

    t.section('the kill decision');
    {
      // Agent 1 owns everything. All of these have been idle for 130 minutes unless the row says otherwise.
      const idle = { idleMinutes: 130, ageMinutes: 300 };
      const rows: Row[] = [
        { pid: 1, name: 'claude.exe', ageMinutes: 500, root: true },
        { pid: 2, parent: 1, name: 'bash.exe', ageMinutes: 400, idleMinutes: 300 },
        // a hung tree: its parent is gone, nothing below it works -> ended (rule 1)
        { pid: 10, parent: 99, name: 'python.exe', orphan: true, ...idle },
        // a busy build: the orphan cmd waits for cargo, which waits for a working rustc -> left alone
        { pid: 20, parent: 98, name: 'cmd.exe', orphan: true, ...idle },
        { pid: 21, parent: 20, name: 'cargo.exe', ...idle, ageMinutes: 299 },
        { pid: 22, parent: 21, name: 'rustc.exe', idleNow: false, idleMinutes: 0, ageMinutes: 298 },
        // servers: a listener, the wrapper above a listener, shared servers, a window, a console host
        { pid: 30, parent: 97, name: 'node.exe', orphan: true, listener: true, ...idle },
        { pid: 40, parent: 96, name: 'cmd.exe', orphan: true, ...idle },
        { pid: 41, parent: 40, name: 'node.exe', listener: true, ...idle, ageMinutes: 299 },
        { pid: 50, parent: 95, name: 'postgres.exe', orphan: true, ...idle },
        { pid: 51, parent: 95, name: 'java.exe', orphan: true, command: 'java -jar DynamoDBLocal.jar', ...idle },
        { pid: 52, parent: 95, name: 'conhost.exe', orphan: true, ...idle },
        { pid: 71, parent: 94, name: 'gimp.exe', orphan: true, window: true, ...idle },
        // too young, or not measured yet
        { pid: 53, parent: 95, name: 'python.exe', orphan: true, idleMinutes: 30, ageMinutes: 30 },
        { pid: 70, parent: 94, name: 'python.exe', orphan: true, known: false, ageMinutes: 300 },
        // its parent is alive (the agent's bash): idle for 130 min is only reported, 50 min is not
        { pid: 60, parent: 2, name: 'python.exe', idleMinutes: 130, ageMinutes: 200 },
        { pid: 61, parent: 2, name: 'python.exe', idleMinutes: 50, ageMinutes: 200 },
        // a debugger (ending it ends the program it debugs), watchers, and builds waiting for a lock or another session
        { pid: 72, parent: 93, name: 'cdb.exe', orphan: true, ...idle },
        { pid: 73, parent: 93, name: 'node.exe', orphan: true, command: 'node tsc.js --watch', ...idle },
        { pid: 74, parent: 93, name: 'cargo.exe', orphan: true, command: 'cargo watch -x test', ...idle },
        {
          pid: 80,
          parent: 92,
          name: 'dotnet.exe',
          orphan: true,
          command: 'dotnet UnrealBuildTool.dll -WaitMutex',
          ...idle,
        },
        {
          pid: 81,
          parent: 92,
          name: 'dotnet.exe',
          orphan: true,
          command: 'dotnet UnrealBuildTool.dll -WaitMutex',
          idleMinutes: 250,
          ageMinutes: 300,
        },
        // however long it waits, another session's build may hold the lock: told about, never ended
        {
          pid: 82,
          parent: 92,
          name: 'node.exe',
          orphan: true,
          command: 'node npm-cli.js run build',
          idleMinutes: 250,
          ageMinutes: 300,
        },
        // everything below a program with a window (an editor's helpers, a game's workers) belongs to that program
        { pid: 84, parent: 71, name: 'python.exe', ...idle, ageMinutes: 200 },
        { pid: 85, parent: 84, name: 'node.exe', ...idle, ageMinutes: 100 },
        // the program a debugger is attached to (it is not below the debugger)
        { pid: 83, parent: 91, name: 'UnrealEditor.exe', orphan: true, debugged: true, ...idle },
      ];
      const fixture = t.writeJson(at('decide.json'), { strayMinutes: 60, noticeMinutes: 120, processes: rows });
      const lines = ask('--decide', fixture).split(/\r?\n/);
      t.equal(
        lines.map((l) => l.split(' ').slice(0, 2).join(' ')),
        ['kill 10', 'tell 60', 'tell 80', 'tell 81', 'tell 82'],
        'only the hung orphan is ended; busy trees, servers, windows, console hosts, debuggers, watchers and young or unmeasured programs are not; a build (it may wait for a build in another session) or a debugged program is not',
      );
      const off = t.writeJson(at('decide-off.json'), { strayMinutes: null, noticeMinutes: null, processes: rows });
      t.equal(ask('--decide', off), '', 'with both rules off nothing is ended or reported');

      // Rule 3 (report only): a shell that lives long under a session starting many programs a minute. Never ended.
      const polling: Row[] = [
        { pid: 1, name: 'claude.exe', ageMinutes: 500, root: true },
        { pid: 2, parent: 1, name: 'bash.exe', ageMinutes: 200, idleMinutes: 200, orphan: true },
        { pid: 3, parent: 2, name: 'sleep.exe', ageMinutes: 0.2, known: false },
        { pid: 4, parent: 1, name: 'bash.exe', ageMinutes: 30, idleMinutes: 30 },
        { pid: 5, parent: 4, name: 'sleep.exe', ageMinutes: 0.2, known: false },
        { pid: 6, parent: 1, name: 'python.exe', ageMinutes: 200, idleMinutes: 200 },
        { pid: 7, parent: 6, name: 'sleep.exe', ageMinutes: 0.2, known: false },
        { pid: 8, parent: 1, name: 'bash.exe', ageMinutes: 200, idleMinutes: 10 },
      ];
      const loop = (rate: number): string[] =>
        ask(
          '--decide',
          t.writeJson(at('decide-loop-' + rate + '.json'), {
            strayMinutes: 60,
            noticeMinutes: 120,
            startsPerMinute: rate,
            processes: polling,
          }),
        )
          .split(/\r?\n/)
          .map((l) => l.split(' ').slice(0, 2).join(' '));
      t.equal(
        loop(40),
        ['loop 2'],
        'a long-lived shell that starts programs in a loop is reported, never ended; a young shell and a non-shell are not',
      );
      t.equal(loop(5), [''], 'a quiet session reports no loop');
    }

    t.section('the disk levels');
    t.equal(
      [
        ask('--disk-level', '9', '8', '4'),
        ask('--disk-level', '8', '8', '4'),
        ask('--disk-level', '7.9', '8', '4'),
        ask('--disk-level', '4', '8', '4'),
        ask('--disk-level', '3.9', '8', '4'),
        ask('--disk-level', '3.9', 'off', '4'),
        ask('--disk-level', '3.9', '8', 'off'),
        ask('--disk-level', '0.1', 'off', 'off'),
      ],
      ['ok', 'ok', 'warn', 'warn', 'low', 'low', 'warn', 'ok'],
      'free space maps to ok / warn / low at the thresholds, and an "off" threshold never fires',
    );

    t.section('cleaning never touches source');
    {
      t.equal(
        [
          ask('--protected', 'C:\\Projects\\AgentProjects\\game\\src'),
          ask('--protected', 'C:\\AgentData\\tools'),
          ask('--protected', 'C:\\nvm\\cargo-target\\x'),
          ask('--protected', 'C:\\Workspace\\app'),
          ask('--protected', 'C:\\ProjectsX\\a'),
        ],
        ['protected', 'protected', 'protected', 'protected', 'allowed'],
        'project, data, build and workspace folders are protected; a lookalike name is not',
      );
      const temp = at('clean-root');
      const source = at('clean-source');
      fs.mkdirSync(temp);
      fs.mkdirSync(source);
      fs.writeFileSync(path.join(temp, 'hygiene-test-root.txt'), 'test');
      fs.writeFileSync(path.join(source, 'main.rs'), 'fn main() {}');
      const old = new Date(Date.now() - 13 * 3600 * 1000);
      const age = (dir: string): void => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) age(full);
          else fs.utimesSync(full, old, old);
        }
        fs.utimesSync(dir, old, old);
      };
      const make = (name: string, files: Record<string, string>): string => {
        const dir = path.join(temp, name);
        for (const [file, text] of Object.entries(files)) {
          fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
          fs.writeFileSync(path.join(dir, file), text);
        }
        return dir;
      };
      make('old-dir', { 'a.tmp': 'x', 'deep\\b.tmp': 'y' });
      make('fresh-dir', { 'a.tmp': 'x' });
      make('claude', { 'scratch.txt': 'x' });
      make('old-repo', { '.git\\HEAD': 'ref', 'main.c': 'int main(){}' });
      make('nested-repo', { 'a\\b\\repo\\.git\\HEAD': 'ref', 'a\\b\\repo\\main.c': 'int main(){}' });
      make('worktree', { 'wt\\.git': 'gitdir: elsewhere', 'wt\\main.c': 'int main(){}' });
      make('busy-dir', { 'held.bin': 'x', 'other.txt': 'y', 'deep\\c.txt': 'z' });
      const link = spawnSync(SYSTEM.cmd(), ['/c', 'mklink', '/J', path.join(temp, 'old-dir', 'to-source'), source], {
        windowsHide: true,
      });
      const link2 = spawnSync(SYSTEM.cmd(), ['/c', 'mklink', '/J', path.join(temp, 'old-link'), source], {
        windowsHide: true,
      });
      for (const name of ['old-dir', 'claude', 'old-repo', 'nested-repo', 'worktree', 'busy-dir'])
        age(path.join(temp, name));
      fs.utimesSync(source, old, old);
      fs.utimesSync(path.join(source, 'main.rs'), old, old);
      // A program using the folder: one file open without share-delete. The cleaner must leave it whole.
      const holder = spawn(hygiene, ['--hold-open', path.join(temp, 'busy-dir', 'held.bin')], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      let out = '';
      let said = '';
      holder.stdout.on('data', (d: Buffer) => (said += d.toString()));
      try {
        const held = await t.waitFor(() => said.includes('held'), WAIT.screen, 50);
        t.check(held !== null, 'a stand-in program holds a file open');
        out = ask('--clean-test', temp);
      } finally {
        holder.stdin.end();
        if (holder.exitCode === null) holder.kill();
      }
      for (const file of ['held.bin', 'other.txt', 'deep\\c.txt']) {
        t.check(
          fs.existsSync(path.join(temp, 'busy-dir', file)),
          'a folder with an open file is left whole, not half deleted (' + file + ')',
        );
      }
      t.check(
        fs.existsSync(path.join(temp, 'nested-repo', 'a', 'b', 'repo', '.git', 'HEAD')),
        'a working copy nested deep (.git folder at any depth) stays',
      );
      t.check(fs.existsSync(path.join(temp, 'worktree', 'wt', '.git')), 'a git worktree (a .git file) stays');
      t.includes(out, 'CLEANED old-dir', 'an entry untouched for 13 hours is cleaned');
      t.check(!fs.existsSync(path.join(temp, 'old-dir')), 'and is gone');
      t.check(fs.existsSync(path.join(temp, 'fresh-dir')), 'a fresh entry stays');
      t.check(fs.existsSync(path.join(temp, 'claude')), "Claude's own folder stays however old");
      t.check(fs.existsSync(path.join(temp, 'old-repo', 'main.c')), 'an old working copy (a .git folder) stays');
      t.check(
        fs.readFileSync(path.join(source, 'main.rs'), 'utf8') === 'fn main() {}',
        'a link inside a cleaned folder removes the link, never what it points at' +
          (link.status === 0 ? '' : ' (junctions could not be made here)'),
      );
      if (link2.status === 0) t.check(fs.existsSync(path.join(temp, 'old-link')), 'a link at the top is left alone');
    }

    t.section('a session: only the hung orphan ends');
    {
      const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      const jobsDir = at('jobs');
      fs.mkdirSync(jobsDir);
      const jobName = 'Local\\AgentSandboxAgentsJobTest' + process.pid + '-h' + Date.now();
      const env = {
        ...process.env,
        PTYHOST_JOB_NAME: jobName,
        PTYHOST_JOBS_DIR: jobsDir,
        PTYHOST_SESSION_ID: 'hyg-1',
        PTYHOST_SESSION_KIND: 'agent',
      };
      for (const name of ['h2-idle', 'h2-outside']) fs.copyFileSync(path.join(system32, 'PING.EXE'), at(name + '.exe'));
      const pidsFile = at('pids.json');
      const helper = at('helper.js');
      // The helper starts four detached programs and exits at once, so every one of them is an orphan.
      fs.writeFileSync(
        helper,
        'const cp = require("child_process"); const o = { detached: true, stdio: "ignore", windowsHide: true };\n' +
          'const idle = cp.spawn(' +
          JSON.stringify(at('h2-idle.exe')) +
          ', ["-n", "600", "127.0.0.1"], o);\n' +
          'const server = cp.spawn(process.execPath, ["-e", "require(\'net\').createServer().listen(0); setInterval(() => {}, 1000)"], o);\n' +
          'const busy = cp.spawn(process.execPath, ["-e", "for (;;) {}"], o);\n' +
          'for (const c of [idle, server, busy]) c.unref();\n' +
          'require("fs").writeFileSync(' +
          JSON.stringify(pidsFile) +
          ', JSON.stringify({ helper: process.pid, idle: idle.pid, server: server.pid, busy: busy.pid }));\n',
      );
      const rootJs = at('root.js');
      fs.writeFileSync(
        rootJs,
        'require("child_process").spawn(process.execPath, [' +
          JSON.stringify(helper) +
          '], { stdio: "ignore", windowsHide: true });\n' +
          'setInterval(() => {}, 1000);\n',
      );
      const jobrun = at('jobrun.exe');
      const jobrunErrors = compile([path.join(root, 'JobRun.cs'), path.join(root, 'NodeLauncher.cs')], jobrun);
      t.check(!jobrunErrors, 'jobrun compiles', jobrunErrors);
      if (jobrunErrors) return;
      const wrapper = spawn(jobrun, ['--session', '"' + process.execPath + '" "' + rootJs + '"'], {
        env,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      const outside = spawn(at('h2-outside.exe'), ['-n', '600', '127.0.0.1'], { stdio: 'ignore', windowsHide: true });
      let pids: { helper: number; idle: number; server: number; busy: number } | null = null;
      try {
        pids = await t.waitFor(() => {
          try {
            return JSON.parse(fs.readFileSync(pidsFile, 'utf8'));
          } catch {
            return null;
          }
        }, WAIT.screen);
        const marker = await t.waitFor(() => fs.readdirSync(jobsDir).find((n) => n.endsWith('.json')), WAIT.screen);
        const parentGone = pids ? await t.waitFor(() => !alive(pids!.helper), WAIT.screen) : null;
        t.check(
          pids !== null && Boolean(marker) && parentGone !== null,
          'the session lists its job and leaves four orphans',
        );
        if (!pids || !marker) return;
        t.writeJson(at('config.json'), {
          jobsDir,
          statusFile: at('status.json'),
          logFile: at('hygiene.log'),
          noticeFile: at('notice.txt'),
          strayMinutes: 0,
          noticeMinutes: null,
          diskWarnGb: null,
          diskCleanGb: null,
          scanSeconds: 2,
          testNoWindowCheck: true,
        });
        const watch = spawn(hygiene, ['--config', at('config.json'), '--scans', '8', '--interval-seconds', '2'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        const ended = await t.waitFor(() => !alive(pids!.idle), 30000, 250);
        t.check(ended !== null, 'the idle orphan is ended');
        await t.waitFor(() => watch.exitCode !== null, 60000, 250);
        if (watch.exitCode === null) watch.kill();
        t.check(alive(pids.server), 'a listening orphan survives');
        t.check(alive(pids.busy), 'a working orphan survives');
        t.check(alive(outside.pid as number), 'a program outside every session survives');
        t.check(alive(wrapper.pid as number), "the agent itself (the session's root) survives");
        const log = fs.existsSync(at('hygiene.log')) ? fs.readFileSync(at('hygiene.log'), 'utf8') : '';
        t.includes(log, 'ended stray', 'the end is logged with its reason');
        t.includes(log, 'parent gone', 'and says why');
        const status = HygieneStatusSchema.safeParse(JSON.parse(fs.readFileSync(at('status.json'), 'utf8')));
        t.check(status.success && status.data.sessions[0]?.kind === 'agent', 'the status file is valid');
      } finally {
        // Ending JobRun closes the session job: the kernel ends everything the session started.
        spawnSync(path.join(system32, 'taskkill.exe'), ['/F', '/PID', String(wrapper.pid)], { stdio: 'ignore' });
        if (pids) for (const pid of [pids.idle, pids.server, pids.busy]) stop(pid);
        stop(outside.pid as number);
      }
    }
  },
};
