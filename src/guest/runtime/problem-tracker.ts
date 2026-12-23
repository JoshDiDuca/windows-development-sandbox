// A failure that repeats is one open problem, not hundreds of log lines: background work that runs again and again
// (saves, sign-in watches) reports each attempt here. After OPEN_AFTER failures in a row the problem is published for
// the PC (run\problems.json) and the log goes quiet about it; a new reason replaces the published one (at most every
// REASON_EVERY_MS), and one success clears it. Pure: the caller publishes and logs.
import type { Problem } from '../../shared/channel/schema.js';

/** Failures in a row before a failure is a problem rather than a hiccup. */
export const OPEN_AFTER = 3;
/**
 * How soon an open problem's reason is published again when it changed: a reason can hold a number or a path that is
 * different at every attempt.
 */
export const REASON_EVERY_MS = 10 * 60 * 1000;
/** Most problems published at once (the schema's limit). */
const MAX_PROBLEMS = 16;

interface Streak {
  readonly what: string;
  readonly since: string;
  why: string;
  count: number;
  /** The reason as last published, and when. */
  told?: { readonly why: string; readonly at: number };
}

/** A reason as it is published (the schema's limit). */
const shown = (why: string): string => why.slice(0, 400);

export interface ProblemSink {
  /** The open problems, whenever that set changes. */
  publish(problems: Problem[]): void;
  /** One log line. */
  say(line: string): void;
  now(): string;
}

export class ProblemTracker {
  readonly #streaks = new Map<string, Streak>();

  constructor(private readonly sink: ProblemSink) {}

  /** One failed attempt of the work `id`; `what` names it for the user, `why` is this attempt's error. */
  failed(id: string, what: string, why: string): void {
    const streak = this.#streaks.get(id) ?? { what, since: this.sink.now(), why, count: 0 };
    this.#streaks.set(id, streak);
    streak.why = why;
    streak.count++;
    if (streak.count < OPEN_AFTER) this.sink.say(what + ' failed: ' + why);
    if (streak.count === OPEN_AFTER) {
      this.sink.say(
        what + ' failed ' + OPEN_AFTER + ' times in a row (' + why + '). Logged again when the reason changes.',
      );
      this.publish();
    } else if (this.#changed(streak)) {
      this.sink.say(what + ' still fails, now: ' + why);
      this.publish();
    }
  }

  /** An open problem fails for another reason than the published one, which is old enough to be replaced. */
  #changed({ why, told }: Streak): boolean {
    return told !== undefined && shown(why) !== told.why && Date.parse(this.sink.now()) - told.at >= REASON_EVERY_MS;
  }

  /** The work `id` went through: its problem, if it had one, is solved. */
  succeeded(id: string): void {
    const streak = this.#streaks.get(id);
    if (!streak) return;
    this.#streaks.delete(id);
    if (streak.count < OPEN_AFTER) return;
    this.sink.say(streak.what + ' works again (after ' + streak.count + ' failures).');
    this.publish();
  }

  /** Publishes what is open now (at start: nothing, so an earlier daemon's list is gone). */
  publish(): void {
    const open = [...this.#streaks].filter(([, s]) => s.count >= OPEN_AFTER).slice(0, MAX_PROBLEMS);
    const at = Date.parse(this.sink.now());
    for (const [, s] of open) if (s.told?.why !== shown(s.why)) s.told = { why: shown(s.why), at };
    this.sink.publish(
      open.map(([id, s]) => ({
        id: id.slice(0, 64),
        what: s.what.slice(0, 120),
        why: shown(s.why),
        since: s.since,
      })),
    );
  }
}
