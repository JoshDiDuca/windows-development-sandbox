// The PC's side of the sandbox's flight recorder: asks it over TCP what it sees (no mapped folder), and notes
// beside that what this PC sees by itself (the VM's CPU time, its helper's slow rounds) in
// <storage>\logs\host-flight-<data>.log. Everything the sandbox answers is hostile: size cap, zod, plainText.
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { plainText } from '../../core/util/index.js';
import { RecorderEndpointSchema, RunDir, type RecorderEndpoint } from '../../shared/channel/index.js';
import { readGuestValidAsync } from '../../shared/io/index.js';
import { isSandboxAddress } from '../channel/address.js';
import { KEEPS_RECORDS, NEW_RUN } from './freeze-from-log.js';
import { isSharedFolder, oneLine, ProgramChangeSchema, suspectsAt } from './freeze-record.js';
import type { FreezeRecord, ProgramChange, StuckProbe } from './freeze-record.js';
import { freezeSentence, suspectLine } from './freeze-report.js';
import { DriversAnswerSchema, saveGuestDrivers } from './guest-drivers.js';
import { HostLog } from './host-log.js';
import { RecentLines, type LineSource } from './incident-log.js';
import { OpenFreeze } from './open-freeze.js';
import { Pace } from './pace.js';
import type { VmProcess } from './host-memory.js';
import { FRESH_BEAT_S, type StopCause } from './stop-events.js';

const CALM_MS = 10_000;
/** After a missed answer: this often for the first minute, so the time it stopped is known closely. */
const MISSED_MS = 1_000;
const MISSED_FOR_MS = 60_000;
const CONNECT_MS = 3_000;
const ANSWER_MS = 5_000;
const MAX_ANSWER_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
/** A round of the helper's own work slower than this is written down. */
const SLOW_MS = 2_000;
/** A shared folder's probe pending this long counts as not answering (when the recorder takes its snapshot too). */
const STUCK_MS = 5_000;
/** Connections accepted without a reply for this long count as a freeze. */
const SILENT_MS = 15_000;
/** The programs kept in memory; ended ones leave first. */
const MAX_PROGRAMS = 2_000;
/** Suspects written into the flight log; the freeze record has them all. */
const LOGGED_SUSPECTS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Looks (a minute apart) that found the sandbox's processes running while it answered nothing: closing is quicker. */
const RUNNING_LOOKS = 2;

const NOT_SHARES = 'the sandbox still answers, its shared folders do not';

const Ms = z.number().nonnegative();
/** One odd program is left out; it must not cost the PC the whole answer. */
const Changes = z
  .array(z.unknown())
  .max(300)
  .catch([])
  .transform((list) =>
    list.flatMap((p) => {
      const change = ProgramChangeSchema.safeParse(p);
      return change.success ? [change.data] : [];
    }),
  );
export const RecorderAnswerSchema = z.object({
  v: z.literal(1),
  type: z.literal('status'),
  launchId: z.string().max(64),
  upSeconds: Ms,
  samplerAgeMs: Ms,
  programsAgeMs: Ms,
  programs: Ms,
  threads: z.record(z.string().max(40), Ms),
  /** The sandbox's own clock (UTC) when its sampler last ran. */
  tickUtc: z.string().max(20),
  /** The recorder's steady clock when it answered; starts and ends are by that clock. An older sandbox sends none. */
  clockMs: Ms.default(0),
  /** Programs that started or ended in the last 200 seconds. */
  changes: Changes,
  beats: z.array(z.object({ name: z.string().max(100), lastMs: Ms, pendingMs: Ms, step: z.string().max(40) })).max(8),
  lines: z.array(z.object({ n: z.number().int().nonnegative(), text: z.string().max(400) })).max(300),
  snapshot: z.object({ n: z.number().int().nonnegative(), lines: z.array(z.string().max(600)).max(700) }).optional(),
  /** Which list of loaded drivers it can give when asked for "drivers"; 0: none yet. An older sandbox sends nothing. */
  drivers: Ms.optional(),
});
export type RecorderAnswer = z.output<typeof RecorderAnswerSchema>;

