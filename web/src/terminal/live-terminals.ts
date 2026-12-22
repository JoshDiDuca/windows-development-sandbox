// The browser's terminals, kept alive across pages. Leaving the terminal page used to dispose xterm and close the
// socket, and coming back built a blank terminal and replayed up to 4 MB of history. Now a terminal is kept (with its
// xterm, its connection and its element) and moved into the next view that shows that session. A terminal nobody shows
// for HIDDEN_RELEASE_MS lets go of its socket (it resyncs without a blank screen when shown again); at most
// MAX_CACHED are kept; one whose session ended is dropped as soon as it is left.
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { SerializeAddon } from '@xterm/addon-serialize';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal, type IDisposable } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import {
  ClearJoiner,
  CLEAR_HOLD_MS,
  CtrlCDecider,
  OutputBatcher,
  Resync,
  TerminalCache,
  TouchScroll,
  isTerminalReply,
  mapKey,
} from '../../../src/shared/web/index';
import { TerminalConnection, type ConnectionState } from './connection';

export const DARK = {
  background: '#0e1015',
  foreground: '#e6e8ee',
  cursor: '#e6e8ee',
  selectionBackground: '#3b4252',
  black: '#1a1d24',
  brightBlack: '#6c7383',
};
export const LIGHT = {
  background: '#ffffff',
  foreground: '#1f2328',
  cursor: '#1f2328',
  selectionBackground: '#c7d2fe',
  black: '#1f2328',
  brightBlack: '#6e7781',
};

/** A terminal nobody shows (a hidden tab, another page) lets go of its session after this long. */
export const HIDDEN_RELEASE_MS = 2 * 60_000;
/** Resizes are applied once the layout has been still this long. */
const FIT_SETTLE_MS = 120;
/** Focusing the terminal takes the session's size only when this terminal has not typed or resized for this long. */
const CLAIM_QUIET_MS = 10_000;
const MAX_CACHED = 4;
const RENDERER_KEY = 'terminal-renderer';
const WEBGL_LOSS_WINDOW_MS = 60_000;
const WEBGL_SLOW_FRAME_MS = 1000;
const PAUSE_BYTES = 2 * 1024 * 1024;
const RESUME_BYTES = 512 * 1024;

/** What the view showing a terminal wants to hear about it. */
export interface ViewHandlers {
  state(state: ConnectionState, detail?: string): void;
  readOnly(value: boolean): void;
  connected(): void;
  /** Ctrl+C and friends were held back or taken as copy: say why (the view throttles it). */
  hint(kind: 'copy' | 'hold', stopKey: boolean): void;
}

export interface TerminalOptions {
  readonly fontSize: number;
  readonly dark: boolean;
  readonly openLink: (event: MouseEvent, uri: string) => void;
}

function hasGoodWebgl(): boolean {
  try {
    return document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true }) !== null;
  } catch {
    return false;
  }
}

/** WebGL only when it passes the probe and an earlier page did not give up on it. */
function webglAllowed(): boolean {
  try {
    if (localStorage.getItem(RENDERER_KEY) === 'dom') return false;
  } catch {
    // Storage blocked: no memory of an earlier failure, the probe decides.
  }
  return hasGoodWebgl();
}

