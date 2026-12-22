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
import { oneLine, ProgramChangeSchema, saveFreeze, suspectsAt } from './freeze-record.js';
import type { FreezeRecord, ProgramChange } from './freeze-record.js';
import { freezeSentence, suspectLine } from './freeze-report.js';
import { HostLog } from './host-log.js';
import type { VmProcess } from './host-memory.js';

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
  /** The sandbox's own clock when it answered: program times are by that clock. */
  utc: z.iso.datetime(),
  /** Programs that started or ended in the last two minutes. */
  changes: Changes,
  beats: z.array(z.object({ name: z.string().max(100), lastMs: Ms, pendingMs: Ms, step: z.string().max(40) })).max(8),
  lines: z.array(z.object({ n: z.number().int().nonnegative(), text: z.string().max(400) })).max(300),
  snapshot: z.object({ n: z.number().int().nonnegative(), lines: z.array(z.string().max(600)).max(700) }).optional(),
});
export type RecorderAnswer = z.output<typeof RecorderAnswerSchema>;

export type RecorderReply =
  | { readonly kind: 'answer'; readonly answer: RecorderAnswer }
  /** The connection opened (the sandbox's network stack is alive) but no valid reply came. */
  | { readonly kind: 'silent' }
  /** No connection; `why` is what this PC said about it. */
  | { readonly kind: 'unreachable'; readonly why: string };

/**
 * Asks the recorder once: one line `<version> <type> <token>`, then that type's text. Only addresses `allowed`
 * accepts are tried (on the PC: its own Hyper-V network). Never rejects.
 */
export async function askRecorder(
  endpoint: RecorderEndpoint,
  allowed: (ip: string) => boolean = isSandboxAddress,
  answerMs: number = ANSWER_MS,
): Promise<RecorderReply> {
  const { port, token } = endpoint;
  if (!port || !token) return { kind: 'unreachable', why: 'the sandbox named no port' };
  let silent = false;
  const why: string[] = [];
  for (const address of endpoint.addresses ?? []) {
    if (!allowed(address)) {
      why.push(address + ' is not on a Hyper-V network of this PC');
      continue;
    }
    const reply = await askOne(address, port, token, answerMs);
    if (reply.kind === 'answer') return reply;
    if (reply.kind === 'silent') silent = true;
    else why.push(address + ' port ' + port + ': ' + reply.why);
  }
  return silent ? { kind: 'silent' } : { kind: 'unreachable', why: why.join(', ') || 'the sandbox named no address' };
}

function askOne(host: string, port: number, token: string, answerMs: number): Promise<RecorderReply> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let connected = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    let timer = setTimeout(() => done(), CONNECT_MS);
    function done(why = 'no reply in ' + seconds(CONNECT_MS)): void {
      clearTimeout(timer);
      socket.destroy();
      let answer: RecorderAnswer | undefined;
      try {
        answer = RecorderAnswerSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).data;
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
      socket.write('1 status ' + token + '\n');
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
}

/**
 * What a flight log says about this run (since the helper last started watching), for the crash report: the last
 * time the sandbox answered while its shared folders did not, the last verdict, and the last suspects.
 */
