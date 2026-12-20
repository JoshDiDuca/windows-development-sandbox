// The memory governor: samples the sandbox's memory every 2 seconds (memgov.exe, sandbox/csharp/MemGov.cs), always,
// whatever sandbox.pressureResponse says (the heartbeat and run\pressure.json need the numbers). Builds run at full
// speed. When free commit runs low the paging file grows; only at the very edge do build programs get a lower priority
// and the biggest growing one waits (decide.ts, policy.ts EDGE). With pressureResponse off it only observes. What it
// does goes to the memory log and run\pressure.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { CoalescingWriter } from '../../shared/io/coalescing-writer.js';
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

  setMemoryPriority(pid: number, low: boolean): void {
    this.send('memprio ' + pid + ' ' + (low ? 'low' : 'normal'));
  }

  setIoPriority(pid: number, to: 'verylow' | 'low' | 'normal'): void {
    this.send('iopriority ' + pid + ' ' + to);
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

/** SandboxTools.exe, which logon.cmd built into the logon user's temp folder (null when it is not there). */
async function sandboxTools(): Promise<string | null> {
  const names = [path.join(os.tmpdir(), 'agent-sandbox', 'SandboxTools.exe')];
  names.push(path.join('C:\\Users\\WDAGUtilityAccount\\AppData\\Local\\Temp', 'agent-sandbox', 'SandboxTools.exe'));
  for (const file of names) {
    try {
      await fs.promises.access(file);
      return file;
    } catch {
      // Not here: try the next place.
    }
  }
  return null;
}

/** `SandboxTools.exe page-file-grow <mb>`: the new size in MB, or null when it did not grow (the reason is logged). */
async function growPageFile(mb: number): Promise<number | null> {
  const exe = await sandboxTools();
  if (exe === null) return null;
  return new Promise<number | null>((resolve) => {
    execFile(exe, ['page-file-grow', String(mb)], { windowsHide: true, timeout: 60000 }, (error, stdout) => {
      const text = String(stdout).trim().slice(0, 200);
      if (error || !/^\d+$/.test(text)) {
        warn('governor: the paging file did not grow: ' + (text || (error ? errMsg(error) : 'no answer')));
        resolve(null);
      } else resolve(Number(text));
    });
  });
}

/** Free MB on C: (null when Windows will not say). */
async function diskFreeMb(): Promise<number | null> {
  try {
    const s = await fs.promises.statfs('C:\\');
    return Math.floor((s.bavail * s.bsize) / 1048576);
  } catch {
    // No answer: the paging file simply does not grow this time.
    return null;
  }
}

/** A pressure.json from an earlier boot says nothing about now: it goes. */
async function dropStalePressure(file: string): Promise<void> {
  try {
    const bootedAt = Date.now() - os.uptime() * 1000;
    if ((await fs.promises.stat(file)).mtimeMs < bootedAt) await fs.promises.rm(file, { force: true });
  } catch {
    // Nothing there (or not removable): the next sample writes a new one.
  }
}

/** The daemon's governor: always measures; the edge actions are on unless sandbox.pressureResponse is off. */
export class Governor {
  private core: GovernorCore | null = null;

  describe(): string {
    return session.pressureResponse === false
      ? 'observing only (sandbox.pressureResponse)'
      : 'on: builds run at full speed; at the very edge of memory the paging file grows, then the biggest growing build waits';
  }

  async start(): Promise<void> {
    const observe = session.pressureResponse === false;
    await dropStalePressure(run.pressureFile);
    const proc = new MemGovProcess(
      memgovArgs(observe),
      (s) => this.core?.onSample(s),
      (e) => this.core?.onGate(e),
    );
    const memoryLog = new MemoryLog();
    const writer = new CoalescingWriter((file, e) => {
      if (file === run.noticeFile) warn('governor: could not write the terminal notice: ' + errMsg(e));
      else warn('governor: could not write its status: ' + errMsg(e));
    });
    // A fixed sandbox.pageFileMb never grows; only "auto" does.
    const growable = !observe && session.pageFileMb === 'auto';
    this.core = new GovernorCore({
      port: proc,
      observe,
      now: () => Date.now(),
      logLine: (line) => memoryLog.append(line),
      warn,
      notify: (text) => void writer.write(run.noticeFile, text),
      saveStatus: (status) => void writer.writeJson(run.pressureFile, status),
      ...(growable ? { diskFreeMb, growPageFile } : {}),
    });
    await proc.start();
  }

  /** The host's watchdog: this PC is busy (or nearly out of memory) for a while. */
  hostPressure(seconds: number, reason: string, level: 'slow' | 'severe' = 'slow', diskQueue?: number): void {
    this.core?.hostPressure(seconds, reason, level, diskQueue);
  }

  /** The newest numbers, for the heartbeat (null before the first sample). */
  snapshot(): GovernorSnapshot | null {
    return this.core?.snapshot ?? null;
  }
}

export const governor = new Governor();