export class LiveTerminal {
  readonly term: Terminal;
  readonly fitter = new FitAddon();
  readonly finder = new SearchAddon();
  readonly element: HTMLDivElement;
  private readonly connection: TerminalConnection;
  private handlers: ViewHandlers | null = null;
  private lastState: { state: ConnectionState; detail?: string } | null = null;
  private lastReadOnly = false;
  private canType = false;
  private ended = false;
  private releaseTimer: number | undefined;
  private fitTimer: number | undefined;
  private clearTimer: number | undefined;
  private hiddenTimer: number | undefined;
  private resyncTimer: number | undefined;
  private frame = 0;
  private lastOwnAt = Number.NEGATIVE_INFINITY;
  private webgl: WebglAddon | null = null;
  private webglTried = false;
  private parsedAt = 0;
  private readonly lossTimes: number[] = [];
  private readonly batcher = new OutputBatcher();
  private queuedCount = 0;
  private endAtFlush = false;
  private deferredEnd: Uint8Array[] | null = null;
  /** While a replay that carries its sizes runs: a terminal that is never shown. It parses the replay at the sizes it was
   * written at, and its result goes into the visible terminal in one write (that one is never resized by a replay). */
  private replay: { readonly term: Terminal; readonly serialize: SerializeAddon } | null = null;
  /** Live output that arrives after the replay ended, until the replay's result has been written. */
  private heldLive: Uint8Array[] | null = null;
  private dropReplies = false;
  private pendingBytes = 0;
  private paused = false;
  private readonly resync = new Resync();
  private readonly joiner = new ClearJoiner(false);
  private readonly decider = new CtrlCDecider(false);
  private readonly encoder = new TextEncoder();
  private readonly disposables: IDisposable[] = [];
  private readonly observer: ResizeObserver;
  private opened = false;
  private disposed = false;
  shownAt = Date.now();

