// One browser's terminal: a WebSocket on one side, the session's ptyhost (TCP, the attach protocol) on the other. The
// server holds the attach token; the browser only ever sees output. Everything from the browser is bounds-checked and a
// browser that sends garbage is closed.
import type net from 'node:net';
import type { WebSocket, RawData } from 'ws';
import { safeText, sleep } from '../../core/util/index.js';
import {
  connect,
  encodeFrame,
  FrameReader,
  FrameType,
  helloFrame,
  HelloFlag,
  MOUSE_OFF,
  OutputFilter,
  PING_INTERVAL_MS,
  resizeFrame,
  type Endpoint,
  type Frame,
} from '../../shared/pty/index.js';
import { parseClientMessage, validSize, type ServerMessage } from '../../shared/web/index.js';

/** The browser is slower than the sandbox: past this much waiting to be sent, output is held back in the socket. */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const DRAIN_CHECK_MS = 50;
const RETRY_DIAL_MS = 500;
/** A browser that cannot keep up for this long is closed. */
const MAX_STALLED_MS = 60 * 1000;
/** With Windows' ConPTY the repaint after HELLO is awaited this long, then the page is told the screen is complete. */
const WINDOWS_REPLAY_MS = 300;
/** ... or this long after the last output (the attach repaint arrives in several pieces), whichever is first. */
const WINDOWS_QUIET_MS = 50;

