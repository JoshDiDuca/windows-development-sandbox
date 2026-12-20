// This PC's clipboard and "is the sandbox window in front", through one long-running `HostTools clipboard-bridge`.
// Text travels as base64 lines (helper protocol v2: every request has an id and its answer repeats it, so a late answer
// can never be taken for the next request's); nothing here logs or keeps it.
import { spawn, type ChildProcess } from 'node:child_process';
import { isWin } from '../../core/util/index.js';
import { CLIPBOARD_LINE_MAX, CLIPBOARD_MAX_BYTES, fromBase64Text, toBase64Text } from '../../shared/clipboard/index.js';
import { hostToolsExe } from '../native.js';
import { selfTestRunning } from '../test-guard.js';

export type ClipboardRead = { kind: 'text'; text: string } | { kind: 'none' } | { kind: 'tooBig' } | { kind: 'failed' };

/** Ids are 1..ID_LIMIT (the helper takes up to 10 digits). */
const ID_LIMIT = 4_000_000_000;

export interface HostClipboardPort {
  onForeground(listener: (inFront: boolean) => void): void;
  /** This PC's clipboard changed by someone's copy (not the bridge's own write). */
  onPcChanged(listener: () => void): void;
  read(): Promise<ClipboardRead>;
  write(text: string): Promise<boolean>;
  onExit(listener: () => void): void;
  stop(): void;
}

/** One answer from HostTools is waited for this long. */
const REPLY_TIMEOUT_MS = 5000;

type Call =
  | { readonly kind: 'read'; readonly done: (r: ClipboardRead) => void }
  | { readonly kind: 'write'; readonly done: (ok: boolean) => void };
type Pending = Call & { readonly timer: NodeJS.Timeout };

class HostToolsClipboard implements HostClipboardPort {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly foreground: ((inFront: boolean) => void)[] = [];
  private readonly changes: (() => void)[] = [];
  private readonly exits: (() => void)[] = [];
  private buffer = '';
  private dropping = false;
  private ended = false;

  constructor(
    private readonly child: ChildProcess,
    private readonly replyTimeoutMs: number,
  ) {
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.feed(chunk));
    child.stdin?.on('error', () => undefined);
    const ended = (): void => {
      if (this.ended) return;
      this.ended = true;
      for (const p of [...this.pending.values()]) this.finish(p, null);
      this.pending.clear();
      this.exits.forEach((l) => l());
    };
    child.on('error', ended);
    child.on('exit', ended);
  }

  onForeground(listener: (inFront: boolean) => void): void {
    this.foreground.push(listener);
  }

  onPcChanged(listener: () => void): void {
    this.changes.push(listener);
  }

  onExit(listener: () => void): void {
    this.exits.push(listener);
  }

  read(): Promise<ClipboardRead> {
    return new Promise((resolve) => {
      const id = this.reserve();
      if (!this.send('get ' + id + '\n')) return resolve({ kind: 'failed' });
      this.add(id, { kind: 'read', done: resolve });
    });
  }

  write(text: string): Promise<boolean> {
    return new Promise((resolve) => {
      const b64 = toBase64Text(text);
      if (b64 === null) return resolve(false);
      const id = this.reserve();
      if (!this.send('set ' + id + ' ' + b64 + '\n')) return resolve(false);
      this.add(id, { kind: 'write', done: resolve });
    });
  }

  stop(): void {
    try {
      this.child.stdin?.end();
    } catch {
      // Already closed.
    }
  }

  private reserve(): number {
    const id = this.nextId;
    this.nextId = id >= ID_LIMIT ? 1 : id + 1;
    return id;
  }

  private add(id: number, call: Call): void {
    const timer = setTimeout(() => {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      this.finish(entry, null);
    }, this.replyTimeoutMs);
    timer.unref();
    this.pending.set(id, { ...call, timer } as Pending);
  }

  /** Ends a call: with the answer line, or (null) as a failure. */
  private finish(entry: Pending, line: string | null): void {
    clearTimeout(entry.timer);
    if (entry.kind === 'write') {
      entry.done(line !== null && line.startsWith('ok '));
      return;
    }
    if (line === null || line.startsWith('fail ')) return entry.done({ kind: 'failed' });
    if (line.startsWith('got ')) {
      const text = fromBase64Text(line.slice(line.indexOf(' ', 4) + 1));
      return entry.done(text === null ? { kind: 'failed' } : { kind: 'text', text });
    }
    if (line.startsWith('none ')) return entry.done({ kind: 'none' });
    if (line.startsWith('too-big ')) return entry.done({ kind: 'tooBig' });
    entry.done({ kind: 'failed' });
  }

  private send(line: string): boolean {
    if (this.ended || !this.child.stdin?.writable) return false;
    try {
      this.child.stdin.write(line);
      return true;
    } catch {
      // The pipe closed: the call fails.
      return false;
    }
  }

  /** Lines, with a cap: a longer line is dropped up to its newline. */
  private feed(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const end = this.buffer.indexOf('\n');
      if (end < 0) break;
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (this.dropping) this.dropping = false;
      else if (line.length <= CLIPBOARD_LINE_MAX) this.line(line);
    }
    if (this.buffer.length > CLIPBOARD_LINE_MAX) {
      this.buffer = '';
      this.dropping = true;
    }
  }

  private line(line: string): void {
    if (line === 'fg 1' || line === 'fg 0') {
      this.foreground.forEach((l) => l(line === 'fg 1'));
      return;
    }
    if (line === 'pc-changed') {
      this.changes.forEach((l) => l());
      return;
    }
    const match = /^(?:got|none|too-big|ok|fail) ([0-9]{1,10})(?: |$)/.exec(line);
    if (!match) return;
    const id = Number(match[1]);
    const entry = this.pending.get(id);
    // No entry: a late answer (after its timeout) or one nobody asked for.
    if (!entry) return;
    this.pending.delete(id);
    this.finish(entry, line);
  }
}

/** The port over a running helper process (the tests give it a fake one and a short timeout). */
export function createHostClipboardPort(
  child: ChildProcess,
  replyTimeoutMs: number = REPLY_TIMEOUT_MS,
): HostClipboardPort {
  return new HostToolsClipboard(child, replyTimeoutMs);
}

/** HostTools clipboard-bridge; null off Windows, in the self-test, or when HostTools cannot be built. */
export function openHostClipboard(storageRoot: string): HostClipboardPort | null {
  if (!isWin || selfTestRunning()) return null;
  const tools = hostToolsExe(storageRoot);
  if (!tools) return null;
  try {
    const child = spawn(tools, ['clipboard-bridge', '--max-bytes', String(CLIPBOARD_MAX_BYTES)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    return createHostClipboardPort(child);
  } catch {
    // Could not start it: no bridge.
    return null;
  }
}
