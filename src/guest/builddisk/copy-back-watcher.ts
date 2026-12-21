// Runs the Binaries copy back (copy-back.ts) when a build is done: it watches the disk's Binaries folders, waits for a
// quiet period after the last write (a build writes in bursts; a link is done when its files stop changing), and then
// makes one pass over the folder. Never during a build: a pass only starts after QUIET_MS without a write, and there is
// no timer that forces one while writes keep coming. One pass at a time per folder; a change during a pass asks for
// another. Never blocks: the pass is asynchronous and each file's copy takes a heavy-pool slot at the leaf.
import fs from 'node:fs';
import { errMsg } from '../../core/util/errors.js';
import { heavy } from '../runtime/pools.js';
import { copyBack, copyBackSummary } from './copy-back.js';
import { RECENT_WRITE_MS, copyBackDelayMs } from './build-running.js';

/** No write for this long: the build is taken as finished (and a file younger than this is still being written). */
const QUIET_MS = 15_000;
/** A folder waiting for a held DLL is looked at again this often (the PC's editor may close it any time). */
const BUSY_RETRY_MS = 60_000;
/** While a build program runs, the folder is looked at again this often. */
const BUILD_RECHECK_MS = 30_000;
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
  /** Files known to match the share, so a quiet pass costs no share stats. */
  readonly memo: Map<string, string>;
  timer: NodeJS.Timeout | null;
  /** When the last write was seen (0: none since the watch started). */
  lastWrite: number;
  running: boolean;
  again: boolean;
}

export class CopyBackWatcher {
  private readonly watches = new Map<string, Watch>();
  private stopping = false;
  /** A watcher failed: the periodic pass (runAll from the daemon's tick) is then the only way to catch up. */
  private blind = false;

  /** `paused`: the PC's drive is too full to write to it now. */
  constructor(
    private readonly say: (line: string) => void,
    private readonly warn: (line: string) => void,
    private readonly paused: () => boolean = () => false,
    /** Whether a build program runs now (one process list per call). */
    private readonly building: () => Promise<boolean> = () => Promise.resolve(false),
  ) {}

  /** Whether the daemon should call runAll now and then (a watcher could not be started or broke). */
  get needsPolling(): boolean {
    return this.blind;
  }

  /** Watches exactly these targets (new ones start a pass after the quiet period: what an earlier sandbox left). */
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
        watcher = fs.watch(target.from, { recursive: true }, () => this.wrote(key));
        watcher.on('error', () => {
          this.blind = true; // the periodic pass catches up
        });
        watcher.unref();
      } catch (e) {
        this.blind = true;
        this.warn('Build disk: not watching ' + target.name + ' (' + errMsg(e) + '); it is copied at session end');
      }
      this.watches.set(key, {
        target,
        watcher,
        memo: new Map(),
        timer: null,
        lastWrite: 0,
        running: false,
        again: false,
      });
      this.touched(key);
    }
  }

  /** A pass for every folder now (a session ended, or the catch-up of a broken watcher). Files still young wait. */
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
    w.timer = null;
  }

  private wrote(key: string): void {
    const w = this.watches.get(key);
    if (w) w.lastWrite = Date.now();
    this.touched(key);
  }

  private touched(key: string, delayMs = QUIET_MS): void {
    const w = this.watches.get(key);
    if (!w || this.stopping) return;
    if (w.timer) clearTimeout(w.timer);
    w.timer = setTimeout(() => void this.pass(key), delayMs);
    w.timer.unref();
  }

  private async pass(key: string, stop?: () => boolean): Promise<void> {
    const w = this.watches.get(key);
    if (!w) return;
    if (w.running) {
      w.again = true;
      return;
    }
    if (this.paused()) return; // the drive is nearly full: the next change or session end tries again
    if (!stop) {
      // Only at the end of a build: quiet for a while and no build program running (a gap between two links is not
      // the end: the manifest is written last).
      w.running = true;
      let wait = 0;
      try {
        wait = copyBackDelayMs({
          quietMs: QUIET_MS,
          sinceWriteMs: Date.now() - w.lastWrite,
          building: await this.building(),
          recheckMs: BUILD_RECHECK_MS,
        });
      } finally {
        w.running = false;
      }
      if (wait > 0) {
        w.again = false;
        if (!this.stopping) this.touched(key, wait);
        return;
      }
    }
    w.running = true;
    if (w.timer) clearTimeout(w.timer);
    w.timer = null;
    try {
      const r = await copyBack(w.target.from, w.target.to, {
        quietMs: RECENT_WRITE_MS, // a file written in the last 60 s may still belong to a build: its folder waits
        maxFiles: MAX_FILES,
        maxCopies: MAX_COPIES,
        memo: w.memo,
        limit: (work) => heavy.run(work),
        ...(stop ? { stop } : {}),
      });
      const line = copyBackSummary(r, w.target.name);
      if (line) this.say(line);
      if (r.denied > 0 && r.copied === 0) {
        // A read-only project folder: nothing can be copied there, so stop trying (one line, not one per pass).
        this.say('Build disk: ' + w.target.name + ' is read-only on the PC, so its Binaries are not copied back');
        this.stopWatch(w);
        this.watches.delete(key);
        return;
      }
      // Files still being written, a folder that waits for a held DLL, or more than one pass could take: look again
      // once the writes stop.
      if ((r.fresh || r.capped) && !this.stopping) this.touched(key);
      else if (r.busy && !this.stopping) this.touched(key, BUSY_RETRY_MS);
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