export function flightVerdict(log: string): string[] {
  const lines = log.split(/\r?\n/);
  const starts = lines.map((l, i) => (l.includes('the PC helper started watching') ? i : 0));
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

interface Freeze {
  readonly kind: FreezeRecord['kind'];
  /** When it began, by this PC's clock and by the sandbox's. */
  readonly at: number;
  readonly inside: number;
  saved: string;
  told: string;
}

export class FlightWatch {
  private readonly log: HostLog;
  private timer: NodeJS.Timeout | null = null;
  private due = 0;
  private asking = false;
  private stopped = false;
  private state: State = 'none';
  private lastAnswer = '';
  private missedAt = 0;
  private missLine = 0;
  private missWhy = '';
  private reading: Promise<void> | null = null;
  private launchId = '';
  private lastLine = 0;
  private snapshot = { n: 0, lines: 0 };
  /** Each VM process's CPU time, and when it last changed. */
  private readonly vmSeen = new Map<number, { readonly cpuMs: number; readonly movedAt: number }>();
  /** Kept while it answers: the file it came from is the sandbox's, so it is read only when needed. */
  private endpoint: RecorderEndpoint | null = null;
  private readonly rounds = new Map<string, number>();
  private readonly programLog: HostLog;
  private readonly programs = new Map<number, ProgramChange>();
  private freeze: Freeze | null = null;
  /** The sandbox's clock at its last answer. */
  private lastInside = 0;

  constructor(private readonly o: FlightWatchOptions) {
    this.log = new HostLog(flightLogFile(o.storageRoot, o.dataPath), MAX_LOG_BYTES);
    this.programLog = new HostLog(programLogFile(o.storageRoot, o.dataPath), MAX_LOG_BYTES);
  }

  start(): void {
    this.log.line('the PC helper started watching this sandbox');
    this.schedule(MISSED_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.log.line('the PC helper stopped watching (no lines after this say nothing about the sandbox)');
    this.log.flush();
  }

  /** Runs one round of the helper's own work and writes it down when it was slow. */
  async round<T>(name: string, work: () => T | Promise<T>): Promise<T> {
    const started = Date.now();
    this.rounds.set(name, started);
    try {
      return await work();
    } finally {
      this.rounds.delete(name);
      const took = Date.now() - started;
      if (took > SLOW_MS)
        this.log.line(
          'PC helper: ' + name + ' took ' + seconds(took) + ' (from ' + new Date(started).toISOString() + ')',
        );
    }
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.due = Date.now() + ms;
    this.timer = setTimeout(() => {
      const late = Date.now() - this.due;
      if (late > SLOW_MS) this.log.line('the PC helper itself was held up ' + seconds(late));
      void this.ask().finally(() => {
        const missing = this.missedAt > 0 && Date.now() - this.missedAt < MISSED_FOR_MS;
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
        this.snapshot = { n: 0, lines: 0 };
        this.lastAnswer = '';
        this.state = 'none';
        this.programs.clear();
        this.freeze = null;
      }
      if (endpoint.off !== undefined) {
        if (this.state !== 'off') this.log.line('no view from the sandbox: ' + clean(endpoint.off));
        this.state = 'off';
        return;
      }
      const reply = await askRecorder(endpoint, this.o.allowed);
      const ok = reply.kind === 'answer' && reply.answer.launchId === endpoint.launchId;
      if (ok) this.answered(reply.answer);
      else {
        if (reply.kind === 'unreachable') this.missed('unreachable', reply.why);
        else this.missed('silent');
        // A new sandbox publishes a new port. Never waited for: the file is in a folder the sandbox may be holding.
        void this.refresh();
      }
    } catch (e) {
      this.log.line('could not look at the sandbox: ' + clean(e instanceof Error ? e.message : String(e)));
    } finally {
      this.asking = false;
    }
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
    if (this.state !== 'answering')
      this.log.line(this.lastAnswer ? 'the sandbox answers again' : 'the sandbox answers');
    this.state = 'answering';
    this.missedAt = 0;
    this.lastAnswer = new Date().toISOString();
    this.lastInside = Date.parse(answer.utc);
    this.notePrograms(answer.changes);
    for (const line of answer.lines) {
      if (line.n <= this.lastLine) continue;
      this.lastLine = line.n;
      this.log.line('sandbox ' + clean(line.text));
    }
    if (answer.snapshot) {
      if (answer.snapshot.n !== this.snapshot.n) this.snapshot = { n: answer.snapshot.n, lines: 0 };
      for (const line of answer.snapshot.lines.slice(this.snapshot.lines)) this.log.line('snapshot ' + clean(line));
      this.snapshot.lines = Math.max(this.snapshot.lines, answer.snapshot.lines.length);
    }
    this.judge(answer);
  }

  /** Says it in plain words when something inside does not answer. */
  private judge(answer: RecorderAnswer): void {
    const pending = answer.beats.filter((b) => b.pendingMs > SLOW_MS);
    const late = answer.samplerAgeMs > 2 * SLOW_MS;
    if (!pending.length) this.freeze = null;
    if (!pending.length && !late) return;
    const shares = pending.some(
      (b) => b.pendingMs > STUCK_MS && (b.name === 'data folder' || b.name.startsWith('folder ')),
    );
    const threads = Object.entries(answer.threads)
      .sort((x, y) => y[1] - x[1])
      .slice(0, 6)
      .map(([why, count]) => why + ' ' + count);
    this.log.line(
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
    );
    if (!shares) return;
    const agoMs = Math.min(DAY_MS, Math.max(...pending.map((b) => b.pendingMs)));
    const stuck = pending.map((b) => b.name);
    this.noteFreeze('shares', Date.now() - agoMs, stuck);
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
    this.programLog.lines(lines);
    for (const endedOnly of [true, false])
      for (const [n, p] of this.programs) {
        if (this.programs.size <= MAX_PROGRAMS) return;
        if (!endedOnly || p.endedUtc !== undefined) this.programs.delete(n);
      }
  }

  /** Keeps the record of this freeze up to date and names its suspects; `at`: when it began, by this PC's clock. */
  private noteFreeze(kind: Freeze['kind'], at: number, stuck: readonly string[]): void {
    // The two clocks differ: the last answer is the moment both are known for.
    this.freeze ??= { kind, at, inside: this.lastInside - (Date.parse(this.lastAnswer) - at), saved: '', told: '' };
    const freeze = this.freeze;
    const record: FreezeRecord = {
      v: 1,
      at: new Date(freeze.at).toISOString(),
      data: path.basename(this.o.dataPath),
      kind: freeze.kind,
      stuck: stuck.map((s) => oneLine(s)),
      ...suspectsAt(this.programs.values(), freeze.inside),
    };
    const told = this.suspects(record);
    if (told.join('\n') !== freeze.told) {
      for (const line of told) this.log.line(line);
      freeze.told = told.join('\n');
    }
    const saved = JSON.stringify(record);
    if (saved === freeze.saved) return;
    saveFreeze(this.o.storageRoot, record);
    freeze.saved = saved;
  }

  private suspects(record: Pick<FreezeRecord, 'suspects'>): string[] {
    return [
      'SUSPECTS: ' + freezeSentence(record),
      ...record.suspects.slice(0, LOGGED_SUSPECTS).map((s, i) => 'suspect ' + (i + 1) + ': ' + suspectLine(s, [])),
    ];
  }

  private missed(kind: 'unreachable' | 'silent', why = ''): void {
    const next: State = kind === 'silent' ? 'silent' : this.lastAnswer ? 'stopped' : 'never';
    const now = Date.now();
    if (!this.missedAt) this.missedAt = now;
    // The asks come every second at first; a line that says the same is written every 10 s.
    const sameReason = why === this.missWhy;
    if (kind === 'silent' && this.lastAnswer && now - this.missedAt >= SILENT_MS && !this.freeze)
      this.noteFreeze(kind, Date.parse(this.lastAnswer), []);
    // A closed window looks the same, so this keeps no freeze record; the crash report has the line.
    if (next === 'stopped' && this.state !== 'stopped' && !this.freeze)
      for (const line of this.suspects(suspectsAt(this.programs.values(), this.lastInside))) this.log.line(line);
    if (next === this.state && ((next === 'never' && sameReason) || now - this.missLine < CALM_MS)) return;
    this.state = next;
    this.missWhy = why;
    this.missLine = now;
    const what =
      next === 'never'
        ? 'never reached (says nothing about the sandbox): ' + clean(why)
        : 'the sandbox does not answer at all ' +
          (next === 'silent'
            ? '(connection opened, no reply: the VM runs; its recorder did not answer)'
            : '(no connection after earlier replies: the VM or its network stopped; ' + clean(why) + ')');
    this.log.line(
      'VERDICT: ' + what + (this.lastAnswer ? ', last answer ' + this.lastAnswer : '') + '; ' + this.pcSide(),
    );
  }

  private noteVm(): void {
    for (const p of this.o.vm?.() ?? []) {
      if (this.vmSeen.get(p.pid)?.cpuMs !== p.cpuMs) this.vmSeen.set(p.pid, { cpuMs: p.cpuMs, movedAt: Date.now() });
    }
  }

  /** What this PC sees by itself: the VM's CPU time and what the helper is doing. */
  private pcSide(): string {
    const now = Date.now();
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
