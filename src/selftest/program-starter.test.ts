// The daemon's program starter (shared/download/program*.ts): a start that is slow holds up neither the asker's timers
// nor its files, and without a worker the programs still run.
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { ProgramStarter } from '../shared/download/program-starter.js';
import type { Suite } from './support/suite.js';

/** A starter thread whose start of "slow" stays in the call, as CreateProcess does, until it is let go. */
const SLOW = `
import { parentPort, workerData } from 'node:worker_threads';
const { servePrograms, runProgram } = await import(workerData.module);
const gate = new Int32Array(workerData.gate);
servePrograms(parentPort, (r) => {
  if (r.args.includes('slow')) {
    Atomics.store(gate, 1, 1);
    Atomics.wait(gate, 0, 0, 20000);
  }
  return runProgram(r);
});
`;

export const programStarterSuite: Suite = {
  name: 'program-starter',
  title: 'the daemon starts programs without holding its loop',
  async run(t) {
    const script = path.join(t.dir('program-starter'), 'slow.mjs');
    t.write(script, SLOW);
    const here = path.dirname(fileURLToPath(import.meta.url));
    const module = pathToFileURL(path.join(here, '..', 'shared', 'download', 'program.js')).href;
    const gate = new Int32Array(new SharedArrayBuffer(8));
    const warned: string[] = [];
    const starter = new ProgramStarter(
      () => new Worker(script, { workerData: { module, gate: gate.buffer } }),
      (line) => warned.push(line),
    );
    const echo = 'process.stdin.pipe(process.stdout)';
    let ended = false;
    const slow = starter
      .run({ file: process.execPath, args: ['-e', echo, 'slow'], input: 'through', maxBytes: 1024 })
      .then((r) => {
        ended = true;
        return r;
      });
    await t.waitFor(() => Atomics.load(gate, 1) === 1, 15000);
    let ticks = 0;
    const beat = setInterval(() => ticks++, 10);
    await t.waitFor(() => ticks >= 5, 5000);
    clearInterval(beat);
    t.check(!ended, 'while a start is held, the asker goes on with its timers');
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const result = await slow;
    t.check(result.status === 0 && result.stdout === 'through', 'then the program runs, with its input and output');

    const without = new ProgramStarter(
      () => {
        throw new Error('no worker');
      },
      (line) => warned.push(line),
    );
    const direct = await without.run({ file: process.execPath, args: ['-e', 'process.exit(3)'] });
    t.check(direct.status === 3 && warned.length === 1, 'without a worker it runs all the same, and says so once');
    const missing = await starter.run({ file: path.join(here, 'no-such.exe'), args: [] });
    t.check(missing.failed !== undefined, 'a program that cannot start is an answer, not an end of the starter');
  },
};
