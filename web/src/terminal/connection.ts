// The browser's end of one terminal: a WebSocket to the server with reconnect (growing waits). Binary messages from the
// server are terminal output, text messages are JSON status; keystrokes go the other way as binary.
import { parseServerMessage } from './messages';

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'restarting' | 'ended' | 'failed';

export interface ConnectionEvents {
  state(state: ConnectionState, detail?: string): void;
  output(bytes: Uint8Array): void;
  /** A fresh connection: what follows is the session's screen again (the terminal keeps showing the old one until it is complete). */
  resync(): void;
  /** The screen replay is complete (the session said so, or the page decided so). */
  replayed(): void;
  /** During a replay: the output that follows was written at this size. */
  size(cols: number, rows: number): void;
  /** Which console the session runs on. */
  console(kind: 'conpty' | 'windows'): void;
  readOnly(value: boolean): void;
}

const BASE_WAIT_MS = 500;
const MAX_WAIT_MS = 30_000;
const GIVE_UP_MS = 5 * 60_000;
/** A session that never answers (it does not exist, or was removed) is given up on after this many tries. */
const MAX_FIRST_FAILURES = 5;

export class TerminalConnection {
  private socket: WebSocket | null = null;
  private timer: number | undefined;
  private attempt = 0;
  private reconnectSince = 0;
  private closed = false;
  private finished = false;
  /** Gave up reconnecting (not ended): retryNow() may try again. */
  private gaveUp = false;
  /** The session has answered at least once. */
  private everReady = false;
  private failuresBeforeReady = 0;
  private suspended = false;
  /** A read error from the bridge gets one more try (a hiccup should not end the terminal for good). */
  private errorRetried = false;
  private size = { cols: 120, rows: 30 };

  constructor(
    private readonly sessionId: string,
    private readonly events: ConnectionEvents,
  ) {}

  open(cols: number, rows: number): void {
    this.size = { cols, rows };
    this.connect();
  }

  private connect(): void {
    this.events.state(this.attempt === 0 ? 'connecting' : 'reconnecting');
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url =
      scheme +
      '//' +
      location.host +
      '/api/sessions/' +
      this.sessionId +
      '/terminal?cols=' +
      this.size.cols +
      '&rows=' +
      this.size.rows;
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    socket.onmessage = (event: MessageEvent<unknown>) => {
      if (event.data instanceof ArrayBuffer) {
        this.events.output(new Uint8Array(event.data));
        return;
      }
      const message = typeof event.data === 'string' ? parseServerMessage(event.data) : null;
      if (!message) return;
      if (message.t === 'ready') {
        this.attempt = 0;
        this.reconnectSince = 0;
        this.errorRetried = false;
        this.everReady = true;
        this.failuresBeforeReady = 0;
        this.events.resync();
        this.events.readOnly(message.readOnly === true);
        this.events.state('connected');
      } else if (message.t === 'replayed') {
        this.events.replayed();
      } else if (message.t === 'size') {
        this.events.size(message.cols, message.rows);
      } else if (message.t === 'console') {
        this.events.console(message.kind);
      } else if (message.t === 'restarting') {
        this.events.state('restarting', 'The session is restarting.');
      } else if (message.t === 'exit') {
        this.finished = true;
        this.events.state('ended', 'The session ended (code ' + message.code + ').');
      } else if (message.t === 'error') {
        if (!this.errorRetried) {
          // The bridge closes the socket right after; onclose reconnects after a short wait.
          this.errorRetried = true;
          this.reconnectSince = this.reconnectSince || Date.now();
          this.events.state('reconnecting', message.message);
          return;
        }
        this.finished = true;
        this.gaveUp = true;
        this.events.state('failed', message.message);
      }
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.closed || this.finished || this.suspended) return;
      if (!this.everReady && ++this.failuresBeforeReady >= MAX_FIRST_FAILURES) {
        this.events.state('failed', 'Could not open this session.');
        this.finished = true;
        this.gaveUp = true;
        return;
      }
      // Time the page was hidden or the phone offline (asleep) does not count towards giving up.
      if (!this.reconnectSince || document.hidden || !navigator.onLine) this.reconnectSince = Date.now();
      if (Date.now() - this.reconnectSince >= GIVE_UP_MS) {
        this.events.state('failed', 'Could not reconnect to the session.');
        this.finished = true;
        this.gaveUp = true;
        return;
      }
      const ceiling = Math.min(MAX_WAIT_MS, BASE_WAIT_MS * 2 ** Math.min(this.attempt++, 6));
      const wait = Math.round(ceiling * (0.75 + Math.random() * 0.5));
      this.events.state('reconnecting');
      this.timer = window.setTimeout(() => this.connect(), wait);
    };
  }

  send(bytes: Uint8Array): void {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    // Stay below the server's 256 KiB message limit so a large paste cannot close the socket.
    const maxChunk = 32 * 1024;
    for (let offset = 0; offset < bytes.length; offset += maxChunk) {
      socket.send(bytes.subarray(offset, Math.min(offset + maxChunk, bytes.length)));
    }
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows };
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ t: 'resize', cols, rows }));
  }

  pauseOutput(paused: boolean): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ t: 'flow', paused }));
  }

  /** This terminal takes over the session's size (sent even when it has not changed: ptyhost gives the size to the last
   * viewer that resized or typed). */
  claim(cols: number, rows: number): void {
    this.resize(cols, rows);
  }

  /** A hidden page lets go of the session for now (no reconnect); resume() connects again and the screen comes back. */
  suspend(): void {
    if (this.closed || this.finished) return;
    this.suspended = true;
    window.clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000);
  }

  resume(): void {
    if (!this.suspended || this.closed || this.finished) return;
    this.suspended = false;
    this.attempt = 0;
    this.reconnectSince = 0;
    this.connect();
  }

  /** Try again now, also after giving up (the Reconnect button, the phone unlocking, the network coming back). */
  retryNow(): void {
    if (this.closed || (this.finished && !this.gaveUp)) return;
    this.finished = false;
    this.gaveUp = false;
    this.suspended = false;
    window.clearTimeout(this.timer);
    this.attempt = 0;
    this.reconnectSince = 0;
    this.failuresBeforeReady = 0;
    if (!this.socket) this.connect();
  }

  /** Detach: closes the socket and never reconnects. The session keeps running in the sandbox. */
  close(): void {
    this.closed = true;
    window.clearTimeout(this.timer);
    this.socket?.close(1000);
    this.socket = null;
  }
}
