// Runs the planned steps in parallel, a few at a time, after the steps they depend on. One lock per kind of step is
// held across runs: the boot and projects that join later never install two Nodes (or two Gos) at once.
import { AsyncLocalStorage } from 'node:async_hooks';
import { downloader } from '../../shared/download/index.js';
import { errMsg } from '../../core/util/errors.js';
import { emptyEnv, type ToolEnv } from './tool-env.js';
import type { ToolchainStep } from './step.js';

/** Where the scheduler's warnings and the boot status go (injected, so tests need neither the log nor session.json). */
export interface SchedulerSink {
  warn(message: string): void;
  status(
    message: string,
    progress: { active: { name: string; percent?: number }[]; done: number; total: number },
  ): void;
}

/** How many installers run at once: enough to overlap downloads with installs, few enough not to thrash the disk. */
const PARALLEL = 3;

export interface RunOptions {
  /** Progress lines ("Installing Go, Rust (3 of 9 done)"); default: the sandbox's boot status. */
  report?: (message: string) => void;
  /** What machine-wide (shared) steps contributed at boot: reused instead of run again. */
  reuse?: Record<string, ToolEnv>;
  /** The boot: gets what runs now instead of the scheduler writing the sandbox status itself. */
  progress?: (p: { active: { name: string; percent?: number }[]; done: number; total: number }) => void;
  /** A step finished (installed, failed or reused). */
  onDone?: (name: string) => void;
  /** A step got its slot ('started') and finished ('done': its own time and how long it waited for the slot). */
  trace?: (e: {
    step: string;
    phase: 'started' | 'done';
    ms?: number;
    slotWaitMs?: number;
    /** The step ran without a slot (its `ready` check said there is nothing to install). */
    noSlot?: boolean;
  }) => void;
}

/** A step's `ready` check; a check that throws means "not ready" (the step then takes a slot and reports properly). */
function isReady(s: ToolchainStep): boolean {
  try {
    return s.ready?.() === true;
  } catch {
    return false; // the install runs in a slot and reports what is wrong
  }
}

/** Runs one installer; a failure is reported and skipped so it never blocks the other toolchains. */
async function runReported(sink: SchedulerSink, name: string, env: ToolEnv, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (e) {
    sink.warn(
      name +
        ' could not be set up and is skipped; everything else still works, and the next start tries again. Reason: ' +
        errMsg(e),
    );
    env.summary.push(name + ': FAILED');
  }
}

export class StepScheduler {
  /** One lock per kind of step ("Node 20" and "Node 22" share nvm's folders): held while that step runs, in any run. */
  private readonly locks = new Map<string, Promise<void>>();
  /** The step a download belongs to (several run at once), for its progress. */
  private readonly currentStep = new AsyncLocalStorage<string>();
  /** Downloads started ahead of their steps (by name), until the step has used them. */
  private readonly fetches = new Map<string, Promise<void>>();

  constructor(
    private readonly sink: SchedulerSink,
    private readonly parallel = PARALLEL,
  ) {}

  /**
   * Starts the downloads of these steps now (once per step); `run` waits for a step's own download before it installs.
   * Failures are not reported here: the install downloads again and reports the real reason.
   */
  startFetches(steps: readonly ToolchainStep[]): void {
    for (const s of steps) {
      if (!s.fetch || this.fetches.has(s.name)) continue;
      this.fetches.set(
        s.name,
        this.currentStep
          .run(s.name, async () => s.fetch!())
          .catch(() => {
            /* install downloads again and says why it failed */
          }),
      );
    }
  }