  constructor(
    readonly sessionId: string,
    options: TerminalOptions,
  ) {
    this.element = document.createElement('div');
    this.element.className = 'terminal-fit';
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, ui-monospace, Menlo, monospace',
      fontSize: options.fontSize,
      lineHeight: 1.15,
      cursorBlink: false,
      scrollback: 10000,
      allowProposedApi: true,
      theme: options.dark ? DARK : LIGHT,
      linkHandler: { activate: options.openLink },
    });
    this.term = term;
    term.loadAddon(this.fitter);
    term.loadAddon(this.finder);
    term.loadAddon(new WebLinksAddon(options.openLink));
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    this.connection = new TerminalConnection(sessionId, {
      state: (state, detail) => this.onConnectionState(state, detail),
      readOnly: (value) => this.onReadOnly(value),
      output: (bytes) => this.onOutput(bytes),
      resync: () => this.onResync(),
      size: (cols, rows) => this.onSize(cols, rows),
      replayed: () => this.onReplayed(),
      console: (kind) => this.joiner.setEnabled(kind === 'windows'),
    });
    this.observer = new ResizeObserver(() => this.refit());
  }

  /** Puts the terminal into `container` for `handlers`; connects on first use. */
  attach(container: HTMLElement, handlers: ViewHandlers, fontSize: number, dark: boolean): void {
    window.clearTimeout(this.releaseTimer);
    this.handlers = handlers;
    this.shownAt = Date.now();
    container.appendChild(this.element);
    if (!this.opened) {
      this.opened = true;
      this.open();
    } else {
      this.term.options.theme = dark ? DARK : LIGHT;
      if (this.term.options.fontSize !== fontSize) this.term.options.fontSize = fontSize;
      this.observer.observe(this.element);
      this.refit(0);
      this.webgl?.clearTextureAtlas();
      this.term.refresh(0, this.term.rows - 1);
      // A terminal that let go of its socket while nobody looked comes back now (a seamless resync).
      this.connection.resume();
      this.connection.retryNow();
      if (!this.term.textarea?.readOnly) this.term.focus();
    }
    // Replay the state the view missed.
    if (this.lastState) handlers.state(this.lastState.state, this.lastState.detail);
    if (this.lastReadOnly) handlers.readOnly(true);
  }

  /** The view goes away: the terminal stays (and keeps writing) unless its session is over. */
  detach(): void {
    this.handlers = null;
    this.shownAt = Date.now();
    window.clearTimeout(this.releaseTimer);
    this.releaseTimer = window.setTimeout(() => this.connection.suspend(), HIDDEN_RELEASE_MS);
  }

  get over(): boolean {
    return this.ended;
  }

  reconnect(): void {
    this.connection.retryNow();
  }

  type(text: string): void {
    if (this.canType) this.connection.send(this.encoder.encode(text));
  }

  suspend(): void {
    this.connection.suspend();
  }

  resume(): void {
    this.connection.resume();
    this.connection.retryNow();
  }

  close(): void {
    this.connection.close();
  }

  setFontSize(size: number): void {
    this.term.options.fontSize = size;
    this.fitter.fit();
  }

  private open(): void {
    const term = this.term;
    term.open(this.element);
    // The test harness (Playwright) reads the scrollback through this; off unless the page asked for it.
    try {
      if (localStorage.getItem('terminal-debug') === '1')
        (window as unknown as { __sbxTerm?: Terminal }).__sbxTerm = term;
    } catch {
      // Storage blocked: no hook.
    }
    this.observer.observe(this.element);
    this.fitter.fit();
    this.installTouch();
    this.installKeys();
    this.installInput();
    this.disposables.push(
      term.onResize(({ cols, rows }) => {
        this.lastOwnAt = Date.now();
        this.connection.resize(cols, rows);
      }),
      term.onRender(() => {
        if (this.webgl && this.parsedAt > 0 && performance.now() - this.parsedAt > WEBGL_SLOW_FRAME_MS) {
          this.dropWebgl(true);
        }
        this.parsedAt = 0;
      }),
    );
    // The terminal you click into is the one you look at: it takes over the session's size, unless it already has it
    // (typing or a resize in the last few seconds): a resize makes the program redraw for every viewer.
    term.textarea?.addEventListener('focus', () => {
      if (Date.now() - this.lastOwnAt > CLAIM_QUIET_MS) this.connection.claim(term.cols, term.rows);
    });
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('pageshow', this.onPageShow);
    window.addEventListener('online', this.onOnline);
    // Open once the fonts and layout have settled, so the first size sent is the final one (a second, corrected size
    // makes the agent redraw).
    void document.fonts.ready.then(() =>
      window.requestAnimationFrame(() => {
        if (this.disposed) return;
        this.fitter.fit();
        this.connection.open(term.cols, term.rows);
        if (!term.textarea?.readOnly) term.focus();
      }),
    );
  }

  // A terminal in a hidden tab lets go of the session after a while and reconnects (without a blank screen) when shown
  // again. Closing the page closes it at once.
  private readonly onVisibility = (): void => {
    window.clearTimeout(this.hiddenTimer);
    if (document.hidden) this.hiddenTimer = window.setTimeout(() => this.connection.suspend(), HIDDEN_RELEASE_MS);
    else if (this.handlers) this.resume();
  };
  private readonly onOnline = (): void => {
    if (this.handlers) this.connection.retryNow();
  };
  private readonly onPageHide = (event: PageTransitionEvent): void => {
    if (event.persisted) this.connection.suspend();
    else this.connection.close();
  };
  private readonly onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) this.connection.resume();
  };

  /** A finger dragging up or down scrolls the scrollback (xterm has no touch scrolling); a tap still focuses. */
  private installTouch(): void {
    const element = this.element;
    const term = this.term;
    const touch = new TouchScroll();
    const rowPx = (): number => {
      const rows = element.querySelector('.xterm-rows')?.getBoundingClientRect().height;
      return rows && term.rows ? rows / term.rows : 16;
    };
    element.addEventListener('touchstart', (e) => touch.start(e.touches.length, e.touches[0]?.clientY ?? 0), {
      passive: true,
    });
    element.addEventListener(
      'touchmove',
      (e) => {
        const lines = touch.move(e.touches.length, e.touches[0]?.clientY ?? 0, rowPx());
        if (lines !== 0) term.scrollLines(lines);
        if (e.cancelable) e.preventDefault();
      },
      { passive: false },
    );
    element.addEventListener('touchend', () => touch.end());
    element.addEventListener('touchcancel', () => touch.end());
  }

  private installKeys(): void {
    const term = this.term;
    term.attachCustomKeyEventHandler((e) => {
      const action = mapKey(e, { hasSelection: term.hasSelection(), nowMs: Date.now(), decider: this.decider });
      switch (action.kind) {
        case 'xterm':
          return true;
        case 'drop':
          return false;
        case 'send':
          e.preventDefault();
          this.lastOwnAt = Date.now();
          this.type(action.text);
          return false;
        case 'copy':
          void navigator.clipboard?.writeText(term.getSelection()).catch(() => undefined);
          term.clearSelection();
          return false;
        case 'hint':
          this.handlers?.hint(action.hint, e.key.toLowerCase() !== 'c');
          return false;
      }
    });
  }

  private installInput(): void {
    const term = this.term;
    this.disposables.push(
      term.onData((text) => {
        // While the screen is replayed xterm answers the program's old queries again; those answers are not typed.
        if (this.dropReplies && isTerminalReply(text)) return;
        this.lastOwnAt = Date.now();
        if (this.canType) this.connection.send(this.encoder.encode(text));
      }),
      term.onBinary((text) => {
        this.lastOwnAt = Date.now();
        if (this.canType) this.connection.send(Uint8Array.from(text, (ch) => ch.charCodeAt(0)));
      }),
    );
  }

  private onConnectionState(state: ConnectionState, detail?: string): void {
    this.lastState = { state, detail };
    if (state === 'ended' || state === 'failed') this.ended = true;
    if (state !== 'connected') {
      this.dropReplay();
      this.canType = false;
      this.term.options.disableStdin = true;
    } else {
      this.ended = false;
      this.term.options.disableStdin = !this.canType;
      this.handlers?.connected();
      // The page may have been hidden while it opened (focus does nothing then): take the focus once it is shown,
      // unless the user is in another field (the find box).
      window.requestAnimationFrame(() => this.focusIfFree());
    }
    this.handlers?.state(state, detail);
  }

  /** Focuses the terminal when nothing else holds the focus (and it may be typed into). */
  focusIfFree(): void {
    if (!this.handlers || this.disposed || this.term.textarea?.readOnly) return;
    const active = document.activeElement;
    if (active === null || active === document.body) this.term.focus();
  }

  private onReadOnly(value: boolean): void {
    this.lastReadOnly = value;
    this.canType = !value;
    this.term.options.disableStdin = value;
    // A look-only terminal must not raise the phone keyboard.
    const textarea = this.term.textarea;
    if (textarea) {
      textarea.readOnly = value;
      if (value) {
        textarea.setAttribute('inputmode', 'none');
        textarea.blur();
      } else textarea.removeAttribute('inputmode');
    }
    this.handlers?.readOnly(value);
  }

  // ---- output: resync, clear joining, one write per animation frame ----

  /** During a replay: what follows was written at this size. The first size starts a terminal that is never shown (the
   * visible one is never resized by a replay: that blanks it); each later size resizes it in order with the output. */
  private onSize(cols: number, rows: number): void {
    if (!this.resync.active || this.heldLive) return;
    if (!this.replay) {
      const term = new Terminal({ cols, rows, scrollback: 10000, allowProposedApi: true });
      term.loadAddon(new Unicode11Addon());
      term.unicode.activeVersion = '11';
      const serialize = new SerializeAddon();
      term.loadAddon(serialize);
      this.replay = { term, serialize };
      return;
    }
    const term = this.replay.term;
    term.write('', () => term.resize(cols, rows));
  }

  /** The replay's result is the screen at this page's size: serialized (modes and cursor included) and written in one go. */
  private finishReplay(replay: { readonly term: Terminal; readonly serialize: SerializeAddon }): void {
    if (this.replay !== replay || !this.heldLive) return;
    const held = this.heldLive;
    this.heldLive = null;
    this.replay = null;
    replay.term.resize(this.term.cols, this.term.rows);
    let screen = replay.serialize.serialize({ scrollback: 10000 });
    // The reset never switches buffers; a visible alternate screen the replay does not use is left here.
    if (this.term.buffer.active.type === 'alternate' && replay.term.buffer.active.type !== 'alternate') {
      screen = '\x1b[?1049l' + screen;
    }
    replay.term.dispose();
    for (const part of this.resync.finish(screen)) this.enqueue(part, 0);
    this.endAtFlush = true;
    for (const part of held) this.enqueue(part, part.byteLength);
    this.flushNow();
  }

  private dropReplay(): void {
    this.replay?.term.dispose();
    this.replay = null;
    this.heldLive = null;
  }

  private onResync(): void {
    this.dropReplay();
    this.resync.begin(performance.now());
    this.dropReplies = true;
    this.armResync();
  }

  private onReplayed(): void {
    window.clearTimeout(this.resyncTimer);
    const replay = this.replay;
    if (replay) {
      if (!this.resync.active || this.heldLive) return;
      // Everything written to it so far is parsed first; live output meanwhile waits.
      this.heldLive = [];
      replay.term.write('', () => this.finishReplay(replay));
      return;
    }
    const parts = this.resync.replayed();
    if (parts.length === 0) return;
    this.endAtFlush = true;
    // With Windows' ConPTY the first output can be a lone clear (held by the joiner): the replay ends with the repaint.
    if (this.joiner.holding) {
      this.deferredEnd = parts;
      return;
    }
    for (const part of parts) this.enqueue(part, 0);
  }

  private release(): void {
    const parts = this.deferredEnd;
    if (!parts || this.joiner.holding) return;
    this.deferredEnd = null;
    for (const part of parts) if (this.batcher.add(part)) this.schedule();
  }

  /** The fallback for a session that sends no end-of-replay marker: one timer, only while a resync runs. */
  private armResync(): void {
    window.clearTimeout(this.resyncTimer);
    const wait = this.resync.wait(performance.now());
    if (wait === null) return;
    this.resyncTimer = window.setTimeout(() => {
      const left = this.resync.wait(performance.now());
      if (left === null) return;
      if (left > 0) this.armResync();
      else this.onReplayed();
    }, wait);
  }

  private onOutput(bytes: Uint8Array): void {
    this.pendingBytes += bytes.byteLength;
    if (!this.paused && this.pendingBytes > PAUSE_BYTES) {
      this.paused = true;
      this.connection.pauseOutput(true);
    }
    if (this.heldLive) {
      this.heldLive.push(bytes);
      return;
    }
    const wasResyncing = this.resync.active;
    const parts = this.resync.output(bytes, performance.now());
    if (this.replay && wasResyncing) {
      // The replay is parsed away from the screen (sized by its SIZE frames); the screen gets the result.
      this.replay.term.write(bytes, () => this.settled(bytes.byteLength));
      this.armResync();
      return;
    }
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      this.enqueue(part, part === bytes ? bytes.byteLength : 0);
    }
    if (wasResyncing) this.armResync();
  }

  private enqueue(bytes: Uint8Array, counted: number): void {
    const joined = this.joiner.push(bytes);
    this.queuedCount += counted;
    if (this.batcher.add(joined)) this.schedule();
    this.release();
    window.clearTimeout(this.clearTimer);
    if (this.joiner.holding) {
      this.clearTimer = window.setTimeout(() => {
        const end = this.joiner.end();
        if (end.length > 0 && this.batcher.add(end)) this.schedule();
        this.release();
      }, CLEAR_HOLD_MS);
    }
  }

  /** One flush per animation frame (a hidden tab gets no frames: a short timer instead). */
  private schedule(): void {
    if (document.hidden) this.frame = window.setTimeout(() => this.flush(), 50);
    else this.frame = window.requestAnimationFrame(() => this.flush());
  }

  private flushNow(): void {
    window.cancelAnimationFrame(this.frame);
    window.clearTimeout(this.frame);
    this.flush();
  }

  private flush(): void {
    this.frame = 0;
    const bytes = this.batcher.take();
    if (!bytes) return;
    const counted = this.queuedCount;
    const ends = this.endAtFlush;
    this.queuedCount = 0;
    this.endAtFlush = false;
    this.term.write(bytes, () => {
      this.parsedAt = performance.now();
      if (ends) this.dropReplies = false;
      this.settled(counted);
      if (!this.webglTried) window.requestAnimationFrame(() => this.loadWebgl());
    });
  }

  /** `count` bytes have been parsed: the server may be told to go on when little is left waiting. */
  private settled(count: number): void {
    this.pendingBytes = Math.max(0, this.pendingBytes - count);
    if (this.paused && this.pendingBytes < RESUME_BYTES) {
      this.paused = false;
      this.connection.pauseOutput(false);
    }
  }

  // ---- WebGL: after the first output has been drawn, with a watchdog ----

  private dropWebgl(remember: boolean): void {
    this.webgl?.dispose();
    this.webgl = null;
    if (remember) {
      try {
        localStorage.setItem(RENDERER_KEY, 'dom');
      } catch {
        // Storage can be blocked; this page still uses the DOM renderer.
      }
    }
  }

  private loadWebgl(): void {
    if (this.webglTried || this.disposed) return;
    this.webglTried = true;
    if (!webglAllowed()) return;
    const addon = new WebglAddon();
    addon.onContextLoss(() => {
      const now = Date.now();
      this.lossTimes.push(now);
      while (this.lossTimes.length > 0 && now - this.lossTimes[0]! > WEBGL_LOSS_WINDOW_MS) this.lossTimes.shift();
      // One loss: this page goes on with the DOM renderer, the next one may try again; two: nobody tries again.
      this.dropWebgl(this.lossTimes.length >= 2);
    });
    try {
      this.term.loadAddon(addon);
      this.webgl = addon;
    } catch {
      // WebGL can be unavailable in remote or software-rendered browsers; xterm keeps its DOM renderer.
      addon.dispose();
    }
  }

  // ---- layout ----

  /** Layout settles in bursts (fonts, a toolbar wrapping, the find bar): fit once it has settled, and only when the
   * size in cells really changes. */
  private refit(wait: number = FIT_SETTLE_MS): void {
    window.clearTimeout(this.fitTimer);
    this.fitTimer = window.setTimeout(() => {
      if (!this.element.isConnected) return;
      const next = this.fitter.proposeDimensions();
      if (next && (next.cols !== this.term.cols || next.rows !== this.term.rows)) this.fitter.fit();
    }, wait);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.cancelAnimationFrame(this.frame);
    window.clearTimeout(this.frame);
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('pagehide', this.onPageHide);
    window.removeEventListener('pageshow', this.onPageShow);
    window.removeEventListener('online', this.onOnline);
    window.clearTimeout(this.hiddenTimer);
    window.clearTimeout(this.releaseTimer);
    window.clearTimeout(this.fitTimer);
    window.clearTimeout(this.clearTimer);
    window.clearTimeout(this.resyncTimer);
    this.dropReplay();
    this.observer.disconnect();
    this.connection.close();
    for (const d of this.disposables) d.dispose();
    this.term.dispose();
    this.element.remove();
  }
}

// ---- the cache ----

const cache = new TerminalCache<LiveTerminal>(MAX_CACHED, (live) => live.dispose());

/** The terminal for this session: the kept one, or a new one. It is not shown until attach(). */
export function acquireTerminal(sessionId: string, options: TerminalOptions): LiveTerminal {
  return cache.acquire(sessionId, () => new LiveTerminal(sessionId, options));
}

/** The view lets go of a terminal: kept for the next visit unless its session is over; the oldest ones are disposed. */
export function releaseTerminal(live: LiveTerminal): void {
  live.detach();
  cache.release(live.sessionId);
}

/** Ends a terminal for good (Detach). */
export function destroyTerminal(sessionId: string): void {
  cache.destroy(sessionId);
}

/** Disposes the kept terminals of sessions that are no longer listed. */
export function pruneTerminals(listed: ReadonlySet<string>): void {
  cache.prune(listed);
}
