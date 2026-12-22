// Live: the terminal path as you use it. An outer ptyhost stands in for Windows Terminal (it hosts the console, like
// Windows Terminal's own pseudo console) and runs the real viewer/attach client (runTerminalClient), which is attached
// to an inner ptyhost running a stand-in agent. The agent turns SGR mouse tracking on and echoes every byte it reads.
// Checks: clicks and the wheel reach the agent, Backspace stays Backspace, a split escape sequence arrives whole,
// 500 printed lines scroll through as lines (no alternate screen, no scrollback clear), a viewer that joins after
// a screen clear still gets mouse tracking, and drag and motion reports reach the agent only once it asked for them.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { encodeFrame, FrameReader, FrameType, helloFrame, HelloFlag, resizeFrame } from '../shared/pty/index.js';
import { SYSTEM } from '../shared/system.js';
import { exeShimText, shimText } from '../guest/agents/agent-files.js';
import { GateEventSchema, type GateEvent } from '../guest/governor/core.js';
import { CSC, openViewer, tail, WAIT, type Viewer } from './support/live.js';
import type { Suite } from './support/suite.js';

/**
 * The stand-in agent: VT input and SGR mouse tracking on, echoes what it reads ("got <1b>[<0;10;5M"). L prints 500
 * lines, K clears the screen, D turns drag reports on (1002), A every motion (1003), q quits.
 */
