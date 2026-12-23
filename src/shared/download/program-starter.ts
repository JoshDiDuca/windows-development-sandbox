// The asking side: programs are started on one worker thread, so a slow start holds up only the program starts behind
// it, never the asker's own timers and requests. Without a worker they are started here, as before.
import type { Worker } from 'node:worker_threads';
import { runProgram, type ProgramRequest, type ProgramResult, type StarterMessage } from './program.js';

interface Waiting {
  readonly request: ProgramRequest;
  readonly done: (result: ProgramResult) => void;
}

export class ProgramStarter {
  private worker: Worker | null = null;
  private ready = false;
  /** A worker that never came up is not tried again. */
  private broken = false;
  private readonly waiting = new Map<number, Waiting>();
  private next = 0;

  constructor(
    private readonly create: () => Worker,
    private readonly warn: (line: string) => void,
  ) {}

  run(request: ProgramRequest): Promise<ProgramResult> {
    const worker = this.broken ? null : (this.worker ?? this.open());
    if (!worker) return runProgram(request);
    return new Promise((done) => {
      const id = ++this.next;
      this.waiting.set(id, { request, done });
      worker.ref();
      worker.postMessage({ id, request });
    });
  }

  private open(): Worker | null {
    let worker: Worker;
    try {
      worker = this.create();
    } catch (e) {
      this.giveUp(e instanceof Error ? e.message : String(e));
      return null;
    }
    let why = '';
    this.ready = false;
    worker.on('message', (m: StarterMessage) => {
      if ('ready' in m) {
        this.ready = true;
        return;
      }
      const asked = this.waiting.get(m.id);
      this.waiting.delete(m.id);
      if (!this.waiting.size) worker.unref();
      asked?.done(m.result);
    });
    worker.on('error', (e) => (why = e.message));
    worker.on('exit', (code) => this.ended(why || 'exit code ' + code));
    this.worker = worker;
    return worker;
  }

  private ended(why: string): void {
    this.worker = null;
    const left = [...this.waiting.values()];
    this.waiting.clear();
    if (!this.ready) {
      // It never ran anything, so what was asked is run here.
      this.giveUp(why);
      for (const asked of left) void runProgram(asked.request).then(asked.done);
      return;
    }
    // Programs may have started: they are not started twice.
    this.warn('program starter ended (' + why + '); the next program starts a new one');
    const failed = 'the program starter ended';
    for (const asked of left) asked.done({ status: -1, stdout: '', stderr: failed, failed });
  }

  private giveUp(why: string): void {
    this.broken = true;
    this.warn('program starter not running, programs are started by the daemon itself: ' + why);
  }
}

let starter: ProgramStarter | null = null;

/** The daemon sets it; every other process starts its programs itself. */
export function useProgramStarter(next: ProgramStarter | null): void {
  starter = next;
}

export function programStarter(): ProgramStarter | null {
  return starter;
}
