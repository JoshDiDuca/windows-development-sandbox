// Live: LaneJob.exe (scripts/LaneJob.cs), the job object each test lane runs in. It must end everything a lane started
// and nothing else: a process started outside it survives. Every process here is ended by its own pid.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { SYSTEM } from '../shared/system.js';
import { CSC, WAIT } from './support/live.js';
import { runProcess } from './support/spawn.js';
import type { Suite } from './support/suite.js';

/**
 * The stand-in lane: `exit <code>`, `args <out> ...` (writes what it was given), or `tree <pid file> <leave|stay>`,
 * which starts a detached process (so nothing but a job ties it to the lane) and records both pids.
 */
const LANE_JS = `
const fs = require('fs');
const cp = require('child_process');
const [mode, ...rest] = process.argv.slice(2);
if (mode === 'exit') process.exit(Number(rest[0]));
if (mode === 'args') fs.writeFileSync(rest[0], JSON.stringify(rest.slice(1)));
if (mode === 'tree') {
  const sleeper = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { detached: true, stdio: 'ignore' });
  sleeper.unref();
  fs.writeFileSync(rest[0] + '.tmp', JSON.stringify({ lane: process.pid, detached: sleeper.pid }));
  fs.renameSync(rest[0] + '.tmp', rest[0]);
  if (rest[1] === 'stay') setTimeout(() => {}, 120000);
}
`;

interface Tree {
  lane: number;
  detached: number;
}

interface Run {
  readonly child: ChildProcess;
  readonly err: () => string;
  /** The exit code once the process ended and its output is read; null until then. */
  readonly ended: () => { code: number | null } | null;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const laneJobSuite: Suite = {
  name: 'lane-job',
  covers: ['scripts/LaneJob.cs'],
  title: 'live: LaneJob.exe ends what a test lane started, and nothing else',
  live: true,
  timeoutMs: 300000,
  run: async (t) => {
    const exe = t.at('LaneJob.exe');
    const build = await runProcess(CSC, [
      '/nologo',
      '/warnaserror',
      '/optimize',
      '/target:exe',
      '/out:' + exe,
      path.join(t.packageRoot, 'scripts', 'LaneJob.cs'),
    ]);
    t.check(build.status === 0, 'LaneJob.cs compiles (C# 5)', build.out + build.err);
    if (build.status !== 0) return;

    // A folder with a space: the program's path and arguments need their quoting.
    const script = t.write(t.at('lane folder', 'lane.js'), LANE_JS);
    const children: ChildProcess[] = [];
    // Pids of processes these tests did not spawn themselves; dropped once seen gone (the id may then be another's).
    const grandchildren = new Set<number>();

    const start = (file: string, args: readonly string[]): Run => {
      const child = spawn(file, [...args], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      children.push(child);
      let err = '';
      let ended: { code: number | null } | null = null;
      child.stderr?.setEncoding('utf8').on('data', (d: string) => (err += d));
      child.on('error', (e) => (err += e.message));
      child.on('close', (code) => (ended = { code }));
      return { child, err: () => err, ended: () => ended };
    };
    const lane = (args: readonly string[], parent = process.pid): Run =>
      start(exe, ['--parent', String(parent), '--', process.execPath, script, ...args]);
    const sleeper = (): Run => start(process.execPath, ['-e', 'setTimeout(() => {}, 120000)']);
    const exited = (run: Run): Promise<{ code: number | null } | null> => t.waitFor(run.ended, WAIT.exit);
    const gone = async (pid: number): Promise<boolean> => {
      const dead = (await t.waitFor(() => !alive(pid), WAIT.exit)) === true;
      if (dead) grandchildren.delete(pid);
      return dead;
    };
    const readTree = async (file: string): Promise<Tree | null> => {
      const tree = await t.waitFor(
        () => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Tree) : null),
        WAIT.screen,
      );
      if (tree) {
        grandchildren.add(tree.lane);
        grandchildren.add(tree.detached);
      }
      return tree;
    };

    try {
      // Started by the test, outside every lane: it must outlive all of them.
      const bystander = sleeper();
      const bystanderAlive = (): boolean => bystander.ended() === null && alive(bystander.child.pid ?? 0);

      t.section('the program runs as it would by itself');
      const code = lane(['exit', '7']);
      const codeEnd = await exited(code);
      t.check(codeEnd?.code === 7 && code.err() === '', 'its exit code passes through, silently', code.err());

      const out = t.at('args.json');
      const given = ['a b', 'say "hi"', 'ends with \\', '', '& | > %PATH% ^', '--', '--parent'];
      const quoting = lane(['args', out, ...given]);
      await exited(quoting);
      t.equal(fs.existsSync(out) ? t.readJson<string[]>(out) : null, given, 'quoted arguments and spaces survive');

      const missing = start(exe, ['--parent', String(process.pid), '--', t.at('no such program.exe')]);
      const missingEnd = await exited(missing);
      t.check(
        missingEnd?.code === 125 && /^@@lane-job failed .+\r?\n$/.test(missing.err()),
        'a program that cannot start: exit code 125 and one `failed` line',
        JSON.stringify({ missingEnd, err: missing.err() }),
      );

      t.section('what the program leaves running ends with it');
      {
        const file = t.at('leave.json');
        const run = lane(['tree', file, 'leave']);
        const tree = await readTree(file);
        const end = await exited(run);
        t.check(tree !== null && end?.code === 0, 'the program left a detached process and exited', run.err());
        if (tree) {
          t.check(await gone(tree.detached), 'the detached process is ended', run.err());
          t.check(
            run.err().includes('@@lane-job left ' + tree.detached + ' ' + path.basename(process.execPath)),
            'and reported on a `left` line',
            run.err(),
          );
        }
        t.check(bystanderAlive(), 'a process started outside LaneJob (same program) survives');
      }

      t.section('LaneJob ended from outside, or its parent gone: the lane ends');
      {
        const file = t.at('killed.json');
        const run = lane(['tree', file, 'stay']);
        const tree = await readTree(file);
        t.check(tree !== null, 'the lane runs', run.err());
        if (tree) {
          run.child.kill();
          const both = (await gone(tree.lane)) && (await gone(tree.detached));
          t.check(both, 'killing LaneJob ends the program and what it detached', run.err());
        }
        t.check(bystanderAlive(), 'the outside process survives that');
      }
      {
        const parent = sleeper();
        const file = t.at('orphaned.json');
        const run = lane(['tree', file, 'stay'], parent.child.pid);
        const tree = await readTree(file);
        t.check(tree !== null, 'the lane runs for a parent of its own', run.err());
        if (tree) {
          parent.child.kill();
          const end = await exited(run);
          const both = (await gone(tree.lane)) && (await gone(tree.detached));
          t.check(end !== null && both, 'when the parent goes away LaneJob exits and the lane ends', run.err());
        }
        t.check(bystanderAlive(), 'and the outside process survives that too');
      }

      // A parent that already ended: its id is free, or another process's by now.
      const stale = start(SYSTEM.cmd(), ['/d', '/c', 'exit']);
      await exited(stale);
      const refused = lane(['exit', '0'], stale.child.pid);
      const refusedEnd = await exited(refused);
      t.check(
        refusedEnd?.code === 125 && refused.err().startsWith('@@lane-job failed '),
        'a parent that is not running: the program never starts',
        refused.err(),
      );
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
      for (const pid of grandchildren) if (alive(pid)) process.kill(pid);
    }
  },
};
