// Times when the event loop was frozen, so a task's "done in" can say how much of it another task's blocking work
// took. Pure (no runtime imports): the boot feeds it and the self-test drives it with a fake clock.

export interface Stall {
  readonly from: number;
  readonly to: number;
  /** The boot task that did the blocking work (null: unknown). */
  readonly owner: string | null;
  readonly what: string | null;
}

const UNNAMED = 'unnamed blocking work';

const overlap = (aFrom: number, aTo: number, bFrom: number, bTo: number): number =>
  Math.max(0, Math.min(aTo, bTo) - Math.max(aFrom, bFrom));

export class StallLedger {
  private stalls: Stall[] = [];

  /** An unattributed stall (owner null) that overlaps an attributed one by half or more is dropped (same freeze). */
  add(stall: Stall): void {
    const length = stall.to - stall.from;
    if (stall.owner === null) {
      const covered = this.stalls.some(
        (s) => s.owner !== null && overlap(s.from, s.to, stall.from, stall.to) * 2 >= length,
      );
      if (covered) return;
    } else {
      // The watchdog saw the same freeze first (its tick comes after the blocking call returns): the named one wins.
      this.stalls = this.stalls.filter(
        (s) => !(s.owner === null && overlap(s.from, s.to, stall.from, stall.to) * 2 >= s.to - s.from),
      );
    }
    this.stalls.push(stall);
  }

  /** Time inside [from, to] frozen by someone else (owner !== title; null owners count), and who. */
  heldUp(title: string, from: number, to: number): { readonly ms: number; readonly by: readonly string[] } {
    let ms = 0;
    const by: string[] = [];
    for (const s of [...this.stalls].sort((a, b) => a.from - b.from)) {
      if (s.owner === title) continue;
      const part = overlap(s.from, s.to, from, to);
      if (part <= 0) continue;
      ms += part;
      const who = s.owner ?? UNNAMED;
      if (!by.includes(who)) by.push(who);
    }
    return { ms, by };
  }

  all(): readonly Stall[] {
    return this.stalls;
  }
}

/**
 * Calls `stalled(from, to)` when a timer tick comes more than `minStallMs` late (default tick 100 ms, min 500 ms).
 * Returns stop(). The interval is unref'd.
 */
export function watchLoop(o: {
  now(): number;
  stalled(from: number, to: number): void;
  tickMs?: number;
  minStallMs?: number;
}): () => void {
  const tick = o.tickMs ?? 100;
  const min = o.minStallMs ?? 500;
  let last = o.now();
  const timer = setInterval(() => {
    const at = o.now();
    // The tick was due at last + tick: anything later than that was spent frozen.
    if (at - last - tick >= min) o.stalled(last + tick, at);
    last = at;
  }, tick);
  timer.unref();
  return () => clearInterval(timer);
}
