// The PC's side of the sandbox's flight recorder: asks it over TCP what it sees (no mapped folder involved), and notes
// beside that what this PC sees by itself (its own read of each mapped folder, the VM's CPU time, its helper's slow
// rounds) in <storage>\logs\host-flight-<data>.log. Everything the sandbox answers is hostile: size cap, zod, plainText.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { plainText } from '../../core/util/index.js';
import { RecorderEndpointSchema, RunDir, type RecorderEndpoint } from '../../shared/channel/index.js';
import { readGuestValidAsync } from '../../shared/io/index.js';
import { isSandboxAddress } from '../channel/attach.js';
import { HostLog } from './host-log.js';
import type { VmProcess } from './host-memory.js';

const CALM_MS = 10_000;
/** After a missed answer: this often for the first minute, so the time it stopped is known closely. */
const MISSED_MS = 1_000;
const MISSED_FOR_MS = 60_000;
const CONNECT_MS = 3_000;
const ANSWER_MS = 5_000;
const MAX_ANSWER_BYTES = 512 * 1024;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
/** A round of the helper's own work, or a read of a folder, slower than this is written down. */
const SLOW_MS = 2_000;
/** This many reads may hang at once: Node's pool for file work has four threads, and the helper needs the rest. */
const MAX_PENDING_READS = 2;
const MAX_FOLDERS = 4;

const Ms = z.number().nonnegative();
export const RecorderAnswerSchema = z.object({
  v: z.literal(1),
  launchId: z.string().max(64),
  upSeconds: Ms,
  samplerAgeMs: Ms,
  programsAgeMs: Ms,
  beats: z
    .array(z.object({ name: z.string().max(100), lastMs: Ms, pendingMs: Ms, step: z.string().max(40) }))
    .max(8),
  lines: z.array(z.object({ n: z.number().int().nonnegative(), text: z.string().max(400) })).max(300),
  snapshot: z.object({ n: z.number().int().nonnegative(), lines: z.array(z.string().max(600)).max(700) }).optional(),
});
export type RecorderAnswer = z.output<typeof RecorderAnswerSchema>;

export type RecorderReply =
  | { readonly kind: 'answer'; readonly answer: RecorderAnswer }
  /** The connection opened (the sandbox's network stack is alive) but no valid reply came. */
  | { readonly kind: 'silent' }
  | { readonly kind: 'unreachable' };

/**
 * Asks the recorder once: the token, then its status text. Only addresses `allowed` accepts are tried (on the PC: its
 * own Hyper-V network). Never rejects.
 */
export async function askRecorder(
  endpoint: RecorderEndpoint,
  allowed: (ip: string) => boolean = isSandboxAddress,
  answerMs: number = ANSWER_MS,
): Promise<RecorderReply> {
  const { port, token } = endpoint;
  if (!port || !token) return { kind: 'unreachable' };
  let silent = false;
  for (const address of (endpoint.addresses ?? []).filter(allowed)) {
    const reply = await askOne(address, port, token, answerMs);
    if (reply.kind === 'answer') return reply;
    silent ||= reply.kind === 'silent';
  }
  return { kind: silent ? 'silent' : 'unreachable' };
}

function askOne(host: string, port: number, token: string, answerMs: number): Promise<RecorderReply> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let connected = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    let timer = setTimeout(() => done(), CONNECT_MS);
    function done(): void {
      clearTimeout(timer);
      socket.destroy();
      let answer: RecorderAnswer | undefined;
      try {
        answer = RecorderAnswerSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).data;
      } catch {
        // Cut short or not JSON: no answer.
      }
      resolve(answer ? { kind: 'answer', answer } : { kind: connected ? 'silent' : 'unreachable' });
    }
    socket.once('connect', () => {
      connected = true;
      clearTimeout(timer);
      timer = setTimeout(() => done(), answerMs);
      socket.write(token + '\n');
    });
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_ANSWER_BYTES) {
        chunks.length = 0;
        done();
      } else chunks.push(chunk);
    });
    socket.once('end', () => done());
    socket.once('error', () => done());
  });
}

