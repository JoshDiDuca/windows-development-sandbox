// Keeps the event-log subscriptions fed by one long-lived helper (sandbox/csharp/EventWatch.cs): resumes each from its
// last record id, starts the helper again after a growing wait when it ends, and reads by polling for as long as it
// cannot be started. Pure with ports (event-watch.ts has the real ones).

export interface Subscription {
  readonly name: string;
  readonly log: string;
  /** XPath inside System[...]. */
  readonly predicate: string;
  /** Where the first start begins: what comes from now on, or the newest few too. */
  readonly start: 'new' | 'recent';
  /** How often it is polled while there is no helper. */
  readonly pollMs: number;
  /** New events (their XML, oldest first) and how many records were overwritten before they were read. */
  take(xml: string, lost: number): Promise<void>;
  /** One poll after record `after` (undefined: from the start): hands the events to take, returns the newest id. */
  poll(after: number | undefined): Promise<number | undefined>;
}

export interface Helper {
  /** `line` per line of its output; `end` once, when it is gone (also when it never started). */
  listen(line: (text: string) => void, end: (why: string) => void): void;
  pause(): void;
  resume(): void;
  kill(): void;
}

export interface FeedPorts {
  open(args: readonly string[]): Promise<Helper>;
  warn(line: string): void;
  /** setTimeout that returns its cancel. */
  later(ms: number, work: () => void): () => void;
}

export const FIRST_WAIT_MS = 1000;
export const MAX_WAIT_MS = 5 * 60 * 1000;
export const READY_LIMIT_MS = 60 * 1000;
/** A helper that lived this long ends a run of failures: the next one is news again. */
export const STEADY_MS = 10 * 60 * 1000;
/** Batches waiting before the helper's output is left unread (it then waits, and the events stay in the log). */
const HOLD_AT = 4;

export class EventFeed {
  private readonly last = new Map<string, number>();
  private readonly work = new Map<string, Promise<void>>();
  private readonly polls = new Map<string, () => void>();
  private polling = false;
  private queued = 0;
  private failures = 0;

  constructor(
    private readonly subscriptions: readonly Subscription[],
    private readonly ports: FeedPorts,
  ) {}

  async start(): Promise<void> {
    this.stopPolling();
    // A poll still running moves the ids the helper is given.
    await Promise.all(this.work.values());
    const args = this.subscriptions.flatMap((s) => [
      s.name,
      s.log,
      s.predicate,
      String(this.last.get(s.name) ?? s.start),
    ]);
    let helper: Helper;
    try {
      helper = await this.ports.open(args);
    } catch (e) {
      this.ended(e instanceof Error ? e.message : String(e), false);
      return;
    }
    let ready = false;
    let steady: (() => void) | undefined;
    const giveUp = this.ports.later(READY_LIMIT_MS, () => helper.kill());
    helper.listen(
      (text) => {
        if (text === 'ready') {
          giveUp();
          ready = true;
          steady = this.ports.later(STEADY_MS, () => this.recovered());
        } else this.read(helper, text);
      },
      (why) => {
        giveUp();
        steady?.();
        this.ended(why, ready);
      },
    );
  }

  /** Waits for what was handed to the subscriptions (tests). */
  async idle(): Promise<void> {
    await Promise.all(this.work.values());
  }

  private read(helper: Helper, text: string): void {
    const [kind, name, id, lost, data] = text.split(' ');
    const subscription = this.subscriptions.find((s) => s.name === name);
    const last = Number(id);
    if (!subscription || !Number.isSafeInteger(last)) return;
    if (kind === 'S') this.last.set(subscription.name, last);
    if (kind !== 'B') return;
    this.last.set(subscription.name, last);
    if (++this.queued >= HOLD_AT) helper.pause();
    this.chain(subscription.name, async () => {
      try {
        await subscription.take(Buffer.from(data ?? '', 'base64').toString('utf8'), Number(lost) || 0);
      } finally {
        if (--this.queued < HOLD_AT) helper.resume();
      }
    });
  }

  private chain(name: string, next: () => Promise<void>): void {
    const done = (this.work.get(name) ?? Promise.resolve())
      .then(next)
      .catch((e: unknown) => this.ports.warn(name + ': ' + (e instanceof Error ? e.message : String(e))));
    this.work.set(name, done);
  }

  private recovered(): void {
    if (this.failures > 0) this.ports.warn('events: the watcher is running again');
    this.failures = 0;
  }

  private ended(why: string, wasReady: boolean): void {
    // One line when a run of failures begins and one when it is over (recovered): a helper that keeps dying, even
    // after `ready`, must not fill the log.
    if (this.failures === 0)
      this.ports.warn('events: the watcher ' + (wasReady ? 'ended' : 'did not start') + ': ' + why);
    const wait = Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.min(this.failures, 20));
    this.failures++;
    if (!wasReady) this.startPolling();
    this.ports.later(wait, () => void this.start());
  }

  private startPolling(): void {
    if (this.polling) return;
    this.polling = true;
    for (const s of this.subscriptions) this.pollOnce(s);
  }

  private pollOnce(s: Subscription): void {
    this.chain(s.name, async () => {
      try {
        const newest = await s.poll(this.last.get(s.name));
        if (newest !== undefined) this.last.set(s.name, newest);
      } finally {
        if (this.polling)
          this.polls.set(
            s.name,
            this.ports.later(s.pollMs, () => this.pollOnce(s)),
          );
      }
    });
  }

  private stopPolling(): void {
    this.polling = false;
    for (const cancel of this.polls.values()) cancel();
    this.polls.clear();
  }
}