export type RecorderReply<T = RecorderAnswer> =
  | { readonly kind: 'answer'; readonly answer: T }
  /** The connection opened (the sandbox's network stack is alive) but no valid reply came. */
  | { readonly kind: 'silent' }
  /** No connection; `why` is what this PC said about it. */
  | { readonly kind: 'unreachable'; readonly why: string };

/** What can be asked, and the shape of each answer. */
const STATUS = { type: 'status', schema: RecorderAnswerSchema } as const;
const DRIVERS = { type: 'drivers', schema: DriversAnswerSchema } as const;

interface Question<T> {
  readonly type: string;
  readonly schema: z.ZodType<T>;
}

/** Asks the recorder how the sandbox is. Never rejects. */
export function askRecorder(
  endpoint: RecorderEndpoint,
  allowed?: (ip: string) => boolean,
  answerMs?: number,
): Promise<RecorderReply> {
  return ask(STATUS, endpoint, allowed, answerMs);
}

/**
 * Asks once: one line `<version> <type> <token>`, then that type's text. Only addresses `allowed` accepts are tried
 * (on the PC: its own Hyper-V network).
 */
async function ask<T>(
  question: Question<T>,
  endpoint: RecorderEndpoint,
  allowed: (ip: string) => boolean = isSandboxAddress,
  answerMs: number = ANSWER_MS,
): Promise<RecorderReply<T>> {
  const { port, token } = endpoint;
  if (!port || !token) return { kind: 'unreachable', why: 'the sandbox named no port' };
  let silent = false;
  const why: string[] = [];
  for (const address of endpoint.addresses ?? []) {
    if (!allowed(address)) {
      why.push(address + ' is not on a Hyper-V network of this PC');
      continue;
    }
    const reply = await askOne(question, address, port, token, answerMs);
    if (reply.kind === 'answer') return reply;
    if (reply.kind === 'silent') silent = true;
    else why.push(address + ' port ' + port + ': ' + reply.why);
  }
  return silent ? { kind: 'silent' } : { kind: 'unreachable', why: why.join(', ') || 'the sandbox named no address' };
}

function askOne<T>(
  question: Question<T>,
  host: string,
  port: number,
  token: string,
  answerMs: number,
): Promise<RecorderReply<T>> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let connected = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    let timer = setTimeout(() => done(), CONNECT_MS);
    function done(why = 'no reply in ' + seconds(CONNECT_MS)): void {
      clearTimeout(timer);
      socket.destroy();
      let answer: T | undefined;
      try {
        answer = question.schema.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).data;
      } catch {
        // Cut short or not JSON: no answer.
      }
      if (answer) resolve({ kind: 'answer', answer });
      else resolve(connected ? { kind: 'silent' } : { kind: 'unreachable', why });
    }
    socket.once('connect', () => {
      connected = true;
      clearTimeout(timer);
      timer = setTimeout(() => done(), answerMs);
      socket.write('1 ' + question.type + ' ' + token + '\n');
    });
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_ANSWER_BYTES) {
        chunks.length = 0;
        done();
      } else chunks.push(chunk);
    });
    socket.once('end', () => done());
    socket.once('error', (e: NodeJS.ErrnoException) => done(e.code ?? e.message));
  });
}

type State = 'none' | 'off' | 'never' | 'answering' | 'silent' | 'stopped';

export interface FlightWatchOptions {
  readonly dataPath: string;
  readonly storageRoot: string;
  /** The VM processes' CPU time now (the watcher's memory stream). */
  readonly vm?: () => readonly VmProcess[] | undefined;
  readonly allowed?: (ip: string) => boolean;
  /** Test seams: the sandbox's answers, the time of day, and the steady clock that durations come from. */
  readonly ask?: typeof askRecorder;
  readonly now?: () => number;
  readonly clock?: () => number;
}