export class TerminalBridge {
  private socket: net.Socket | null = null;
  private pinger: NodeJS.Timeout | null = null;
  private drain: NodeJS.Timeout | null = null;
  private stalledSince = 0;
  private done = false;
  private readonly filter = new OutputFilter();
  private readonly reader = new FrameReader();
  /** Windows' ConPTY has no replay: the program repaints on attach; the resync ends when that output goes quiet. */
  private awaitingFirstOutput = false;
  private replayDeadline = 0;
  private replayTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly ws: WebSocket,
    private readonly endpoint: Endpoint,
    private readonly cols: number,
    private readonly rows: number,
    private readonly dial: (endpoint: Endpoint) => Promise<net.Socket> = connect,
    /** View only: keystrokes and resizes from the browser are dropped here, whatever the page sends. */
    private readonly readOnly: boolean = false,
  ) {}

  /** One more try after a short wait: the session may be busy sending a screen to another viewer. */
  private async dialWithRetry(): Promise<net.Socket> {
    try {
      return await this.dial(this.endpoint);
    } catch {
      await sleep(RETRY_DIAL_MS);
      if (this.done) throw new Error('closed');
      return this.dial(this.endpoint);
    }
  }

  /** Connects to the session and starts passing data both ways. */
  async start(): Promise<void> {
    this.ws.on('message', (data: RawData, isBinary: boolean) => this.fromBrowser(data, isBinary));
    this.ws.on('close', () => this.finish());
    this.ws.on('error', () => this.finish());
    let socket: net.Socket;
    try {
      socket = await this.dialWithRetry();
    } catch {
      this.tell({ t: 'error', message: 'Could not reach the session in the sandbox.' });
      this.finish(1011, 'unreachable');
      return;
    }
    if (this.done) {
      socket.destroy();
      return;
    }
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => this.fromSession(chunk));
    socket.on('error', () => this.finish(1011, 'session connection failed'));
    socket.on('close', () => this.finish(1011, 'session connection closed'));
    socket.write(helloFrame(this.endpoint.token, this.cols, this.rows, this.readOnly ? HelloFlag.Watch : 0));
    // The session drops a viewer it has not heard from in 15 s.
    this.pinger = setInterval(() => this.socket?.write(encodeFrame(FrameType.Ping)), PING_INTERVAL_MS);
    this.tell(this.readOnly ? { t: 'ready', readOnly: true } : { t: 'ready' });
  }

  private fromBrowser(data: RawData, isBinary: boolean): void {
    if (!this.socket || this.done || this.readOnly) return;
    const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
    if (isBinary) {
      if (bytes.length) this.socket.write(encodeFrame(FrameType.Input, bytes));
      return;
    }
    const message = parseClientMessage(bytes.toString('utf8'));
    if (!message) {
      this.finish(1008, 'bad message');
      return;
    }
    if (message.t === 'resize') this.socket.write(resizeFrame(message.cols, message.rows));
    else if (message.paused) this.socket.pause();
    else this.socket.resume();
  }

  private fromSession(chunk: Buffer): void {
    let frames: Frame[];
    try {
      frames = this.reader.push(chunk);
    } catch {
      this.tell({ t: 'error', message: 'The session sent data that could not be read.' });
      this.finish(1011, 'bad frame');
      return;
    }
    // The output frames of one read go out as one WebSocket message; anything else goes after the output before it.
    const out: Buffer[] = [];
    const flush = (): void => {
      if (out.length === 0) return;
      const joined = out.length === 1 ? out[0]! : Buffer.concat(out);
      out.length = 0;
      if (this.ws.readyState === this.ws.OPEN) this.ws.send(joined, { binary: true });
      if (this.awaitingFirstOutput) this.armReplayEnd();
    };
    for (const frame of frames) {
      if (this.done) return;
      switch (frame.type) {
        case FrameType.Output: {
          const clean = this.filter.push(frame.payload);
          if (clean.length) out.push(clean);
          break;
        }
        case FrameType.Console:
          flush();
          this.console(frame.payload.toString('utf8'));
          break;
        case FrameType.Size: {
          // Inside a replay: what follows was written at this size (out of range: dropped, the guest is hostile).
          flush();
          const size =
            frame.payload.length === 4 ? validSize(frame.payload.readInt16LE(0), frame.payload.readInt16LE(2)) : null;
          if (size) this.tell({ t: 'size', ...size });
          break;
        }
        case FrameType.Replayed:
          flush();
          this.tell({ t: 'replayed' });
          break;
        case FrameType.Restarting:
          flush();
          this.mouseOff();
          this.tell({ t: 'restarting' });
          break;
        case FrameType.Exit:
          flush();
          this.mouseOff();
          this.tell({ t: 'exit', code: frame.payload.length >= 4 ? frame.payload.readInt32LE(0) : 1 });
          this.finish(1000, 'exit');
          return;
        case FrameType.Error:
          flush();
          this.tell({ t: 'error', message: safeText(frame.payload.toString('utf8').slice(0, 500)) });
          this.finish(1000, 'error');
          return;
        default:
          break; // status frames are for terminals that draw the screen themselves
      }
    }
    flush();
    if (this.ws.bufferedAmount > MAX_BUFFERED_BYTES) this.hold();
  }

  /** Tells the page which console the session runs on; with Windows' ConPTY (no replay) it also ends the resync. */
  private console(name: string): void {
    const windows = name === 'windows';
    this.tell({ t: 'console', kind: windows ? 'windows' : 'conpty' });
    if (!windows) return;
    this.awaitingFirstOutput = true;
    this.replayDeadline = Date.now() + WINDOWS_REPLAY_MS;
    this.replayTimer = setTimeout(() => this.sessionReplayed(), WINDOWS_REPLAY_MS);
  }

  /** Output arrived: the repaint may not be complete, end the resync after a quiet moment (never past the deadline). */
  private armReplayEnd(): void {
    if (this.replayTimer) clearTimeout(this.replayTimer);
    const wait = Math.max(0, Math.min(WINDOWS_QUIET_MS, this.replayDeadline - Date.now()));
    this.replayTimer = setTimeout(() => this.sessionReplayed(), wait);
  }

  private sessionReplayed(): void {
    this.awaitingFirstOutput = false;
    if (this.replayTimer) clearTimeout(this.replayTimer);
    this.replayTimer = null;
    this.tell({ t: 'replayed' });
  }

  /**
   * The program's mouse tracking ends with it: the browser's terminal stops sending clicks and moves, and a drag
   * selects text again (an ended terminal stays on screen).
   */
  private mouseOff(): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(Buffer.from(MOUSE_OFF, 'latin1'), { binary: true });
  }

  /** Stops reading from the session until the browser has taken what it was sent. */
  private hold(): void {
    if (this.drain || !this.socket) return;
    this.socket.pause();
    this.stalledSince = Date.now();
    this.drain = setInterval(() => {
      if (this.ws.bufferedAmount <= MAX_BUFFERED_BYTES / 4) {
        if (this.drain) clearInterval(this.drain);
        this.drain = null;
        this.socket?.resume();
      } else if (Date.now() - this.stalledSince > MAX_STALLED_MS) this.finish(1013, 'too slow');
    }, DRAIN_CHECK_MS);
  }

  private tell(message: ServerMessage): void {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(message));
  }

  /** Closes both sides (once). */
  private finish(code = 1000, reason = ''): void {
    if (this.done) return;
    this.done = true;
    if (this.pinger) clearInterval(this.pinger);
    if (this.drain) clearInterval(this.drain);
    if (this.replayTimer) clearTimeout(this.replayTimer);
    this.socket?.destroy();
    if (this.ws.readyState === this.ws.OPEN || this.ws.readyState === this.ws.CONNECTING) this.ws.close(code, reason);
  }
}