  /** Runs the steps (each with its own environment) and returns each step's environment, in plan order. */
  async run(steps: readonly ToolchainStep[], o: RunOptions): Promise<Map<string, ToolEnv>> {
    const envs = new Map(steps.map((s) => [s.name, emptyEnv()]));
    const finished = new Map<string, Promise<void>>();
    const running = new Set<string>();
    // Steps waiting for a slot, with how many steps (directly or not) need them: the most needed one goes first.
    const waiting: { rank: number; wake: () => void }[] = [];
    const ranks = dependantCounts(steps);
    // Slots taken (a woken step owns its slot at once). Steps that ask in the same turn of the event loop are
    // handed slots together, so the ranks decide, not who asked first.
    let used = 0;
    let pumpQueued = false;
    const pump = (): void => {
      while (used < this.parallel && waiting.length) {
        used++;
        wakeMostNeeded(waiting);
      }
    };
    let done = 0;
    // The boot (no `report`) also publishes structured progress: what runs now, how far its download is, how many are
    // done.
    const percent = new Map<string, number>();
    const active = (): { name: string; percent?: number }[] =>
      [...running].map((name) => ({ name, ...(percent.has(name) ? { percent: percent.get(name)! } : {}) }));
    const say =
      o.report ??
      ((message: string) =>
        o.progress
          ? o.progress({ active: active(), done, total: steps.length })
          : this.sink.status(message, { active: active(), done, total: steps.length }));
    const report = (): void => {
      if (running.size) say('Installing ' + [...running].join(', ') + ' (' + done + ' of ' + steps.length + ' done)');
    };
    this.startFetches(steps.filter((s) => !(s.shared && o.reuse?.[s.name])));
    if (!o.report)
      downloader.watch(() => {
        const name = this.currentStep.getStore();
        return name
          ? (fraction) => {
              percent.set(name, Math.round(fraction * 100));
              report();
            }
          : null;
      });
    for (const s of steps) {
      // Dependencies first (they are earlier in the plan, so their promises exist), then a free slot.
      finished.set(
        s.name,
        (async () => {
          await Promise.all((s.after ?? []).map((name) => finished.get(name)));
          const env = envs.get(s.name)!;
          const reused = s.shared ? o.reuse?.[s.name] : undefined;
          if (reused) {
            envs.set(s.name, structuredClone(reused));
            done++;
            o.onDone?.(s.name);
            return;
          }
          // Its download (started above, before the dependencies finished) is in by now, or still coming.
          await this.fetches.get(s.name);
          this.fetches.delete(s.name);
          // The lock first, then the slot: a step waiting for a lock must not hold one of the slots.
          const unlock = await this.lock((s.lock ?? s.name).toLowerCase());
          try {
            // Nothing to install (its files are there): no slot, so it never waits behind the real installs.
            const bypass = isReady(s);
            const ready = Date.now();
            if (!bypass)
              await new Promise<void>((wake) => {
                waiting.push({ rank: ranks.get(s.name) ?? 0, wake });
                if (pumpQueued) return;
                pumpQueued = true;
                setImmediate(() => {
                  pumpQueued = false;
                  pump();
                });
              });
            const began = Date.now();
            const slotWaitMs = began - ready;
            running.add(s.name);
            report();
            o.trace?.({ step: s.name, phase: 'started', slotWaitMs, ...(bypass ? { noSlot: true } : {}) });
            try {
              await this.currentStep.run(s.name, () => runReported(this.sink, s.name, env, async () => s.install(env)));
            } finally {
              running.delete(s.name);
              percent.delete(s.name);
              o.trace?.({
                step: s.name,
                phase: 'done',
                ms: Date.now() - began,
                slotWaitMs,
                ...(bypass ? { noSlot: true } : {}),
              });
              done++;
              report();
              if (!bypass) {
                used--;
                pump();
              }
              o.onDone?.(s.name);
            }
          } finally {
            unlock();
          }
        })(),
      );
    }
    try {
      await Promise.all(finished.values());
    } finally {
      if (!o.report) downloader.watch(null);
    }
    o.progress?.({ active: [], done, total: steps.length });
    if (!o.report && !o.progress)
      this.sink.status('Set up ' + steps.length + ' toolchains and databases', {
        active: [],
        done,
        total: steps.length,
      });
    return envs;
  }

  /** Waits until no other step with this key is running (in any run); the returned function frees the lock. */
  private async lock(key: string): Promise<() => void> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release = (): void => undefined;
    const mine = new Promise<void>((r) => {
      release = r;
    });
    const chained = previous.then(() => mine);
    this.locks.set(key, chained);
    await previous;
    return () => {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    };
  }
}

/** How many steps of this run need each step, directly or through others (the more, the sooner it should start). */
function dependantCounts(steps: readonly ToolchainStep[]): Map<string, number> {
  const known = new Set(steps.map((s) => s.name));
  const needs = new Map(steps.map((s) => [s.name, (s.after ?? []).filter((n) => known.has(n))]));
  const counts = new Map(steps.map((s) => [s.name, 0]));
  for (const s of steps) {
    const seen = new Set<string>();
    const walk = (name: string): void => {
      for (const dep of needs.get(name) ?? []) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        counts.set(dep, (counts.get(dep) ?? 0) + 1);
        walk(dep);
      }
    };
    walk(s.name);
  }
  return counts;
}

/** Wakes the waiting step with the highest rank (ties: the one that came first). */
function wakeMostNeeded(waiting: { rank: number; wake: () => void }[]): void {
  let best = -1;
  for (let i = 0; i < waiting.length; i++) if (best < 0 || waiting[i].rank > waiting[best].rank) best = i;
  if (best >= 0) waiting.splice(best, 1)[0].wake();
}
