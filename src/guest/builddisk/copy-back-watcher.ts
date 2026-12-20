// Runs the Binaries copy back (copy-back.ts) when a build is done: it watches the disk's Binaries folders, waits for a
// quiet period after the last write (a build writes in bursts; a link is done when its files stop changing), and then
// makes one pass over the folder. One pass at a time per folder; a change during a pass asks for another. Never blocks:
// the pass is asynchronous and each file's copy takes a heavy-pool slot at the leaf.
import fs from 'node:fs';
import { errMsg } from '../../core/util/errors.js';
import { heavy } from '../runtime/pools.js';
import { copyBack, copyBackSummary } from './copy-back.js';

/** No write for this long: the build is taken as finished. */
const QUIET_MS = 15_000;
/** A pass runs at least this often while writes keep coming. */
const MAX_WAIT_MS = 120_000;
/** A file written less than this long ago is still being written. */
const FILE_QUIET_MS = 5000;
const MAX_FILES = 20_000;
const MAX_COPIES = 2000;

export interface CopyTarget {
  /** For the log line. */
  readonly name: string;
  /** The Binaries folder on the disk. */
  readonly from: string;
  /** The project's real Binaries folder on the share. */
  readonly to: string;
}

interface Watch {
  readonly target: CopyTarget;
  readonly watcher: fs.FSWatcher | null;
  timer: NodeJS.Timeout | null;
  maxTimer: NodeJS.Timeout | null;
  running: boolean;
  again: boolean;
}

export class CopyBackWatcher {
  private readonly watches = new Map<string, Watch>();
  private stopping = false;

  constructor(
    private readonly say: (line: string) => void,
    private readonly warn: (line: string) => void,
  ) {}

  /** Watches exactly these targets (new ones start with a pass: what an earlier sandbox left is caught up). */
  sync(targets: readonly CopyTarget[]): void {
    if (this.stopping) return;
    const wanted = new Set(targets.map((t) => t.from.toLowerCase()));
    for (const [key, w] of this.watches)
      if (!wanted.has(key)) {
        this.stopWatch(w);
        this.watches.delete(key);
      }
    for (const target of targets) {
      const key = target.from.toLowerCase();
      if (this.watches.has(key)) continue;
      let watcher: fs.FSWatcher | null = null;
      try {
        watcher = fs.watch(target.from, { recursive: true }, () => this.touched(key));
        watcher.on('error', () => undefined); // the periodic pass still catches up
        watcher.unref();
      } catch (e) {
        this.warn('Build disk: not watching ' + target.name + ' (' + errMsg(e) + '); it is copied at session end');
      }
      this.watches.set(key, { target, watcher, timer: null, maxTimer: null, running: false, again: false });
      this.touched(key);
    }
  }

  /** A pass for every folder now (a session ended, or the periodic catch-up). */
  runAll(): void {
    for (const key of this.watches.keys()) void this.pass(key);
  }

  /** Stops watching and makes the last pass, for at most `limitMs`. */
  async finish(limitMs: number): Promise<void> {
    this.stopping = true;
    for (const w of this.watches.values()) this.stopWatch(w);
    const until = Date.now() + limitMs;
    await Promise.race([
      Promise.all([...this.watches.keys()].map((k) => this.pass(k, () => Date.now() > until))),
      new Promise<void>((resolve) => setTimeout(resolve, limitMs)),
    ]);
  }

  private stopWatch(w: Watch): void {
    w.watcher?.close();
    if (w.timer) clearTimeout(w.timer);
    if (w.maxTimer) clearTimeout(w.maxTimer);
    w.timer = null;
    w.maxTimer = null;
  }

  private touched(key: string): void {
    const w = this.watches.get(key);
    if (!w || this.stopping) return;
    if (w.timer) clearTimeout(w.timer);
    w.timer = setTimeout(() => void this.pass(key), QUIET_MS);
    w.timer.unref();
    if (!w.maxTimer) {
      w.maxTimer = setTimeout(() => void this.pass(key), MAX_WAIT_MS);
      w.maxTimer.unref();
    }
  }

  private async pass(key: string, stop?: () => boolean): Promise<void> {
    const w = this.watches.get(key);
    if (!w) return;
    if (w.running) {
      w.again = true;
      return;
    }
    w.running = true;
    if (w.timer) clearTimeout(w.timer);
    if (w.maxTimer) clearTimeout(w.maxTimer);
    w.timer = null;
    w.maxTimer = null;
    try {
      const r = await copyBack(w.target.from, w.target.to, {
        quietMs: FILE_QUIET_MS,
        maxFiles: MAX_FILES,
        maxCopies: MAX_COPIES,
        limit: (work) => heavy.run(work),
        ...(stop ? { stop } : {}),
      });
      const line = copyBackSummary(r, w.target.name);
      if (line) this.say(line);
      // Files still being written, or more than one pass could take: look again once the writes stop (a file that a
      // program holds open waits for the session end or the periodic pass).
      if ((r.fresh || r.capped) && !this.stopping) this.touched(key);
    } catch (e) {
      this.warn('Build disk: copy back of ' + w.target.name + ' failed: ' + errMsg(e));
    } finally {
      w.running = false;
      if (w.again && !this.stopping) {
        w.again = false;
        this.touched(key);
      }
    }
  }
}