const AGENT_CS = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
static class MouseAgent
{
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
    [DllImport("kernel32.dll")] static extern bool GetConsoleMode(IntPtr h, out uint m);
    [DllImport("kernel32.dll")] static extern bool SetConsoleMode(IntPtr h, uint m);
    [DllImport("kernel32.dll")] static extern bool ReadFile(IntPtr h, byte[] b, int n, out int read, IntPtr o);
    static void Say(string s) { Console.Out.Write(s); Console.Out.Flush(); }
    static int Main()
    {
        IntPtr input = GetStdHandle(-10), output = GetStdHandle(-11);
        uint mode;
        GetConsoleMode(output, out mode); SetConsoleMode(output, mode | 4);
        SetConsoleMode(input, 0x200);
        Say("\x1b[?1000h\x1b[?1006hAGENT-READY\r\n");
        var buffer = new byte[512];
        int n;
        while (ReadFile(input, buffer, buffer.Length, out n, IntPtr.Zero) && n > 0)
        {
            var text = new StringBuilder();
            for (int i = 0; i < n; i++) text.Append(buffer[i] < 32 || buffer[i] > 126 ? "<" + buffer[i].ToString("x2") + ">" : ((char)buffer[i]).ToString());
            string got = text.ToString();
            Say("got " + got + "\r\n");
            if (got == "L") { var lines = new StringBuilder(); for (int i = 1; i <= 500; i++) lines.Append("line " + i + "\r\n"); Say(lines.ToString() + "LINES-DONE\r\n"); }
            if (got == "K") Say("\x1b[2J\x1b[HCLEARED\r\n");
            if (got == "D") Say("\x1b[?1002hDRAG-ON\r\n");
            if (got == "A") Say("\x1b[?1003hMOVE-ON\r\n");
            if (got == "S") Say("SIZE=" + Console.WindowWidth + "x" + Console.WindowHeight + "\r\n");
            if (got == "q") break;
        }
        // Exits with mouse tracking still on (like a crash): the client must turn it off.
        return 0;
    }
}
`;

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });

const compile = (source: string | string[], exe: string): string => {
  const result = spawnSync(CSC, ['/nologo', '/optimize', '/target:exe', '/out:' + exe, ...[source].flat()], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return result.status === 0
    ? ''
    : ((result.stdout ?? '') + (result.stderr ?? '')).trim().slice(0, 1500) || 'csc failed';
};

/**
 * conpty.dll as a sandbox has it (C:\AgentData\tools\conpty), when this machine has one; else only Windows' own is
 * tested.
 */
const conptyDll = (): string | null => {
  const dll = path.join(process.env.AGENT_DATA_DIR ?? 'C:\\AgentData', 'tools', 'conpty', 'conpty.dll');
  return fs.existsSync(dll) && fs.existsSync(path.join(path.dirname(dll), 'OpenConsole.exe')) ? dll : null;
};

export const liveTerminalSuite: Suite = {
  name: 'live-terminal',
  runsEntries: ['src/guest/entries/daemon.ts', 'src/guest/entries/view.ts'],
  covers: [
    'sandbox/csharp/PtyHost.cs',
    'sandbox/csharp/VtInput.cs',
    'sandbox/csharp/JobRun.cs',
    'sandbox/csharp/NodeLauncher.cs',
    'src/selftest/support/WindowProbe.cs',
  ],
  title: 'live: the viewer/attach client in a terminal (mouse clicks and wheel, keys, scrolling lines, late viewers)',
  live: true,
  timeoutMs: 300000,
  run: async (t) => {
    // Session markers of every ptyhost these tests start go to a folder of the test's own.
    const savedJobsDir = process.env.PTYHOST_JOBS_DIR;
    process.env.PTYHOST_JOBS_DIR = t.at('jobs');
    const ptyhost = t.at('ptyhost.exe');
    const agent = t.at('mouse-agent.exe');
    fs.writeFileSync(t.at('mouse-agent.cs'), AGENT_CS);
    const errors =
      compile(path.join(t.packageRoot, 'sandbox', 'csharp', 'PtyHost.cs'), ptyhost) ||
      compile(t.at('mouse-agent.cs'), agent);
    t.check(!errors, 'ptyhost and the stand-in agent compile', errors);
    if (errors) return;

    t.section('what a program leaves running ends with it (no leftover processes)');
    {
      // A copy of PING with a name of its own, started detached and hidden (its own console, so closing the pseudo
      // console does not end it), by a program that then exits.
      const probe = t.at('leftover-probe.exe');
      fs.copyFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'PING.EXE'), probe);
      const starter =
        '"' +
        SYSTEM.powershell() +
        '" -NoProfile -Command "Start-Process -WindowStyle Hidden -FilePath \'' +
        probe +
        "' -ArgumentList '-n','120','127.0.0.1'; Start-Sleep -Seconds 5\"";
      const host = spawn(ptyhost, [String(await freePort()), 'tok', '80', '24', t.at('leftover.log'), starter], {
        env: { ...process.env, PTYHOST_BIND: 'loopback' },
        stdio: 'ignore',
        windowsHide: true,
      });
      const probeRunning = (): boolean =>
        spawnSync(SYSTEM.tasklist(), ['/FI', 'IMAGENAME eq leftover-probe.exe', '/NH'], { encoding: 'utf8' })
          .stdout.toLowerCase()
          .includes('leftover-probe.exe');
      await t.waitFor(probeRunning, WAIT.screen);
      t.check(probeRunning(), 'the program started a background process of its own');
      await t.waitFor(() => host.exitCode !== null, 30000);
      await t.waitFor(() => !probeRunning(), 5000);
      const log = fs.existsSync(t.at('leftover.log')) ? fs.readFileSync(t.at('leftover.log'), 'utf8') : '';
      t.check(
        !probeRunning() && /ended [1-9]\d* process\(es\) the program left running/.test(log),
        'when the program exits, the background process it left running is ended too',
        log.slice(-400),
      );
      if (probeRunning())
        spawnSync(
          path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/F', '/IM', 'leftover-probe.exe'],
          {
            stdio: 'ignore',
          },
        );
    }

    t.section('a ptyhost ended from outside: what it recorded is ended, and nothing else');
    {
      // ptyhost records its program's process tree (PTYHOST_TREE_FILE); --end-tree ends it once ptyhost is gone,
      // checking every process by id and start time.
      const record = t.at('tree.json');
      const ping = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'PING.EXE');
      const holder = '"' + SYSTEM.cmd() + '" /c "' + ping + '" -n 120 127.0.0.1 >nul';
      const host = spawn(ptyhost, [String(await freePort()), 'tok', '80', '24', t.at('tree.log'), holder], {
        // The job would end the program itself when ptyhost dies: this checks the process-tree fallback.
        env: { ...process.env, PTYHOST_BIND: 'loopback', PTYHOST_TREE_FILE: record, PTYHOST_END_PROCESSES: '0' },
        stdio: 'ignore',
        windowsHide: true,
      });
      interface TreeRecord {
        ptyhost: { pid: number; start: string };
        processes: { pid: number; start: string }[];
      }
      const read = (file: string): TreeRecord | null => {
        try {
          return JSON.parse(fs.readFileSync(file, 'utf8')) as TreeRecord;
        } catch {
          return null;
        }
      };
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      // The program (cmd) and the PING it started, once ptyhost has followed the tree (every 3 s).
      const recorded = await t.waitFor(() => {
        const r = read(record);
        return r && r.ptyhost.pid === host.pid && r.processes.length >= 2 ? r : null;
      }, WAIT.screen);
      t.check(recorded !== null, 'ptyhost records its program and what it started', JSON.stringify(read(record)));
      if (recorded) {
        const endTree = (file: string): { status: number | null; stdout: string } => {
          const r = spawnSync(ptyhost, ['--end-tree', file], { encoding: 'utf8', windowsHide: true });
          return { status: r.status, stdout: (r.stdout ?? '').trim() };
        };
        const copy = t.at('tree-copy.json');
        fs.writeFileSync(copy, JSON.stringify(recorded));
        const whileRunning = endTree(copy);
        // The same ids with other start times: what a reused id looks like.
        const forged = t.at('tree-forged.json');
        fs.writeFileSync(
          forged,
          JSON.stringify({
            ptyhost: { pid: recorded.ptyhost.pid, start: '1' },
            processes: recorded.processes.map((p) => ({ pid: p.pid, start: String(BigInt(p.start) + 1n) })),
          }),
        );
        const reused = endTree(forged);
        t.check(
          whileRunning.status === 3 &&
            reused.status === 0 &&
            reused.stdout === 'ended 0 process(es)' &&
            recorded.processes.every((p) => alive(p.pid)),
          'nothing is ended while the ptyhost that recorded it runs, nor a process whose id was reused (start time)',
          JSON.stringify({ whileRunning, reused }),
        );
        host.kill();
        await t.waitFor(() => host.exitCode !== null, 10000);
        const left = fs.existsSync(record);
        const ended = endTree(record);
        await t.waitFor(() => recorded.processes.every((p) => !alive(p.pid)), 10000);
        t.check(
          left && ended.status === 0 && recorded.processes.every((p) => !alive(p.pid)),
          'a ptyhost ended from outside leaves its record, and --end-tree ends the processes in it',
          JSON.stringify({ left, ended, alive: recorded.processes.filter((p) => alive(p.pid)) }),
        );
      }
      try {
        if (host.exitCode === null) host.kill();
      } catch {
        /* it ended between the check and the kill: nothing left to stop */
      }
    }

    t.section("a session's job: what it started ends when the session does, whatever hid it from the process tree");
    {
      // Jobs and markers of the test's own (PTYHOST_JOB_NAME, PTYHOST_JOBS_DIR), never the agents' real ones.
      const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      const jobsDir = t.at('session-jobs');
      const jobName = 'Local\\AgentSandboxAgentsJobTest' + process.pid + '-s' + Date.now();
      const sessionEnv = (id: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
        ...process.env,
        PTYHOST_BIND: 'loopback',
        PTYHOST_JOB_NAME: jobName,
        PTYHOST_JOBS_DIR: jobsDir,
        PTYHOST_SESSION_ID: id,
        PTYHOST_SESSION_KIND: 'agent',
        ...extra,
      });
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const pidsOf = (image: string): number[] =>
        spawnSync(SYSTEM.tasklist(), ['/FI', 'IMAGENAME eq ' + image, '/FO', 'CSV', '/NH'], { encoding: 'utf8' })
          .stdout.split(/\r?\n/)
          .flatMap((line) => {
            const m = /^"[^"]+","(\d+)"/.exec(line.trim());
            return m ? [Number(m[1])] : [];
          });
      // `start /b` hands the PING to a console of its own and the cmd that started it ends at once: ptyhost's process
      // tree (it looks every 3 seconds) never sees the PING, only the job holds it.
      const hideAndSeek = (name: string): { probe: string; spawner: string } => {
        const probe = t.at(name + '.exe');
        fs.copyFileSync(path.join(system32, 'PING.EXE'), probe);
        fs.writeFileSync(t.at(name + '.cmd'), '@start "" /b "' + probe + '" -n 600 127.0.0.1 >nul\r\n');
        const spawner = t.at(name + '.js');
        fs.writeFileSync(
          spawner,
          'const cp = require("child_process");\n' +
            'cp.spawn(process.env.ComSpec, ["/c", ' +
            JSON.stringify(t.at(name + '.cmd')) +
            '], { stdio: "ignore", windowsHide: true });\n' +
            'setTimeout(() => {}, ' +
            (name.startsWith('jr') ? 600000 : 2500) +
            ');\n',
        );
        return { probe, spawner };
      };
      const stop = (pid: number): void => {
        try {
          process.kill(pid);
        } catch {
          /* gone already */
        }
      };
      /** JobRun names its job after itself (t<pid>-<start>): find the marker its process wrote. */
      const markerOwnedBy = (pid: number): { root: { pid: number } } | null => {
        try {
          for (const file of fs.readdirSync(jobsDir).filter((n) => n.endsWith('.json'))) {
            const m = JSON.parse(fs.readFileSync(path.join(jobsDir, file), 'utf8')) as {
              owner: { pid: number };
              root: { pid: number };
            };
            if (m.owner.pid === pid) return m;
          }
        } catch {
          /* not written yet */
        }
        return null;
      };
      /** The marker of a session: named after its run (<session id>-<run number>), so look the session id up. */
      const marker = (id: string): { job: string; kind: string; root: { pid: number } } | null => {
        try {
          for (const file of fs.readdirSync(jobsDir).filter((n) => n.endsWith('.json'))) {
            const m = JSON.parse(fs.readFileSync(path.join(jobsDir, file), 'utf8')) as {
              job: string;
              kind: string;
              session: string;
              root: { pid: number };
            };
            if (m.session === id) return m;
          }
        } catch {
          /* not written yet */
        }
        return null;
      };

      for (const off of [false, true]) {
        const id = off ? 'job-off' : 'job-on';
        const name = off ? 'probe-off' : 'probe-on';
        const { spawner } = hideAndSeek(name);
        const command = '"' + process.execPath + '" "' + spawner + '"';
        const host = spawn(ptyhost, [String(await freePort()), 'tok', '80', '24', t.at(id + '.log'), command], {
          env: sessionEnv(id, off ? { PTYHOST_END_PROCESSES: '0' } : {}),
          stdio: 'ignore',
          windowsHide: true,
        });
        try {
          const ping = await t.waitFor(() => pidsOf(name + '.exe')[0] ?? null, WAIT.screen);
          t.check(ping !== null, 'the program leaves a program running that the process tree cannot see (' + id + ')');
          if (!off) {
            const m = await t.waitFor(() => marker(id), WAIT.screen);
            t.check(
              m !== null && m.kind === 'agent' && m.job.startsWith(jobName + '-Session-'),
              'the running session is listed with its job and kind',
              JSON.stringify(m),
            );
          }
          await t.waitFor(() => host.exitCode !== null, 30000);
          if (ping !== null) {
            if (off) {
              // Control: without the job (PTYHOST_END_PROCESSES=0) the same program survives its session.
              await new Promise((r) => setTimeout(r, 1500));
              t.check(alive(ping), 'with endSessionProcesses off, it survives (the job is what ends it)');
            } else {
              const gone = await t.waitFor(() => !alive(ping), 10000);
              t.check(gone !== null, 'when the session ends, its job ends what the program started', 'pid ' + ping);
              stop(ping);
              t.check(marker(id) === null, "and the session's marker is deleted");
              const log = fs.readFileSync(t.at(id + '.log'), 'utf8');
              t.includes(log, 'session job closed', 'ptyhost logs that it closed the session job');
            }
          }
        } finally {
          // Whatever the case above saw, what it started is ended here: a PING left running keeps its file, and with it
          // the test's folder. The spawner waits for its cmd, so nothing can still start one after the session.
          if (host.exitCode === null) host.kill();
          await t.waitFor(() => host.exitCode !== null || host.signalCode !== null, 10000);
          for (const pid of pidsOf(name + '.exe')) stop(pid);
          const gone = await t.waitFor(() => pidsOf(name + '.exe').length === 0, 10000);
          t.check(gone !== null, 'no ' + name + ' is left running');
        }
      }

      // The agent shim's wrapper: JobRun --session, ended by force (a closed terminal tab, Task Manager).
      const jobrun = t.at('jobrun.exe');
      const jobrunErrors = compile(
        ['JobRun.cs', 'NodeLauncher.cs'].map((file) => path.join(t.packageRoot, 'sandbox', 'csharp', file)),
        jobrun,
      );
      t.check(!jobrunErrors, 'jobrun compiles', jobrunErrors);
      if (!jobrunErrors) {
        const { spawner } = hideAndSeek('jr-probe');
        const wrapper = spawn(jobrun, ['--session', '"' + process.execPath + '" "' + spawner + '"'], {
          env: sessionEnv('jr-1'),
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
        const ping = await t.waitFor(() => pidsOf('jr-probe.exe')[0] ?? null, WAIT.screen);
        const m = await t.waitFor(() => (wrapper.pid ? markerOwnedBy(wrapper.pid) : null), WAIT.screen);
        t.check(ping !== null && m !== null, 'JobRun --session runs the program and lists its job', JSON.stringify(m));
        if (wrapper.pid && ping !== null && m) {
          spawnSync(path.join(system32, 'taskkill.exe'), ['/F', '/PID', String(wrapper.pid)], { stdio: 'ignore' });
          const gone = await t.waitFor(() => !alive(ping) && !alive(m.root.pid), 10000);
          t.check(gone !== null, 'killing JobRun ends the program and everything it started', 'pid ' + ping);
          stop(ping);
          stop(m.root.pid);
        }
        // Whatever happened above, nothing of this part is left running.
        if (wrapper.exitCode === null) wrapper.kill();
        if (ping !== null) stop(ping);

        // JobRun --outside: the server it starts belongs to no job, not even the one it is called from.
        const result = t.at('outside-result.txt');
        const outsideLog = t.at('outside.log');
        fs.writeFileSync(
          t.at('outside.js'),
          'const cp = require("child_process");\n' +
            'const J = ' +
            JSON.stringify(jobrun) +
            ';\n' +
            'const inside = cp.execSync(\'"\' + J + \'" --in-job\', { encoding: "utf8" }).trim();\n' +
            "const started = cp.execSync('\"' + J + '\" --outside \"' + " +
            JSON.stringify(outsideLog) +
            ' + \'" "\' + J + \'" --in-job\', { encoding: "utf8" }).trim();\n' +
            'require("fs").writeFileSync(' +
            JSON.stringify(result) +
            ', inside + " " + started);\n',
        );
        const outer = spawn(jobrun, ['--session', '"' + process.execPath + '" "' + t.at('outside.js') + '"'], {
          env: sessionEnv('jr-2'),
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
        const answered = await t.waitFor(
          () => (fs.existsSync(result) ? fs.readFileSync(result, 'utf8') : null),
          WAIT.screen,
        );
        const outsideAnswer = await t.waitFor(
          () =>
            fs.existsSync(outsideLog) && fs.readFileSync(outsideLog, 'utf8').trim()
              ? fs.readFileSync(outsideLog, 'utf8').trim()
              : null,
          WAIT.screen,
        );
        t.check(
          answered !== null && /^yes \d+$/.test(answered) && outsideAnswer === 'no',
          'a program started with --outside is in no job, though its caller is in the session job',
          JSON.stringify({ answered, outsideAnswer }),
        );
        await t.waitFor(() => outer.exitCode !== null, 30000);
        if (outer.exitCode === null) outer.kill();

        // A program with a visible window (an editor the agent opened) is spared with its whole process tree (VS Code's
        // renderer and extension host hold the unsaved work); the rest ends at once and nothing waits for the window.
        // The stand-in's window counts as visible to Windows, but is never seen on this desktop (WindowProbe.cs).
        {
          const form = t.at('window-probe.exe');
          const child = t.at('window-child.exe');
          fs.copyFileSync(path.join(system32, 'PING.EXE'), child);
          const probeSource = path.join(t.packageRoot, 'src', 'selftest', 'support', 'WindowProbe.cs');
          const built = spawnSync(
            CSC,
            [
              '/nologo',
              '/target:winexe',
              '/r:System.Windows.Forms.dll,System.Drawing.dll',
              '/out:' + form,
              probeSource,
            ],
            { encoding: 'utf8', windowsHide: true },
          );
          t.check(built.status === 0, 'the window stand-in compiles', (built.stdout ?? '') + (built.stderr ?? ''));
          hideAndSeek('jr-win');
          fs.writeFileSync(
            t.at('jr-win-run.js'),
            'const cp = require("child_process");\n' +
              'cp.spawn(' +
              JSON.stringify(form) +
              ', [' +
              JSON.stringify(child) +
              '], { stdio: "ignore", detached: true }).unref();\n' +
              'cp.spawn(process.env.ComSpec, ["/c", ' +
              JSON.stringify(t.at('jr-win.cmd')) +
              '], { stdio: "ignore", windowsHide: true }).unref();\n' +
              'setTimeout(() => {}, 3000);\n',
          );
          if (built.status === 0) {
            let notice = '';
            const started = Date.now();
            const wrapper = spawn(jobrun, ['--session', '"' + process.execPath + '" "' + t.at('jr-win-run.js') + '"'], {
              env: sessionEnv('jr-3'),
              stdio: ['ignore', 'ignore', 'pipe'],
              windowsHide: true,
              windowsVerbatimArguments: true,
            });
            wrapper.stderr?.on('data', (d: Buffer) => (notice += d.toString()));
            const ping = await t.waitFor(() => pidsOf('jr-win.exe')[0] ?? null, WAIT.screen);
            const returned = await t.waitFor(() => wrapper.exitCode !== null, 30000);
            if (!notice.includes('has a window open')) {
              // No desktop to show a window on (a build machine): nothing is spared there.
              t.check(returned !== null, 'no visible window here (no desktop): the window spare is not exercised');
            } else {
              const window = pidsOf('window-probe.exe')[0];
              const kept = pidsOf('window-child.exe')[0];
              t.check(
                returned !== null && Date.now() - started < 20000,
                'the prompt comes back at once, whatever window is open (jobrun never waits for it)',
              );
              t.check(
                window !== undefined && kept !== undefined && alive(window) && alive(kept),
                'the window program and its child (its whole tree) keep running',
              );
              const ended = ping !== null ? await t.waitFor(() => !alive(ping), 15000) : null;
              t.check(ended !== null, 'the rest of the session (the hidden program) ended', 'pid ' + String(ping));
            }
            if (wrapper.exitCode === null) wrapper.kill();
            for (const name of ['window-probe.exe', 'window-child.exe', 'jr-win.exe'])
              for (const pid of pidsOf(name)) stop(pid);
          }
        }

        // Ctrl+C behind the agent's .cmd shim: the agent sees every press, and it exits once. cmd must not turn a press
        // into "Terminate batch job (Y/N)?" (a prompt that repeats while the key is held).
        const agentJs = t.at('ctrlc-agent.js');
        fs.writeFileSync(
          agentJs,
          'let n = 0;\nprocess.on("SIGINT", () => {\n  n++;\n  if (n >= 2) { console.log("AGENT-EXIT"); process.exit(0); }\n' +
            '  console.log("AGENT-HINT");\n});\nconsole.log("AGENT-READY");\nsetInterval(() => {}, 1000);\n',
        );
        const shim = {
          name: 'ctrlc',
          command: 'ctrlc',
          target: process.execPath,
          arguments: ['"' + agentJs + '"'],
          jobrun,
        };
        const shimFile = t.at('ctrlc.cmd');
        fs.writeFileSync(shimFile, shimText(shim, { node: process.execPath, script: t.at('unused.js') }));
        // What the boot writes beside the .cmd: a copy of jobrun named ctrlc.exe and its .shim file. Typed without an
        // extension, cmd takes the .exe before the .cmd, so no batch file is running while the agent is.
        fs.copyFileSync(jobrun, t.at('ctrlc.exe'));
        fs.writeFileSync(t.at('ctrlc.shim'), exeShimText(shim, { node: process.execPath, script: t.at('unused.js') }));
        // The runner may have been started with Ctrl+C ignored (children inherit that): a launcher turns it back
        // on, as it is in a real terminal, before it starts the shell.
        fs.writeFileSync(
          t.at('ctrlc-on.cs'),
          'using System;\nusing System.Diagnostics;\nusing System.Runtime.InteropServices;\nstatic class P {\n' +
            '  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);\n' +
            '  static int Main(string[] a) {\n    SetConsoleCtrlHandler(IntPtr.Zero, false);\n' +
            '    Console.CancelKeyPress += delegate(object s, ConsoleCancelEventArgs e) { e.Cancel = true; };\n' +
            '    Process p = Process.Start(new ProcessStartInfo(a[0]) { UseShellExecute = false });\n    p.WaitForExit();\n    return p.ExitCode;\n  }\n}\n',
        );
        const launcher = t.at('ctrlc-on.exe');
        const launcherErrors = compile(t.at('ctrlc-on.cs'), launcher);
        t.check(!launcherErrors, 'the Ctrl+C launcher compiles', launcherErrors);
        const ctrlPort = await freePort();
        const shell = spawn(
          ptyhost,
          [String(ctrlPort), 'tok', '100', '30', t.at('ctrlc-host.log'), '"' + launcher + '" "' + SYSTEM.cmd() + '"'],
          {
            env: sessionEnv('ctrlc'),
            stdio: 'ignore',
            windowsHide: true,
          },
        );
        let viewer: Viewer | null = null;
        try {
          viewer = await openViewer({ addresses: ['127.0.0.1'], port: ctrlPort, token: 'tok' });
          await t.waitFor(() => /[A-Za-z]>\s*$/.test(viewer!.output()), WAIT.screen);
          viewer.type('"' + t.at('ctrlc') + '"');
          const ready = await t.waitFor(() => viewer!.output().includes('AGENT-READY'), WAIT.screen);
          t.check(Boolean(ready), 'the agent behind the shim starts', tail(viewer.output()));
          if (ready) {
            // Held or spammed: five presses in a second.
            for (let i = 0; i < 5; i++) {
              viewer.socket.write(encodeFrame(FrameType.Input, Buffer.from('\x03')));
              await new Promise((r) => setTimeout(r, 200));
            }
            await t.waitFor(() => viewer!.output().includes('AGENT-EXIT'), WAIT.screen);
            await new Promise((r) => setTimeout(r, 1500));
            const screen = viewer.output();
            const exits = screen.split('AGENT-EXIT').length - 1;
            t.check(
              exits === 1 && !/Terminate batch job/i.test(screen),
              'Ctrl+C spammed behind the shim: the agent exits once and cmd asks no "Terminate batch job" question',
              tail(screen, 800),
            );
            // The same on the first-use install path: no batch file is on it (the .exe starts the installer itself), so
            // no question at all. The installer here even succeeds after the cancel: the agent still must not start.
            const installJs = t.at('ctrlu-install.js');
            const missing = t.at('ctrlu-not-installed.exe');
            fs.writeFileSync(
              installJs,
              'let n = 0;\nprocess.on("SIGINT", () => {\n  n++;\n  if (n >= 2) { require("fs").copyFileSync(process.execPath, ' +
                JSON.stringify(missing) +
                '); console.log("INSTALL-EXIT"); process.exit(0); }\n' +
                '  console.log("INSTALL-HINT");\n});\nconsole.log("INSTALL-READY");\nsetInterval(() => {}, 1000);\n',
            );
            const first = { ...shim, name: 'ctrlu', command: 'ctrlu', target: missing };
            const firstCmd = t.at('ctrlu.cmd');
            fs.writeFileSync(firstCmd, shimText(first, { node: process.execPath, script: installJs }));
            fs.copyFileSync(jobrun, t.at('ctrlu.exe'));
            fs.writeFileSync(t.at('ctrlu.shim'), exeShimText(first, { node: process.execPath, script: installJs }));
            const from = viewer.output().length;
            viewer.type('"' + t.at('ctrlu') + '"');
            const installing = await t.waitFor(() => viewer!.output().includes('INSTALL-READY'), WAIT.screen);
            t.check(Boolean(installing), 'the first-use install behind the shim starts', tail(viewer.output()));
            if (installing) {
              for (let i = 0; i < 5; i++) {
                viewer.socket.write(encodeFrame(FrameType.Input, Buffer.from('\x03')));
                await new Promise((r) => setTimeout(r, 200));
              }
              await t.waitFor(() => viewer!.output().includes('INSTALL-EXIT'), WAIT.screen);
              await new Promise((r) => setTimeout(r, 1500));
              const text = viewer.output().slice(from);
              const running = text.slice(text.indexOf('INSTALL-READY'), text.indexOf('INSTALL-EXIT'));
              t.check(
                text.split('INSTALL-EXIT').length - 1 === 1 &&
                  !/[A-Za-z]>\s*\r?\n/.test(running) &&
                  !/Terminate batch job/i.test(text) &&
                  !text.includes('AGENT-READY'),
                'Ctrl+C on the first-use install path: the prompt waits for the installer, no question, no agent after it',
                tail(text, 800),
              );
            }
          }
        } finally {
          viewer?.close();
          if (shell.exitCode === null) shell.kill();
        }
      }
    }

    t.section("the agents' job: a last-resort backstop, set once");
    {
      // A job of the test's own (PTYHOST_JOB_NAME), never the agents' real one.
      const jobName = 'Local\\AgentSandboxAgentsJobTest' + process.pid + '-' + Date.now();
      const ping = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'PING.EXE');
      const holder = '"' + SYSTEM.cmd() + '" /c "' + ping + '" -n 6 127.0.0.1 >nul';
      const startHost = async (backstop: string, log: string): Promise<ChildProcess> =>
        spawn(ptyhost, [String(await freePort()), 'tok', '80', '24', t.at(log), holder], {
          env: { ...process.env, PTYHOST_BIND: 'loopback', PTYHOST_BACKSTOP_MB: backstop, PTYHOST_JOB_NAME: jobName },
          stdio: 'ignore',
          windowsHide: true,
        });
      const read = (log: string): string => (fs.existsSync(t.at(log)) ? fs.readFileSync(t.at(log), 'utf8') : '');
      const first = await startHost('auto', 'job-first.log');
      await t.waitFor(() => read('job-first.log').includes('agent job:'), WAIT.screen);
      const second = await startHost('500000', 'job-second.log');
      await t.waitFor(() => read('job-second.log').includes('agent job:'), WAIT.screen);

      // The governor's hands on the same test job (MEMGOV_JOB_NAME): it sees the job's processes, and the dial's
      // commands (memory priority, the throttle job and its CPU cap, trimming) leave them running.
      const memgovExe = t.at('memgov.exe');
      const memgovErrors = compile(path.join(t.packageRoot, 'sandbox', 'csharp', 'MemGov.cs'), memgovExe);
      t.check(!memgovErrors, 'memgov compiles', memgovErrors);
      if (!memgovErrors) {
        const memgov = spawn(memgovExe, ['serve', '--interval', '1'], {
          env: { ...process.env, MEMGOV_JOB_NAME: jobName },
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsHide: true,
        });
        let lines = '';
        memgov.stdout.on('data', (chunk: Buffer) => (lines += chunk.toString('utf8')));
        const procsSeen = (): { pid: number; name: string }[] => {
          const last = lines.trim().split(/\r?\n/).pop() ?? '';
          try {
            return (JSON.parse(last) as { procs: { pid: number; name: string }[] }).procs;
          } catch {
            return [];
          }
        };
        await t.waitFor(() => procsSeen().length > 0, WAIT.screen);
        const target = procsSeen().find((p) => /ping|cmd/i.test(p.name));
        t.check(target !== undefined, "memgov sees the processes in the agents' job", lines.slice(-300));
        if (target) {
          for (const command of [
            'memprio ' + target.pid + ' low',
            'iopriority ' + target.pid + ' verylow',
            'iopriority ' + target.pid + ' low',
            'iopriority ' + target.pid + ' normal',
            'iopriority ' + target.pid + ' bogus',
            'throttle ' + target.pid,
            'cpurate 20',
            'trim ' + target.pid,
          ])
            memgov.stdin.write(command + '\n');
          await new Promise((r) => setTimeout(r, 1500));
          memgov.stdin.write('cpurate 100\n');
          await new Promise((r) => setTimeout(r, 1200));
          t.check(
            memgov.exitCode === null && procsSeen().some((p) => p.pid === target.pid),
            'memory priority, the throttle job, a CPU cap and trimming leave the process running (and memgov too)',
          );
        }
        memgov.stdin.end();
        await t.waitFor(() => memgov.exitCode !== null, 5000);
        t.check(memgov.exitCode === 0, 'memgov ends cleanly when the daemon goes away (and lifts the cap)');
      }

      for (const c of [first, second]) {
        try {
          if (c.exitCode === null) c.kill();
        } catch {
          /* it ended between the check and the kill: nothing left to stop */
        }
      }
      const set = /backstop at (\d+) MB committed \(the sandbox's commit limit is (\d+) MB\)/.exec(
        read('job-first.log'),
      );
      const commit = Number(set?.[2] ?? 0);
      t.check(
        set !== null &&
          Number(set[1]) === Math.max(Math.floor(commit / 2), commit - Math.max(1536, Math.floor((commit * 3) / 100))),
        'the ptyhost that creates the job sets the backstop just below the commit limit (auto: 3 %, at least 1.5 GB)',
        read('job-first.log'),
      );
      t.check(
        read('job-second.log').includes('joined the existing one'),
        'a ptyhost that joins the job never changes its backstop',
        read('job-second.log'),
      );
    }
    t.section('a viewer that stops reading never delays the others');
    {
      // The program prints a lot after a short pause; one viewer connects and never reads. Output to the second,
      // reading viewer must not wait for it (what the stuck one's buffers absorb is not asserted: it is dropped only
      // once its 4096-frame outbox overflows, which this much output may not reach). The end marker is printed once,
      // after the loop, and spelled with a caret so that it never shows in the command line itself.
      const jobName = 'Local\\AgentSandboxAgentsJobTest' + process.pid + '-stuck-' + Date.now();
      const command =
        '"' +
        SYSTEM.cmd() +
        '" /c "ping -n 3 127.0.0.1 >nul & (for /l %i in (1,1,20000) do @echo %i ' +
        '='.repeat(80) +
        ') & echo STUCK-TEST-^END"';
      const port = await freePort();
      const host = spawn(ptyhost, [String(port), 'tok', '100', '30', t.at('stuck.log'), command], {
        env: { ...process.env, PTYHOST_BIND: 'loopback', PTYHOST_BACKSTOP_MB: 'none', PTYHOST_JOB_NAME: jobName },
        stdio: 'ignore',
        windowsHide: true,
      });
      const viewers: Viewer[] = [];
      try {
        const attach = { addresses: ['127.0.0.1'], port, token: 'tok' };
        const stuck = await openViewer(attach);
        viewers.push(stuck);
        stuck.socket.pause();
        const reader = await openViewer(attach);
        viewers.push(reader);
        const finished = await t.waitFor(() => reader.output().includes('STUCK-TEST-END'), 60000);
        t.check(
          Boolean(finished),
          'a second viewer sees the output to its end (20,000 lines) while another viewer never reads',
          'screen: ' + tail(reader.output()),
        );
      } finally {
        // Ended with CLOSE, not killed: a ptyhost killed while output still flows leaves Windows' pseudo console host
        // (conhost.exe --headless) running until the sandbox closes.
        viewers.at(-1)?.socket.write(encodeFrame(FrameType.Close, Buffer.alloc(0)));
        await t.waitFor(() => host.exitCode !== null, WAIT.exit);
        for (const v of viewers) v.close();
        try {
          if (host.exitCode === null) host.kill();
        } catch {
          /* it ended between the check and the kill: nothing left to stop */
        }
      }
    }
    t.section('the edge rule: a memory burst is not held (builds run at full speed)');
    {
      // A job of the test's own (never the agents' real one) for both ptyhosts and memgov.
      const jobName = 'Local\\AgentSandboxAgentsJobTest' + process.pid + '-gate-' + Date.now();
      const memgovExe = t.at('memgov-gate.exe');
      const burstExe = t.at('MemoryBurst.exe');
      const gateErrors =
        compile(path.join(t.packageRoot, 'sandbox', 'csharp', 'MemGov.cs'), memgovExe) ||
        compile(path.join(t.packageRoot, 'src', 'selftest', 'fixtures', 'memory-burst', 'MemoryBurst.cs'), burstExe);
      t.check(!gateErrors, 'memgov and the memory burst program compile', gateErrors);
      if (!gateErrors) {
        const ping = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'PING.EXE');
        const holder = '"' + SYSTEM.cmd() + '" /c "' + ping + '" -n 60 127.0.0.1 >nul';
        const progress = t.at('burst-progress.txt');
        const startHost = async (command: string, log: string): Promise<ChildProcess> =>
          spawn(ptyhost, [String(await freePort()), 'tok', '80', '24', t.at(log), command], {
            env: { ...process.env, PTYHOST_BIND: 'loopback', PTYHOST_BACKSTOP_MB: 'none', PTYHOST_JOB_NAME: jobName },
            stdio: 'ignore',
            windowsHide: true,
          });
        const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
        const hosts: ChildProcess[] = [];
        let memgov: ChildProcess | null = null;
        try {
          hosts.push(await startHost(holder, 'gate-a.log'));
          await t.waitFor(() => read(t.at('gate-a.log')).includes('agent job:'), WAIT.screen);

          memgov = spawn(memgovExe, ['serve', '--interval', '1', '--gate-names', 'memoryburst'], {
            env: { ...process.env, MEMGOV_JOB_NAME: jobName },
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
          });
          let text = '';
          memgov.stdout!.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
          const events = (): GateEvent[] =>
            text
              .split(/\r?\n/)
              .filter((l) => l.includes('"event":"gate"'))
              .flatMap((l) => {
                try {
                  const parsed = GateEventSchema.safeParse(JSON.parse(l));
                  return parsed.success ? [parsed.data] : [];
                } catch {
                  return [];
                }
              });
          const ready = await t.waitFor(() => events().some((e) => e.kind === 'ready'), WAIT.screen);
          const readyEvent = events().find((e) => e.kind === 'ready');
          t.check(
            Boolean(ready) && readyEvent?.kind === 'ready' && readyEvent.mode === 'edge',
            'memgov starts the edge rule on the job',
            text.slice(-400),
          );

          hosts.push(await startHost('"' + burstExe + '" 1536 "' + progress + '"', 'gate-b.log'));
          const finished = await t.waitFor(() => read(progress).includes('done'), 15000);
          const marks = read(progress)
            .split(/\r?\n/)
            .flatMap((l) => {
              const m = /^(\d+) \d+$/.exec(l.trim());
              return m ? [Number(m[1])] : [];
            });
          const all = events();
          const evidence = text.slice(-1200) + '\nprogress: ' + marks.length + ' lines';
          t.check(
            Boolean(finished) && marks.length > 0,
            'a 1.5 GB burst of memory runs to its end: nothing holds it back',
            evidence,
          );
          t.check(
            !all.some((e) => e.kind === 'release' || (e.kind === 'level' && e.level === 'hold')),
            'with memory to spare the edge rule holds nothing',
            evidence,
          );
        } finally {
          if (memgov) {
            memgov.stdin!.end();
            const ended = memgov;
            await t.waitFor(() => ended.exitCode !== null, 5000);
            t.check(ended.exitCode === 0, 'memgov with the edge rule ends cleanly when its input closes');
            try {
              if (ended.exitCode === null) ended.kill();
            } catch {
              /* it ended between the check and the kill: nothing left to stop */
            }
          }
          for (const c of hosts) {
            try {
              if (c.exitCode === null) c.kill();
            } catch {
              /* it ended between the check and the kill: nothing left to stop */
            }
          }
        }
      }
    }

    const client = t.at('client.mjs');
    fs.writeFileSync(
      client,
      [
        'import { connect, runTerminalClient } from ' +
          JSON.stringify(pathToFileURL(path.join(t.packageRoot, 'dist', 'shared', 'pty', 'index.js')).href) +
          ';',
        'const socket = await connect({ addresses: ["127.0.0.1"], port: Number(process.argv[2]), token: "tok" });',
        'const result = await runTerminalClient(socket, "tok");',
        'console.log("CLIENT-DONE " + result.reason);',
      ].join('\n'),
    );

    const dll = conptyDll();
    const kinds: (string | null)[] = dll ? [dll, null] : [null];
    if (!dll) t.skip("conpty.dll not found on this machine: only Windows' own pseudo console is tested");
    for (const kind of kinds) {
      const label = kind ? 'conpty.dll' : "Windows' pseudo console";
      t.section('live terminal (' + label + ')');
      const children: ChildProcess[] = [];
      const viewers: Viewer[] = [];
      const start = (port: number, command: string, log: string): void => {
        const env: NodeJS.ProcessEnv = { ...process.env, PTYHOST_BIND: 'loopback' };
        delete env.PTYHOST_CONPTY;
        if (kind) env.PTYHOST_CONPTY = kind;
        children.push(
          spawn(ptyhost, [String(port), 'tok', '100', '30', t.at(log), command], {
            env,
            stdio: 'ignore',
            windowsHide: true,
          }),
        );
      };
      try {
        const innerPort = await freePort();
        start(innerPort, '"' + agent + '"', 'inner-' + kinds.indexOf(kind) + '.log');
        const outerPort = await freePort();
        start(
          outerPort,
          '"' + process.execPath + '" "' + client + '" ' + innerPort,
          'outer-' + kinds.indexOf(kind) + '.log',
        );
        // The terminal: what it shows is what the client wrote; what it types goes to the client's console.
        const terminal = await openViewer({ addresses: ['127.0.0.1'], port: outerPort, token: 'tok' });
        viewers.push(terminal);
        const screen = (): string => terminal.output();
        const send = (text: string): void => {
          terminal.socket.write(encodeFrame(FrameType.Input, Buffer.from(text, 'latin1')));
        };
        const ready = await t.waitFor(() => screen().includes('AGENT-READY'), WAIT.screen);
        t.check(Boolean(ready), 'the client shows the agent', 'screen: ' + tail(screen()));
        if (!ready) continue;

        // The client switches its console to pass the terminal's input through as it is; until then clicks are lost.
        const click = '\x1b[<0;10;5M\x1b[<0;10;5m';
        const clicked = await t.waitFor(
          () => {
            if (!screen().includes('got <1b>[<0;10;5M')) send(click);
            return screen().includes('got <1b>[<0;10;5M');
          },
          WAIT.screen,
          1000,
        );
        t.check(
          Boolean(clicked),
          'a mouse click in the terminal reaches the agent (SGR mouse report)',
          'screen: ' + tail(screen(), 800),
        );
        const mark = screen().length;
        const after = (): string => screen().slice(mark);
        const lost: string[] = [];
        const expectKey = async (what: string, expected: string): Promise<void> => {
          if (!(await t.waitFor(() => after().includes(expected), WAIT.screen))) lost.push(what);
        };
        send('\x1b[<64;10;5M');
        await expectKey('mouse wheel', 'got <1b>[<64;10;5M');
        send('\x7f');
        await expectKey('Backspace as DEL', 'got <7f>');
        send('\x08');
        await expectKey('Ctrl+Backspace as ^H', 'got <08>');
        send('\x1b[');
        await new Promise((r) => setTimeout(r, 5));
        send('C');
        await expectKey('Right arrow sent in two pieces', 'got <1b>[C');
        t.check(
          lost.length === 0,
          'the mouse wheel, Backspace (DEL), Ctrl+Backspace (^H) and a Right arrow split in two pieces (no stray "C") reach the agent',
          'lost: ' + lost.join(', ') + '\nscreen: ' + tail(after(), 800),
        );

        const before = screen().length;
        send('L');
        const done = await t.waitFor(() => screen().includes('LINES-DONE'), WAIT.screen);
        const printed = screen().slice(before);
        const seen = new Set([...printed.matchAll(/line (\d+)\b/g)].map((m) => Number(m[1])));
        const missing = Array.from({ length: 500 }, (_, i) => i + 1)
          .filter((n) => !seen.has(n))
          .map((n) => 'line ' + n);
        t.check(
          Boolean(done) && missing.length === 0,
          'all 500 printed lines reach the terminal as lines',
          'missing: ' + missing.slice(0, 10).join(', ') + '\n' + tail(printed),
        );
        // (The client clears the tab once when it starts; from then on nothing may take the scrollback away.)
        const session = screen().slice(screen().indexOf('AGENT-READY'));
        const sent = ['\x1b[?1049h', '\x1b[?47h', '\x1b[?1047h', '\x1b[3J'].filter((s) => session.includes(s));
        t.check(
          sent.length === 0,
          'the terminal is never sent an alternate screen (1049, 47, 1047) or a clear of its scrollback',
          'sent: ' + JSON.stringify(sent),
        );

        {
          // A viewer that only watches (HELLO flag Watch, the web UI's view-only devices) never changes the size.
          const sizeNow = async (): Promise<string> => {
            const from = screen().length;
            send('S');
            await t.waitFor(() => /SIZE=\d+x\d+/.test(screen().slice(from)), WAIT.screen);
            return /SIZE=(\d+x\d+)/.exec(screen().slice(from))?.[1] ?? 'unknown';
          };
          const sizeBefore = await sizeNow();
          const watcher = await openViewer(
            { addresses: ['127.0.0.1'], port: innerPort, token: 'tok' },
            { cols: 40, rows: 10, flags: HelloFlag.Watch },
          );
          viewers.push(watcher);
          watcher.socket.write(resizeFrame(33, 7));
          watcher.socket.write(encodeFrame(FrameType.Input, Buffer.from('zz')));
          await new Promise((r) => setTimeout(r, 700));
          const sizeAfter = await sizeNow();
          t.check(
            sizeBefore !== 'unknown' && sizeAfter === sizeBefore && !screen().includes('got zz'),
            'a watching viewer sets no size (hello or resize) and its input is ignored',
            'before ' + sizeBefore + ', after ' + sizeAfter,
          );
          watcher.close();
        }

        if (kind) {
          // A viewer that joins after the agent cleared its screen: the replay starts at the clear, the modes come
          // first.
          send('K');
          await t.waitFor(() => screen().includes('CLEARED'), WAIT.screen);
          const late = await openViewer({ addresses: ['127.0.0.1'], port: innerPort, token: 'tok' });
          viewers.push(late);
          await t.waitFor(() => late.output().includes('CLEARED'), WAIT.screen);
          const head = late.output().slice(0, late.output().indexOf('CLEARED'));
          t.check(
            head.includes('\x1b[?1000h') && head.includes('\x1b[?1006h'),
            "a viewer joining after a screen clear gets the agent's mouse tracking before the replay",
            'late viewer: ' + JSON.stringify(late.output().slice(0, 300)),
          );
          late.close();
          // The raw frames: CONSOLE, the modes and the replay, then REPLAYED, then live output.
          const raw = net.connect(innerPort, '127.0.0.1');
          const reader = new FrameReader();
          const seen: { type: number; text: string }[] = [];
          raw.on('error', () => undefined);
          raw.on('data', (chunk: Buffer) => {
            for (const f of reader.push(chunk)) seen.push({ type: f.type, text: f.payload.toString('latin1') });
          });
          raw.write(helloFrame('tok', 80, 24, HelloFlag.Watch));
          await t.waitFor(() => seen.some((f) => f.type === FrameType.Replayed), WAIT.screen);
          send('S');
          await t.waitFor(() => seen.some((f) => f.type === FrameType.Output && f.text.includes('SIZE=')), WAIT.screen);
          const at = (pick: (f: { type: number; text: string }) => boolean): number => seen.findIndex(pick);
          const consoleAt = at((f) => f.type === FrameType.Console);
          const replayedAt = at((f) => f.type === FrameType.Replayed);
          const replayAt = at((f) => f.type === FrameType.Output && f.text.includes('CLEARED'));
          const liveAt = at((f) => f.type === FrameType.Output && f.text.includes('SIZE='));
          t.check(
            consoleAt === 0 && replayAt > consoleAt && replayedAt > replayAt && liveAt > replayedAt,
            'a late viewer gets CONSOLE, the replay, then REPLAYED, then live output',
            JSON.stringify(seen.map((f) => f.type)),
          );
          raw.destroy();

          // A real resize leaves a size mark: a viewer joining later gets the replay cut there, each part after a SIZE
          // frame (the sizes it was written at), the parts concatenating to the replay.
          const sizer = await openViewer(
            { addresses: ['127.0.0.1'], port: innerPort, token: 'tok' },
            { cols: 71, rows: 19 },
          );
          viewers.push(sizer);
          sizer.socket.write(resizeFrame(71, 19));
          const probe = (): void => {
            sizer.socket.write(encodeFrame(FrameType.Input, Buffer.from('S')));
          };
          await t.waitFor(() => /SIZE=71x19/.test(screen()) || (probe(), false), WAIT.screen);
          const cut: { type: number; payload: Buffer }[] = [];
          const raw2 = net.connect(innerPort, '127.0.0.1');
          const reader2 = new FrameReader();
          raw2.on('error', () => undefined);
          raw2.on('data', (chunk: Buffer) => {
            for (const f of reader2.push(chunk)) cut.push({ type: f.type, payload: f.payload });
          });
          raw2.write(helloFrame('tok', 80, 24, HelloFlag.Watch));
          await t.waitFor(() => cut.some((f) => f.type === FrameType.Replayed), WAIT.screen);
          const sizes = cut
            .filter((f) => f.type === FrameType.Size)
            .map((f) => f.payload.readInt16LE(0) + 'x' + f.payload.readInt16LE(2));
          const firstOutput = cut.findIndex((f) => f.type === FrameType.Output && f.payload.includes('CLEARED'));
          const firstSize = cut.findIndex((f) => f.type === FrameType.Size);
          t.check(
            sizes.length >= 2 && sizes[sizes.length - 1] === '71x19' && firstSize >= 0 && firstSize < firstOutput,
            'a late viewer gets the replay cut at each resize, SIZE before every part',
            JSON.stringify(sizes),
          );
          raw2.destroy();
          sizer.close();
        }

        if (kind) {
          // Raw mouse input (passed through, the client sees the agent's modes): a drag and a move are dropped while
          // the agent tracks clicks only (1000), the drag passes with 1002, every move with 1003.
          const drag = '\x1b[<32;11;5M';
          const move = '\x1b[<35;12;6M';
          const round = async (setup: string, ready: string, marker: string): Promise<string> => {
            if (setup) {
              send(setup);
              await t.waitFor(() => screen().includes(ready), WAIT.screen);
            }
            const from = screen().length;
            send(drag);
            await new Promise((r) => setTimeout(r, 50));
            send(move);
            await new Promise((r) => setTimeout(r, 50));
            send(marker);
            await t.waitFor(
              () =>
                screen()
                  .slice(from)
                  .includes('got ' + marker),
              WAIT.screen,
            );
            return screen().slice(from);
          };
          const clicksOnly = await round('', '', 'y');
          const drags = await round('D', 'DRAG-ON', 'z');
          const moves = await round('A', 'MOVE-ON', 'w');
          // (Two reports read at once are echoed on one line.)
          const has = (text: string, report: string): boolean => text.includes('<1b>' + report.slice(1));
          t.check(
            clicksOnly.includes('got y') &&
              !has(clicksOnly, drag) &&
              !has(clicksOnly, move) &&
              drags.includes('got z') &&
              has(drags, drag) &&
              !has(drags, move) &&
              has(moves, drag) &&
              has(moves, move),
            'drag and motion reports reach the agent only once it asked for them (1002 drags, 1003 every move)',
            JSON.stringify({ clicksOnly: tail(clicksOnly, 200), drags: tail(drags, 200), moves: tail(moves, 200) }),
          );
        }

        send('q');
        const ended = await t.waitFor(() => screen().includes('CLIENT-DONE'), WAIT.exit);
        const last = screen().slice(screen().lastIndexOf('got q'));
        t.check(
          Boolean(ended) && (!kind || (last.includes('\x1b[?1000l') && last.includes('\x1b[?1003l'))),
          'the client ends with the agent' +
            (kind ? ' and turns mouse tracking (clicks, drags, motion) off in the terminal again' : ''),
          'screen: ' + tail(screen()),
        );
      } finally {
        for (const v of viewers) v.close();
        for (const c of children) {
          try {
            if (c.exitCode === null) c.kill();
          } catch {
            /* it exited between the check and the kill (Windows says EPERM): nothing left to stop */
          }
        }
      }
    }
    if (savedJobsDir === undefined) delete process.env.PTYHOST_JOBS_DIR;
    else process.env.PTYHOST_JOBS_DIR = savedJobsDir;
  },
};