/** How the sandbox ended, as the helper found out. */
export interface SandboxEnd {
  /** What ended it; null: nothing went wrong. */
  readonly cause: StopCause | null;
  /** `sandbox stop`, a restart, or it shut itself down. */
  readonly orderly: boolean;
  /** How old its last heartbeat was when it last answered; null: none from this run. */
  readonly beatAgeMs: number | null;
}

const CRASHES: readonly StopCause['kind'][] = ['crash', 'memory', 'sandboxCrash', 'gpu', 'hyperv'];

/**
 * Whether it ended by itself. When Windows logged nothing only its heartbeat tells: a sandbox that still beat when it
 * went looks exactly like a closed window, and counts as one.
 */
function endedByItself({ cause, orderly, beatAgeMs }: SandboxEnd): boolean {
  if (orderly || !cause) return false;
  if (CRASHES.includes(cause.kind)) return true;
  const unexplained = cause.kind === 'hung' || cause.kind === 'vanished';
  return unexplained && beatAgeMs !== null && beatAgeMs > FRESH_BEAT_S * 1000;
}

/**
 * What a flight log says about this run (since the helper last started watching), for the crash report: the last
 * time the sandbox answered while its shared folders did not, the last verdict, and the last suspects.
 */
export function flightVerdict(log: string): string[] {
  const lines = log.split(/\r?\n/);
  const starts = lines.map((l, i) => (l.includes(NEW_RUN) ? i : 0));
  const run = lines.slice(Math.max(0, ...starts));
  const verdicts = run.filter((l) => l.includes(' VERDICT: '));
  const shares = verdicts.filter((l) => l.includes(NOT_SHARES)).at(-1);
  const last = verdicts.at(-1);
  const suspects = run.filter((l) => l.includes(' SUSPECTS: ')).at(-1);
  return [...new Set([shares, last, suspects].filter((l): l is string => l !== undefined))];
}

export function flightLogFile(storageRoot: string, dataPath: string): string {
  return path.join(storageRoot, 'logs', 'host-flight-' + path.basename(dataPath) + '.log');
}

/** Every program start and end the sandbox told of. */
export function programLogFile(storageRoot: string, dataPath: string): string {
  return path.join(storageRoot, 'logs', 'host-programs-' + path.basename(dataPath) + '.log');
}

/** The probes pending longer than `ms`, each with its own start. */
function pendingProbes(answer: RecorderAnswer, ms: number): StuckProbe[] {
  return answer.beats
    .filter((b) => b.pendingMs > ms)
    .map((b) => ({ name: b.name, sinceMs: answer.clockMs - Math.min(DAY_MS, b.pendingMs) }));
}

const foldersOf = (probes: readonly StuckProbe[]): StuckProbe[] => probes.filter((p) => isSharedFolder(p.name));

export class FlightWatch {
  private readonly log: HostLog;
  private timer: NodeJS.Timeout | null = null;
  private due = 0;
  private asking = false;
  private stopped = false;
  private state: State = 'none';
  private lastAnswer = '';
  private missedAt: number | null = null;
  private readonly missPace = new Pace();
  private readonly stuckPace = new Pace();
  /** Verdicts due whatever the sandbox calls its probes: only these take this PC's own room in a freeze's log. */
  private readonly verdictPace = new Pace();
  private readonly recent = new RecentLines();
  private reading: Promise<void> | null = null;
  private launchId = '';
  private lastLine = 0;
  /** The list of drivers this PC has, by the sandbox's number for it. */
  private drivers = 0;
  private snapshot = { n: 0, lines: 0 };
  /** Each VM process's CPU time, and when it last changed. */
  private readonly vmSeen = new Map<number, { readonly cpuMs: number; readonly movedAt: number }>();
  /** Kept while it answers: the file it came from is the sandbox's, so it is read only when needed. */
  private endpoint: RecorderEndpoint | null = null;
  private readonly rounds = new Map<string, number>();
  private readonly programLog: HostLog;
  private readonly programs = new Map<number, ProgramChange>();
  private freeze: OpenFreeze | null = null;
  private told = '';
  /** The last answer, by this PC's steady clock and by the recorder's. */
  private answeredAt = 0;
  private answeredMark = 0;
  /** How often this PC saw the sandbox run since it stopped answering. */
  private runningLooks = 0;