/** The folders the PC shares into the sandbox of this launch, from the PC's own copy of its session.json. */
const LaunchFoldersSchema = z.object({
  workspaceHost: z.string().max(4096),
  mappedProjects: z.array(z.object({ host: z.string().max(4096) })).max(512),
});

/** A small file to read in a folder: the data folder's pressure file, a repo's HEAD; else the folder is listed. */
async function readSomething(folder: string): Promise<void> {
  for (const parts of [['logs', 'memory-pressure.txt'], ['.git', 'HEAD'], ['package.json']]) {
    let file = folder;
    let plain = true;
    for (const part of parts) {
      file = path.join(file, part);
      const stat = await fs.promises.lstat(file).catch(() => null);
      // A link is never followed: the folder's content is not this PC's own.
      plain = stat !== null && !stat.isSymbolicLink();
      if (!plain) break;
    }
    if (!plain || !(await fs.promises.lstat(file)).isFile()) continue;
    const handle = await fs.promises.open(file, 'r');
    try {
      await handle.read(Buffer.alloc(64), 0, 64, 0);
    } finally {
      await handle.close();
    }
    return;
  }
  const dir = await fs.promises.opendir(folder);
  try {
    await dir.read();
  } finally {
    await dir.close();
  }
}

type State = 'none' | 'off' | 'never' | 'answering' | 'silent' | 'stopped';

export interface FlightWatchOptions {
  readonly dataPath: string;
  readonly storageRoot: string;
  /** The VM processes' CPU time now (the watcher's memory stream). */
  readonly vm?: () => readonly VmProcess[] | undefined;
  readonly allowed?: (ip: string) => boolean;
}

