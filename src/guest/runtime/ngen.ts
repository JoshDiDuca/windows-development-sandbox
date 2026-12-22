// Native images for the sandbox's own C# helpers. A Windows Sandbox has no .NET Framework native images
// (C:\Windows\assembly\NativeImages_v4.0.30319_64 is empty), so every helper start JIT-compiles mscorlib code: a call
// takes 120-190 ms, and 50-75 ms after `ngen install`. The helpers run on every agent tool call (hooks, the git,
// cargo and node shims, JobRun, PtyHost).
//
// The daemon (never the boot process, which exits) installs the images one helper at a time, at low priority, once the
// boot is ready and the sandbox has had a moment to settle. The images live on the sandbox's own disk and are wiped
// with it, so a marker next to the exe (<exe>.ngen) is enough to know a helper was done.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { SYSTEM } from '../../shared/system.js';
import { errMsg } from '../../core/util/errors.js';
import { exists } from './fs.js';
import { run } from './paths.js';
import { record, warn } from './log.js';
import { execResultAsync } from './process.js';

const NGEN = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'ngen.exe');
const READY_POLL_MS = 5000;
const READY_DEADLINE_MS = 10 * 60 * 1000;
const SETTLE_MS = 30 * 1000;
const LOW_MEMORY_BYTES = 2 * 1024 ** 3;
const MEMORY_WAIT_MS = 60 * 1000;
const ITEM_BUDGET_MS = 5 * 60 * 1000;
const TASKKILL_MS = 15 * 1000;

/** The helpers by how often they run, most often first; the rest follow by name. */
const ORDER = [
  'agentnotice',
  'gitshim',
  'nodepmshim',
  'cargoshim',
  'linkshim',
  'jobrun',
  'ptyhost',
  'bunshim',
  'memgov',
  'pathsync',
  'hygiene',
];

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Only the helpers csc.ts builds (<name>-<12 hex>.exe): an exe an agent drops in the folder gets no image. */
const HELPER_EXE = /^[a-z0-9]+-[0-9a-f]{12}\.exe$/;

/** "gitshim" of "...\gitshim-0123456789ab.exe". */
function helperName(exe: string): string {
  return /^(.+)-[0-9a-f]{12}\.exe$/.exec(path.basename(exe))?.[1] ?? path.basename(exe, '.exe');
}

/** Where a helper stands in the queue: its place in ORDER, the others after it (compared by name). */
function rank(exe: string): number {
  const at = ORDER.indexOf(helperName(exe));
  return at < 0 ? ORDER.length : at;
}

/** The queue's order: the usual helpers first, then the rest by name. */
export function byUse(exes: readonly string[]): string[] {
  return [...exes].sort((a, b) => rank(a) - rank(b) || helperName(a).localeCompare(helperName(b)));
}

export class NativeImageQueue {
  private readonly queue: string[] = [];
  private readonly seen = new Set<string>();
  private started = false;
  private draining = false;

  /** Queues an exe, unless it was queued before or is done (<exe>.ngen). Cheap to call on every use. */
  enqueue(exe: string): void {
    if (this.seen.has(exe)) return;
    this.seen.add(exe);
    if (exists(exe + '.ngen')) return;
    this.queue.push(exe);
    if (this.started) void this.drain();
  }

  /** Waits for a ready boot, queues the helpers already built, then drains the queue for the daemon's life. */
  async start(): Promise<void> {
    if (!exists(NGEN)) return;
    await this.waitUntilReady();
    await sleep(SETTLE_MS);
    const dir = path.join(os.tmpdir(), 'agent-sandbox');
    let files: string[] = [];
    try {
      files = (await fs.promises.readdir(dir)).filter((f) => HELPER_EXE.test(f)).map((f) => path.join(dir, f));
    } catch {
      // No helper was built yet: whatever is built later arrives through enqueue.
    }
    for (const exe of files) this.enqueue(exe);
    this.queue.splice(0, this.queue.length, ...byUse(this.queue));
    this.started = true;
    await this.drain();
  }

  private async waitUntilReady(): Promise<void> {
    const deadline = Date.now() + READY_DEADLINE_MS;
    while (Date.now() < deadline) {
      const status = await run.readSandboxStatusAsync().catch(() => null);
      if (status?.phase === 'ready') return;
      await sleep(READY_POLL_MS);
    }
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (let exe = this.queue.shift(); exe !== undefined; exe = this.queue.shift()) {
        while (os.freemem() < LOW_MEMORY_BYTES) await sleep(MEMORY_WAIT_MS); // spikes have crashed sandboxes
        await this.install(exe);
      }
    } finally {
      this.draining = false;
    }
  }

  private async install(exe: string): Promise<void> {
    if (!exists(exe)) return;
    const name = path.basename(exe);
    const began = Date.now();
    try {
      const code = await ngenInstall(exe);
      if (code !== 0) return warn('Native image: ' + name + ' failed (ngen exit ' + code + ')');
      await fs.promises.writeFile(exe + '.ngen', '');
      record('Native image: ' + name + ' in ' + ((Date.now() - began) / 1000).toFixed(1) + ' s');
    } catch (e) {
      warn('Native image: ' + name + ' failed: ' + errMsg(e));
    }
  }
}

/** Runs `ngen install` at idle priority (the mscorsvw.exe worker it starts inherits it); gives its exit code. */
function ngenInstall(exe: string): Promise<number | null> {
  return new Promise<number | null>((resolve, reject) => {
    const child = spawn(NGEN, ['install', exe, '/nologo', '/silent'], { windowsHide: true, stdio: 'ignore' });
    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
      } catch {
        // It may have ended already; it then needs no priority.
      }
    }
    const timer = setTimeout(() => {
      if (child.pid)
        void execResultAsync(SYSTEM.taskkill(), ['/T', '/F', '/PID', String(child.pid)], { timeout: TASKKILL_MS });
    }, ITEM_BUDGET_MS);
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}