  constructor(private readonly o: FlightWatchOptions) {
    this.log = new HostLog(flightLogFile(o.storageRoot, o.dataPath), MAX_LOG_BYTES);
    this.programLog = new HostLog(programLogFile(o.storageRoot, o.dataPath), MAX_LOG_BYTES);
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** For every duration: the time of day can be set, and Windows does so by itself. */
  private clock(): number {
    return this.o.clock?.() ?? performance.now();
  }

  /** One line for the flight log and, while something is stopped, for that freeze's own log. */
  private note(text: string, source: LineSource = 'pc'): void {
    const now = this.now();
    this.log.line(text, new Date(now));
    this.recent.add([text], now, this.clock(), 'flight');
    this.freeze?.log.add([text], now, source);
  }

  start(): void {
    this.note(NEW_RUN + ' this sandbox' + KEEPS_RECORDS);
    this.schedule(MISSED_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.freeze?.leave(this.clock());
    this.note('the PC helper stopped watching (no lines after this say nothing about the sandbox)');
    this.log.flush();
  }

  /** Runs one round of the helper's own work and writes it down when it was slow. */
  async round<T>(name: string, work: () => T | Promise<T>): Promise<T> {
    const started = this.clock();
    this.rounds.set(name, started);
    try {
      return await work();
    } finally {
      this.rounds.delete(name);
      const took = this.clock() - started;
      const from = new Date(this.now() - took).toISOString();
      if (took > SLOW_MS) this.note('PC helper: ' + name + ' took ' + seconds(took) + ' (from ' + from + ')');
    }
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.due = this.clock() + ms;
    this.timer = setTimeout(() => {
      const late = this.clock() - this.due;
      if (late > SLOW_MS) this.note('the PC helper itself was held up ' + seconds(late));
      void this.ask().finally(() => {
        const missing = this.missedAt !== null && this.clock() - this.missedAt < MISSED_FOR_MS;
        this.schedule(missing ? MISSED_MS : CALM_MS);
      });
    }, ms);
    this.timer.unref();
  }

  /** One look: the sandbox's answer and this PC's own observations. One at a time; never rejects. */
  async ask(): Promise<void> {
    if (this.asking) return;
    this.asking = true;
    try {
      this.noteVm();
      if (!this.endpoint) await this.refresh();
      const endpoint = this.endpoint;
      if (!endpoint) return;
      if (endpoint.launchId !== this.launchId) {
        this.launchId = endpoint.launchId;
        this.lastLine = 0;
        this.drivers = 0;
        this.snapshot = { n: 0, lines: 0 };
        this.lastAnswer = '';
        this.state = 'none';
        this.programs.clear();
        this.freeze = null;
        this.missPace.reset();
        this.stuckPace.reset();
        this.verdictPace.reset();
      }
      if (endpoint.off !== undefined) {
        if (this.state !== 'off') this.note('no view from the sandbox: ' + clean(endpoint.off));
        this.state = 'off';
        return;
      }
      const reply = await (this.o.ask ?? askRecorder)(endpoint, this.o.allowed);
      const ok = reply.kind === 'answer' && reply.answer.launchId === endpoint.launchId;
      if (ok) {
        this.answered(reply.answer);
        const { drivers } = reply.answer;
        if (drivers && drivers !== this.drivers) await this.learnDrivers(endpoint, drivers);
      } else {
        if (reply.kind === 'unreachable') this.missed('unreachable', reply.why);
        else this.missed('silent');
        // A new sandbox publishes a new port. Never waited for: the file is in a folder the sandbox may be holding.
        void this.refresh();
      }
    } catch (e) {
      this.note('could not look at the sandbox: ' + clean(e instanceof Error ? e.message : String(e)));
    } finally {
      this.asking = false;
    }
  }

  /** Keeps the sandbox's list of loaded drivers, for the day it blue-screens. */
  private async learnDrivers(endpoint: RecorderEndpoint, number: number): Promise<void> {
    const reply = await ask(DRIVERS, endpoint, this.o.allowed);
    if (reply.kind !== 'answer' || reply.answer.launchId !== endpoint.launchId) return;
    saveGuestDrivers(this.o.storageRoot, this.o.dataPath, reply.answer);
    this.drivers = number;
  }

  /** Reads run\\recorder.json again, one read at a time; an unreadable file keeps what was known. */
  private refresh(): Promise<void> {
    this.reading ??= readGuestValidAsync(RecorderEndpointSchema, new RunDir(this.o.dataPath).recorderFile)
      .then((found) => {
        this.endpoint = found ?? this.endpoint;
      })
      .finally(() => (this.reading = null));
    return this.reading;
  }

  private answered(answer: RecorderAnswer): void {
    if (this.state !== 'answering') this.note(this.lastAnswer ? 'the sandbox answers again' : 'the sandbox answers');
    this.state = 'answering';
    this.missedAt = null;
    this.runningLooks = 0;
    this.missPace.reset();
    this.lastAnswer = new Date(this.now()).toISOString();
    this.answeredAt = this.clock();
    this.answeredMark = answer.clockMs;
    // Before this answer's lines: they tell of the freeze, and the freeze's log begins with what came before them.
    const folders = foldersOf(pendingProbes(answer, STUCK_MS));
    if (this.freeze) this.freeze.learn(answer.changes, []);
    else if (folders.length) this.freeze = this.openShares(answer, folders);
    if (folders.length) this.freeze?.learn([], pendingProbes(answer, SLOW_MS));
    this.notePrograms(answer.changes);
    for (const line of answer.lines) {
      if (line.n <= this.lastLine) continue;
      this.lastLine = line.n;
      this.note('sandbox ' + clean(line.text), 'sandbox');
    }
    if (answer.snapshot) {
      if (answer.snapshot.n !== this.snapshot.n) this.snapshot = { n: answer.snapshot.n, lines: 0 };
      for (const line of answer.snapshot.lines.slice(this.snapshot.lines))
        this.note('snapshot ' + clean(line), 'sandbox');
      this.snapshot.lines = Math.max(this.snapshot.lines, answer.snapshot.lines.length);
    }
    this.judge(answer);
  }

  /** Says it in plain words when something inside does not answer. */
  private judge(answer: RecorderAnswer): void {
    const pending = answer.beats.filter((b) => b.pendingMs > SLOW_MS);
    const late = answer.samplerAgeMs > 2 * SLOW_MS;
    const clock = this.clock();
    if (this.freeze && !foldersOf(pendingProbes(answer, SLOW_MS)).length) {
      const lasted = seconds(this.freeze.lasted(clock));
      this.note('the sandbox and its shared folders answer again, ' + lasted + ' after they stopped');
      this.freeze.save(clock, { how: 'again' });
      this.freeze = null;
      this.verdictPace.reset();
    }
    if (!pending.length && !late) {
      this.stuckPace.reset();
      return;
    }
    const shares = foldersOf(pendingProbes(answer, STUCK_MS)).length > 0;
    this.tellFreeze();
    // How long and how many change every time; what is stuck, and where, only when something happens.
    const state = [shares, late, ...pending.map((b) => b.name + ' in ' + b.step)].join('; ');
    const own = shares && this.verdictPace.due('shares', clock);
    if (!this.stuckPace.due(state, clock) && !own) return;
    const threads = Object.entries(answer.threads)
      .sort((x, y) => y[1] - x[1])
      .slice(0, 6)
      .map(([why, count]) => why + ' ' + count);
    this.note(
      (shares ? 'VERDICT: ' + NOT_SHARES : 'the sandbox still answers, but something in it is slow') +
        ': ' +
        clean(
          [
            ...pending.map((b) => b.name + ' pending ' + seconds(b.pendingMs) + ' in ' + b.step),
            'its clock last ticked ' +
              answer.tickUtc +
              ' UTC' +
              (late ? ' (' + seconds(answer.samplerAgeMs) + ' ago)' : ''),
            answer.programs + ' programs',
            'threads: ' + threads.join(', '),
          ].join('; '),
        ) +
        '; ' +
        this.pcSide(),
      // The sandbox names the probes and steps: a new name each time must not fill this PC's room.
      own ? 'pc' : 'sandbox',
    );
  }

  /** Each start and end once, in a log of its own: many programs must not push the freezes out of the flight log. */
  private notePrograms(changes: readonly ProgramChange[]): void {
    const lines: string[] = [];
    for (const p of changes) {
      const known = this.programs.get(p.n);
      this.programs.set(p.n, p);
      const who = p.pid + ' ' + oneLine(p.name);
      const length = p.characters < 0 ? 'length not read' : p.characters + ' characters';
      if (!known || (known.characters < 0 && p.characters >= 0))
        lines.push(
          ['+', p.startedUtc, who, 'by', p.parent, oneLine(p.parentName), '[' + length + ']', oneLine(p.text)].join(
            ' ',
          ),
        );
      if (p.endedUtc !== undefined && known?.endedUtc === undefined)
        lines.push('- ' + p.endedUtc + ' ' + who + (p.exitCode === undefined ? '' : ' exit ' + p.exitCode));
    }
    const now = this.now();
    this.programLog.lines(lines, new Date(now));
    this.recent.add(lines, now, this.clock(), 'programs');
    this.freeze?.log.add(lines, now, 'sandbox');
    for (const endedOnly of [true, false])
      for (const [n, p] of this.programs) {
        if (this.programs.size <= MAX_PROGRAMS) return;
        if (!endedOnly || p.endedUtc !== undefined) this.programs.delete(n);
      }
  }

  /** The folders stopped when the first of them got stuck; what hangs beside them can have hung for long before. */
  private openShares(answer: RecorderAnswer, folders: readonly StuckProbe[]): OpenFreeze {
    const markMs = Math.min(...folders.map((f) => f.sinceMs));
    const programs = new Map([...this.programs, ...answer.changes.map((p) => [p.n, p] as const)]);
    return this.openFreeze('shares', answer.clockMs - markMs, markMs, folders, programs.values());
  }

  /** `agoMs`: how long ago it began; `markMs`: when, by the recorder's own clock. */
  private openFreeze(
    kind: FreezeRecord['kind'],
    agoMs: number,
    markMs: number,
    folders: readonly StuckProbe[],
    programs: Iterable<ProgramChange>,
  ): OpenFreeze {
    this.told = '';
    return OpenFreeze.begin({
      storageRoot: this.o.storageRoot,
      data: path.basename(this.o.dataPath),
      launchId: this.launchId,
      kind,
      now: this.now(),
      clock: this.clock(),
      agoMs,
      markMs,
      folders,
      programs,
      before: this.recent.text(),
    });
  }

  /** It stopped answering altogether, since its last answer. A helper that never got one goes on with the record. */
  private openSilence(kind: 'silent' | 'stopped'): void {
    if (this.freeze) return;
    const { storageRoot, dataPath } = this.o;
    const clock = this.clock();
    this.freeze = this.lastAnswer
      ? this.openFreeze(kind, clock - this.answeredAt, this.answeredMark, [], this.programs.values())
      : OpenFreeze.resume(storageRoot, path.basename(dataPath), this.launchId, clock, this.recent.text());
    this.tellFreeze();
  }

  /** Names the suspects of this freeze when they are news, and keeps its record up to date. */
  private tellFreeze(): void {
    if (!this.freeze) return;
    const lines = this.suspects(this.freeze.now);
    if (lines.join('\n') !== this.told) for (const line of lines) this.note(line, 'sandbox');
    this.told = lines.join('\n');
    this.freeze.save(this.clock());
  }

  /** The helper just saw the sandbox's processes run: when it has been out of reach for a minute, that is a freeze. */
  running(): void {
    if (this.state === 'stopped' && ++this.runningLooks >= RUNNING_LOOKS) this.openSilence('stopped');
  }

  /** How long ago the sandbox last answered; null: never. */
  sinceAnswerMs(): number | null {
    return this.lastAnswer ? this.clock() - this.answeredAt : null;
  }

  /** The sandbox is gone. A freeze that lasted until then has its end; an end that nobody asked for is one itself. */
  ended(end: SandboxEnd): void {
    if (!this.lastAnswer || endedByItself(end)) this.openSilence('stopped');
    this.freeze?.save(this.clock(), {
      how: end.orderly ? 'closed' : 'stopped',
      ...(end.cause ? { cause: end.cause.text } : {}),
    });
    this.freeze = null;
  }

  private suspects(record: Pick<FreezeRecord, 'suspects'>): string[] {
    return [
      'SUSPECTS: ' + freezeSentence(record),
      ...record.suspects.slice(0, LOGGED_SUSPECTS).map((s, i) => 'suspect ' + (i + 1) + ': ' + suspectLine(s, [])),
    ];
  }

  private missed(kind: 'unreachable' | 'silent', why = ''): void {
    const next: State = kind === 'silent' ? 'silent' : this.lastAnswer ? 'stopped' : 'never';
    const clock = this.clock();
    this.missedAt ??= clock;
    if (kind === 'silent' && clock - this.missedAt >= SILENT_MS) this.openSilence(kind);
    // A closed window looks the same, so this alone is no freeze yet (running, ended); the crash report has the line.
    if (next === 'stopped' && this.state !== 'stopped' && !this.freeze)
      for (const line of this.suspects(suspectsAt(this.programs.values(), this.answeredMark)))
        this.note(line, 'sandbox');
    this.state = next;
    if (this.freeze) this.freeze.save(clock);
    if (!this.missPace.due(next === 'never' ? next + why : next, clock)) return;
    const what =
      next === 'never'
        ? 'never reached (says nothing about the sandbox): ' + clean(why)
        : 'the sandbox does not answer at all ' +
          (next === 'silent'
            ? '(connection opened, no reply: the VM runs; its recorder did not answer)'
            : '(no connection after earlier replies: the VM or its network stopped; ' + clean(why) + ')');
    this.note(
      'VERDICT: ' +
        what +
        (this.lastAnswer ? ', last answer ' + this.lastAnswer : '') +
        this.frozenSince() +
        '; ' +
        this.pcSide(),
    );
  }

  private frozenSince(): string {
    const record = this.freeze?.now;
    return record?.kind === 'shares' ? ', its shared folders had stopped at ' + record.at : '';
  }

  private noteVm(): void {
    for (const p of this.o.vm?.() ?? []) {
      if (this.vmSeen.get(p.pid)?.cpuMs !== p.cpuMs) this.vmSeen.set(p.pid, { cpuMs: p.cpuMs, movedAt: this.clock() });
    }
  }

  /** What this PC sees by itself: the VM's CPU time and what the helper is doing. */
  private pcSide(): string {
    const now = this.clock();
    const vm = (this.o.vm?.() ?? []).map((p) => {
      const still = now - (this.vmSeen.get(p.pid)?.movedAt ?? now);
      return p.name + ' ' + p.pid + ' CPU ' + seconds(p.cpuMs) + ', unchanged for ' + seconds(still);
    });
    const busy = [...this.rounds].map(([name, since]) => name + ' for ' + seconds(now - since));
    return [
      vm.length ? 'VM: ' + vm.join('; ') : 'VM CPU time not readable here',
      busy.length ? 'helper busy with ' + busy.join(', ') : '',
    ]
      .filter(Boolean)
      .join('; ');
  }
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(ms < 10_000 ? 1 : 0) + ' s';
}

function clean(text: string): string {
  return plainText(text)
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 600);
}
