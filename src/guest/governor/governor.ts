// The memory governor: samples the sandbox's memory every 2 seconds (memgov.exe, sandbox/csharp/MemGov.cs) and turns
// a dial as it fills: the build programs the agents started get lower priority, lower memory priority, less CPU, and
// take turns (decide.ts). A memory gate in memgov also holds new compilers when memory grows faster than a few GB in
// seconds. Builds slow down; nothing fails. What it does goes to the memory log and run\pressure.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { CoalescingWriter } from '../../shared/io/coalescing-writer.js';
import { BURST_GATE, DIAL_STEPS, maxCompilers, type LoadProfile } from '../../shared/memory/index.js';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { dataDir } from '../runtime/paths.js';
import { warn } from '../runtime/log.js';
import { run } from '../runtime/paths.js';
import { session } from '../runtime/session.js';
import { errMsg } from '../../core/util/errors.js';
import {
  GateEventSchema,
  GovernorCore,
  memgovArgs,
  type GateEvent,
  type GovernorPort,
  type GovernorSnapshot,
} from './core.js';
import type { MemSample } from './decide.js';

const SampleSchema = z.object({
  ramTotalMb: z.number(),
  ramAvailMb: z.number(),
  commitLimitMb: z.number(),
  commitAvailMb: z.number(),
  procs: z
    .array(
      z.object({
        pid: z.number().int(),
        name: z.string().max(128),
        mb: z.number(),
        prio: z.enum(['idle', 'below', 'normal']).catch('normal'),
      }),
    )
    .max(1024),
  gateHeld: z.number().int().min(0).max(1024).optional().catch(undefined),
});

/** memgov.exe as a child process: samples come out of its stdout, commands go into its stdin. */
class MemGovProcess implements GovernorPort {
  private child: ChildProcess | null = null;

  constructor(
    private readonly args: readonly string[],
    private readonly onSample: (s: MemSample) => void,
    private readonly onGate: (e: GateEvent) => void,
  ) {}

  async start(): Promise<void> {
    try {
      const exe = await ensureCompiledAsync('memgov');
      const child = spawn(exe, [...this.args], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
      this.child = child;
      createInterface({ input: child.stdout! }).on('line', (line) => {
        try {
          const raw: unknown = JSON.parse(line);
          if (typeof raw === 'object' && raw !== null && (raw as { event?: unknown }).event === 'gate')
            this.onGate(GateEventSchema.parse(raw));
          else this.onSample(SampleSchema.parse(raw));
        } catch (e) {
          warn('governor: bad line from memgov: ' + errMsg(e));
        }
      });
      child.stdin!.on('error', () => undefined);
      child.once('exit', () => {
        this.child = null;
        // It ends only when something is wrong: try again in a while.
        setTimeout(() => void this.start(), 30000).unref();
      });
    } catch (e) {
      warn('governor: could not start memgov.exe (no memory governor): ' + errMsg(e));
    }
  }

  setPriority(pid: number, to: 'idle' | 'below' | 'normal'): void {
    this.send('priority ' + pid + ' ' + to);
  }

  hold(pid: number, ms: number): void {
    this.send('suspend ' + pid + ' ' + ms);
  }

  setMemoryPriority(pid: number, low: boolean): void {
    this.send('memprio ' + pid + ' ' + (low ? 'low' : 'normal'));
  }

  setIoPriority(pid: number, to: 'verylow' | 'low' | 'normal'): void {
    this.send('iopriority ' + pid + ' ' + to);
  }

  throttle(pid: number): void {
    this.send('throttle ' + pid);
  }

  setCpuRate(percent: number): void {
    this.send('cpurate ' + Math.round(percent));
  }

  trim(pid: number): void {
    this.send('trim ' + pid);
  }

  private send(line: string): void {
    this.child?.stdin?.write(line + '\n');
  }
}

const NAME_REFRESH_MS = 60000;
const MAX_WAITING_LINES = 100;

/**
 * The newest memory log SandboxTools writes, to add the governor's lines to it. Never blocks: the newest name is looked
 * up asynchronously at most once a minute and the lines are appended one after another. No handle is kept open
 * (SandboxTools appends to the same file).
 */
class MemoryLog {
  private file: string | null = null;
  private lookedUpAt = 0;
  private looking = false;
  private readonly waiting: string[] = [];
  private chain: Promise<void> = Promise.resolve();

