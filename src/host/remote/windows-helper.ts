// The web server's line to Windows (docs/design/remote-access.md): one long-running `HostTools web-helper` that tells
// which Windows account is at the other end of a loopback TCP connection, so the owner's and web users' cookies only
// work from the account that signed in. Lines are tab-separated (WebHelper.cs); everything it prints is checked here.
// Tests use a fake WindowsHelper.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import { hostToolsExe } from '../native.js';

/** A Windows account as the helper names it. */
export interface WindowsAccount {
  readonly sid: string;
  /** DOMAIN\name. */
  readonly user: string;
}

/** The two ends of a loopback TCP connection, our server's end being `local`. */
export interface Connection {
  readonly localAddress: string;
  readonly localPort: number;
  readonly remoteAddress: string;
  readonly remotePort: number;
}

/**
 * What the helper said about a connection. `none`: it answered and there is no account (a service, it changed while
 * checking). `unavailable`: no answer (the helper is busy, too slow or gone), which says nothing about who is there:
 * a flood of requests can make others' lookups unavailable, so it must never count as "another account".
 */
export type PeerAnswer =
  | { readonly kind: 'account'; readonly account: WindowsAccount }
  | { readonly kind: 'none' }
  | { readonly kind: 'unavailable' };

export interface WindowsHelper {
  /** The Windows user of the process at the other end. */
  peer(c: Connection): Promise<PeerAnswer>;
  /** Problems worth a log line. */
  onProblem(listener: (text: string) => void): void;
  stop(): void;
}

const SID = /^S-1-[0-9-]{1,180}$/;
/** Most requests waiting for the helper at once; more are answered "unknown" (a flood cannot pile up). */
const MAX_WAITING = 64;
const REQUEST_TIMEOUT_MS = 5000;
const UNAVAILABLE: PeerAnswer = { kind: 'unavailable' };

export type HelperLine =
  | { readonly kind: 'peer'; readonly id: string; readonly account: WindowsAccount | null }
  | { readonly kind: 'problem'; readonly text: string };

const clip = (text: string): string =>
  [...text]
    .filter((c) => c >= ' ' && c !== '\u007f')
    .join('')
    .slice(0, 200);

/** One line from the helper, or null when it is not one of its lines. */
export function parseHelperLine(line: string): HelperLine | null {
  const f = line.split('\t');
  if (f[0] === 'peer' && /^\d{1,9}$/.test(f[1] ?? '')) {
    const ok = f[2] === 'ok' && SID.test(f[3] ?? '') && (f[4] ?? '').length > 0;
    return { kind: 'peer', id: f[1], account: ok ? { sid: f[3], user: clip(f[4]) } : null };
  }
  if (f[0] === 'error') return { kind: 'problem', text: clip(f.slice(1).join(' ')) };
  return null;
}

/** The account of an answer, or null when there is none to name. */
export function accountOf(answer: PeerAnswer): WindowsAccount | null {
  return answer.kind === 'account' ? answer.account : null;
}

/** The real helper process. */
export class HostToolsHelper implements WindowsHelper {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting = new Map<string, (answer: PeerAnswer) => void>();
  private next = 1;
  private problem: (text: string) => void = () => undefined;

  private constructor(exe: string) {
    this.child = spawn(exe, ['web-helper', '--server-pid', String(process.pid)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.resume();
    this.child.on('error', () => this.failAll());
    this.child.on('exit', () => this.failAll());
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => this.receive(line));
  }

  /** Starts it (null when HostTools cannot be built here). */
  static start(storageRoot: string): HostToolsHelper | null {
    const exe = hostToolsExe(storageRoot);
    return exe ? new HostToolsHelper(exe) : null;
  }

  private failAll(): void {
    for (const resolve of this.waiting.values()) resolve(UNAVAILABLE);
    this.waiting.clear();
  }

  private receive(line: string): void {
    const parsed = parseHelperLine(line);
    if (!parsed) return;
    if (parsed.kind === 'problem') return this.problem(parsed.text);
    const resolve = this.waiting.get(parsed.id);
    this.waiting.delete(parsed.id);
    resolve?.(parsed.account ? { kind: 'account', account: parsed.account } : { kind: 'none' });
  }

  private send(fields: readonly string[]): void {
    if (this.child.stdin.writable) this.child.stdin.write(fields.join('\t') + '\n');
  }

  private ask(fields: readonly string[]): Promise<PeerAnswer> {
    if (this.waiting.size >= MAX_WAITING || fields.some((f) => /[\t\r\n]/.test(f))) return Promise.resolve(UNAVAILABLE);
    const id = String(this.next++);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve(UNAVAILABLE);
      }, REQUEST_TIMEOUT_MS);
      this.waiting.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.send([fields[0], id, ...fields.slice(1)]);
    });
  }

  peer(c: Connection): Promise<PeerAnswer> {
    return this.ask(['peer', c.localAddress, String(c.localPort), c.remoteAddress, String(c.remotePort)]);
  }

  onProblem(listener: (text: string) => void): void {
    this.problem = listener;
  }

  stop(): void {
    this.child.stdin.end();
    this.failAll();
  }
}