export function flightLogFile(storageRoot: string, dataPath: string): string {
  return path.join(storageRoot, 'logs', 'host-flight-' + path.basename(dataPath) + '.log');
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
  private launchId = '';
  private lastLine = 0;
  private snapshot = { n: 0, lines: 0 };
  private vmSeen = new Map<number, number>();
  private folders: { readonly launchId: string; readonly list: readonly string[] } | null = null;
  private readonly reads = new Map<string, number>();
  private readonly readMs = new Map<string, string>();
  private readonly rounds = new Map<string, number>();

  constructor(private readonly o: FlightWatchOptions) {
    this.log = new HostLog(flightLogFile(o.storageRoot, o.dataPath), MAX_LOG_BYTES);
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
      const endpoint = await readGuestValidAsync(RecorderEndpointSchema, new RunDir(this.o.dataPath).recorderFile);
      if (!endpoint) return;
      if (endpoint.launchId !== this.launchId) {
        this.launchId = endpoint.launchId;
        this.lastLine = 0;
        this.snapshot = { n: 0, lines: 0 };
        this.lastAnswer = '';
        this.state = 'none';
      }
      this.readFolders(await this.launchFolders(endpoint.launchId));
      if (endpoint.off !== undefined) {
        if (this.state !== 'off') this.log.line('no view from the sandbox: ' + clean(endpoint.off));
        this.state = 'off';
        return;
      }
      const reply = await askRecorder(endpoint, this.o.allowed);
      if (reply.kind === 'answer' && reply.answer.launchId === endpoint.launchId) this.answered(reply.answer);
      else this.missed(reply.kind === 'unreachable' ? 'unreachable' : 'silent');
    } catch (e) {
      this.log.line('could not look at the sandbox: ' + clean(e instanceof Error ? e.message : String(e)));
    } finally {
      this.asking = false;
    }
  }

  private answered(answer: RecorderAnswer): void {
    if (this.state !== 'answering')
      this.log.line(this.lastAnswer ? 'the sandbox answers again' : 'the sandbox answers');
    this.state = 'answering';
    this.missedAt = 0;
    this.lastAnswer = new Date().toISOString();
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
    const pending = answer.beats.filter((b) => b.pendingMs > SLOW_MS);
    if (pending.length || answer.samplerAgeMs > 2 * SLOW_MS)
      this.log.line(
        'the sandbox answers, but ' +
          [
            ...pending.map((b) => clean(b.name) + ' is pending ' + seconds(b.pendingMs) + ' in ' + clean(b.step)),
            ...(answer.samplerAgeMs > 2 * SLOW_MS
              ? ['its sampler last ran ' + seconds(answer.samplerAgeMs) + ' ago']
              : []),
          ].join(', ') +
          '; ' +
          this.pcSide(),
      );
  }

  private missed(kind: 'unreachable' | 'silent'): void {
    const next: State = kind === 'silent' ? 'silent' : this.lastAnswer ? 'stopped' : 'never';
    if (!this.missedAt) this.missedAt = Date.now();
    const what =
      next === 'silent'
        ? 'connection opened, no reply (the VM runs; its recorder did not answer)'
        : next === 'never'
          ? 'never reached (says nothing about the sandbox: firewall or network)'
          : 'no connection after earlier replies (the VM or its network stopped)';
    if (next !== this.state)
      this.log.line(what + (this.lastAnswer ? ', last answer ' + this.lastAnswer : '') + '; ' + this.pcSide());
    else if (next !== 'never') this.log.line(what + '; ' + this.pcSide());
    this.state = next;
  }

  /** What this PC sees by itself: its folders, the VM's CPU time, what the helper is doing. */
  private pcSide(): string {
    const now = Date.now();
    const folders = [...this.readMs].map(([folder, ms]) => {
      const since = this.reads.get(folder);
      return path.basename(folder) + ' ' + (since && now - since > SLOW_MS ? 'pending ' + seconds(now - since) : ms);
    });
    const vm = (this.o.vm?.() ?? []).map((p) => {
      const before = this.vmSeen.get(p.pid);
      this.vmSeen.set(p.pid, p.cpuMs);
      return (
        p.name + ' ' + p.pid + (before === undefined ? '' : ' +' + Math.round(p.cpuMs - before) + ' ms') + ' CPU'
      );
    });
    const busy = [...this.rounds].map(([name, since]) => name + ' for ' + seconds(now - since));
    return [
      folders.length ? 'PC reads: ' + folders.join(', ') : '',
      vm.length ? 'VM: ' + vm.join(', ') : 'VM CPU time not readable here',
      busy.length ? 'helper busy with ' + busy.join(', ') : '',
    ]
      .filter(Boolean)
      .join('; ');
  }

  private async launchFolders(launchId: string): Promise<readonly string[]> {
    if (this.folders?.launchId === launchId) return this.folders.list;
    const file = path.join(this.o.storageRoot, 'launches', launchId, 'session.json');
    let list: string[] = [this.o.dataPath];
    try {
      const session = LaunchFoldersSchema.parse(JSON.parse(await fs.promises.readFile(file, 'utf8')));
      list = [...new Set([...list, session.workspaceHost, ...session.mappedProjects.map((p) => p.host)])];
    } catch {
      // No launch folder to read: the data folder only.
    }
    this.folders = { launchId, list: list.slice(0, MAX_FOLDERS) };
    return this.folders.list;
  }

  /** Starts a read of each folder that has none under way; a slow or failed one is written when it ends. */
  private readFolders(folders: readonly string[]): void {
    for (const folder of folders) {
      if (this.reads.has(folder) || this.reads.size >= MAX_PENDING_READS) continue;
      const started = Date.now();
      this.reads.set(folder, started);
      void readSomething(folder)
        .then(
          () => this.readMs.set(folder, Date.now() - started + ' ms'),
          (e: NodeJS.ErrnoException) => this.readMs.set(folder, 'failed (' + (e.code ?? 'error') + ')'),
        )
        .finally(() => {
          this.reads.delete(folder);
          const took = Date.now() - started;
          if (took > SLOW_MS) this.log.line('this PC took ' + seconds(took) + ' to read ' + folder);
        });
    }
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
