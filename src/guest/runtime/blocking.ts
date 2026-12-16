// Names the synchronous work that froze the event loop. Set by the boot only: this module stays free of the log
// (process.ts imports it, and pure helpers import process.ts).

type Listener = (what: string, from: number, to: number) => void;

/** Work that took this long or more is reported. */
const REPORT_MS = 250;

let listener: Listener | null = null;

/** Hears the synchronous work that took 250 ms or more (null: nobody). */
export function onBlocking(next: Listener | null): void {
  listener = next;
}

/** Runs synchronous work; when it took 250 ms or more, tells the listener. */
export function timedSync<T>(what: string, work: () => T): T {
  const from = Date.now();
  try {
    return work();
  } finally {
    const to = Date.now();
    if (listener && to - from >= REPORT_MS) listener(what, from, to);
  }
}