  append(line: string): void {
    const t = new Date();
    const stamp = [t.getHours(), t.getMinutes(), t.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
    const text = stamp + ' | ' + line + '\r\n';
    if (Date.now() - this.lookedUpAt >= NAME_REFRESH_MS) this.refresh();
    if (this.file === null) {
      this.waiting.push(text);
      if (this.waiting.length > MAX_WAITING_LINES) this.waiting.shift();
      return;
    }
    this.write(this.file, text);
  }

  private refresh(): void {
    if (this.looking) return;
    this.looking = true;
    const logs = path.join(dataDir, 'logs');
    void fs.promises
      .readdir(logs)
      .then((names) => {
        const newest = names
          .filter((f) => /^memory-\d{8}-\d{6}\.log$/.test(f))
          .sort()
          .pop();
        this.file = newest ? path.join(logs, newest) : null;
        if (this.file !== null) for (const text of this.waiting.splice(0)) this.write(this.file, text);
      })
      .catch(() => undefined) // The log is for people; a missing folder never matters.
      .finally(() => {
        this.lookedUpAt = Date.now();
        this.looking = false;
      });
  }

  private write(file: string, text: string): void {
    // The log is for people; a missing or locked one never matters.
    this.chain = this.chain.then(() => fs.promises.appendFile(file, text)).catch(() => undefined);
  }
}

/** The daemon's governor: on unless sandbox.pressureResponse is off. */
export class Governor {
  private core: GovernorCore | null = null;

  describe(): string {
    const profile = session.loadProfile === 'gentle' ? 'gentle' : 'normal';
    const first = DIAL_STEPS[profile][0];
    return session.pressureResponse === false
      ? 'off (sandbox.pressureResponse)'
      : profile +
          ' profile: slows builds down from ' +
          first.availablePercent +
          '% free RAM or ' +
          first.commitPercent +
          '% commit, in steps; holds new compilers when memory grows faster than ' +
          BURST_GATE[profile].growthMb +
          ' MB in ' +
          BURST_GATE[profile].windowMs / 1000 +
          ' s';
  }

  async start(): Promise<void> {
    if (session.pressureResponse === false) return;
    const profile: LoadProfile = session.loadProfile === 'gentle' ? 'gentle' : 'normal';
    const proc = new MemGovProcess(
      memgovArgs(profile),
      (s) => this.core?.onSample(s),
      (e) => this.core?.onGate(e),
    );
    const memoryLog = new MemoryLog();
    const writer = new CoalescingWriter((file, e) => {
      if (file === run.noticeFile) warn('governor: could not write the terminal notice: ' + errMsg(e));
      else warn('governor: could not write its status: ' + errMsg(e));
    });
    this.core = new GovernorCore({
      port: proc,
      profile,
      maxCompilers: maxCompilers(os.cpus().length, profile),
      now: () => Date.now(),
      logLine: (line) => memoryLog.append(line),
      warn,
      notify: (text) => void writer.write(run.noticeFile, text),
      saveStatus: (status) => void writer.writeJson(run.pressureFile, status),
    });
    await proc.start();
  }

  /** The host's watchdog: this PC is low (or nearly out of memory) for a while. */
  hostPressure(seconds: number, reason: string, level: 'slow' | 'severe' = 'slow', diskQueue?: number): void {
    this.core?.hostPressure(seconds, reason, level, diskQueue);
  }

  /** The newest numbers, for the heartbeat (null when the governor is off or has not sampled yet). */
  snapshot(): GovernorSnapshot | null {
    return this.core?.snapshot ?? null;
  }
}

export const governor = new Governor();
