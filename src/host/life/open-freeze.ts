// One freeze while it lasts: its record, whose suspects are fixed when it begins (later answers only add), and its log.
// A helper that starts during a freeze goes on with the record it finds. Durations come from a clock that nobody sets.
import {
  addToSuspects,
  findFreeze,
  freezeFile,
  oneLine,
  saveFreeze,
  SHORT_MS,
  suspectsAt,
  type FreezeRecord,
  type ProgramChange,
  type StuckProbe,
} from './freeze-record.js';
import { IncidentLog } from './incident-log.js';

/** The sandbox names its own probes: a hostile one gets no more than this many into the record. */
const MAX_STUCK = 16;

export interface FreezeStart {
  readonly storageRoot: string;
  readonly data: string;
  readonly launchId: string;
  readonly kind: FreezeRecord['kind'];
  /** This PC's time of day now, and its steady clock. */
  readonly now: number;
  readonly clock: number;
  /** How long ago it began. */
  readonly agoMs: number;
  /** When it began by the recorder's own clock. */
  readonly markMs: number;
  /** The folders that do not answer. */
  readonly folders: readonly StuckProbe[];
  readonly programs: Iterable<ProgramChange>;
  /** The lines from before it. */
  readonly before: string;
}

export class OpenFreeze {
  readonly log: IncidentLog;
  private saved = '';

  private constructor(
    private readonly storageRoot: string,
    private record: FreezeRecord,
    /** This PC's steady clock when it began. */
    private readonly beganAt: number,
    before: string,
  ) {
    this.log = new IncidentLog(freezeFile(storageRoot, record, 'log'), before);
  }

  /** A new freeze, or the one an earlier helper of this PC put on record. */
  static begin(s: FreezeStart): OpenFreeze {
    const known = s.folders.length ? findFreeze(s.storageRoot, s, s.folders) : undefined;
    const record = known ?? {
      v: 1,
      at: new Date(s.now - s.agoMs).toISOString(),
      data: s.data,
      launchId: s.launchId,
      markMs: s.markMs,
      kind: s.kind,
      stuck: [],
      lastedMs: 0,
      ...suspectsAt(s.programs, s.markMs),
    };
    return new OpenFreeze(s.storageRoot, record, s.clock - s.agoMs, s.before);
  }

  /** The launch's freeze that has no end on record; null: there is none. For a helper that never got an answer. */
  static resume(storageRoot: string, data: string, launchId: string, clock: number, before: string): OpenFreeze | null {
    const known = findFreeze(storageRoot, { data, launchId }, []);
    return known ? new OpenFreeze(storageRoot, known, clock - known.lastedMs, before) : null;
  }

  get now(): FreezeRecord {
    return this.record;
  }

  /** What a later answer adds. */
  learn(changes: readonly ProgramChange[], stuck: readonly StuckProbe[]): void {
    const names = new Set(this.record.stuck.map((s) => s.name));
    const more = stuck
      .map((s) => ({ name: oneLine(s.name), beforeMs: this.record.markMs - s.sinceMs }))
      .filter((s) => !names.has(s.name));
    this.record = {
      ...this.record,
      ...addToSuspects(this.record, changes),
      stuck: [...this.record.stuck, ...more].slice(0, MAX_STUCK),
    };
  }

  lasted(clock: number): number {
    return Math.max(this.record.lastedMs, clock - this.beganAt);
  }

  /** Written when something changed that matters: not for every second that it lasts. */
  save(clock: number, end?: { readonly how: NonNullable<FreezeRecord['end']>; readonly cause?: string }): void {
    if (end) this.record = { ...this.record, end: end.how, ...(end.cause ? { cause: end.cause } : {}) };
    const state = JSON.stringify([{ ...this.record, lastedMs: 0 }, this.lasted(clock) >= SHORT_MS]);
    if (state === this.saved) return;
    this.saved = state;
    this.leave(clock);
  }

  /** The helper stops while it lasts: the next one, or nobody, goes on from here. */
  leave(clock: number): void {
    this.record = { ...this.record, lastedMs: this.lasted(clock) };
    saveFreeze(this.storageRoot, this.record);
  }
}
