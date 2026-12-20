// The terminal while the menu owns it: the alternate screen (your scrollback stays as it was), raw keys, a cursor that
// is hidden, and redraws that only rewrite the rows that changed, in one write (inside a synchronized update where the
// terminal has one), so nothing flickers. stop() hands the terminal back for a command's own output; start() takes it
// again.
import fs from 'node:fs';
import readline from 'node:readline';
import { Text } from './text.js';

/** One key press: `name` for special keys (up, return, escape, f1 ...), `text` for something typed. */
export interface Key {
  name: string;
  text: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  /**
   * Text pasted in one go (bracketed paste): only text fields use it; `text` is empty so no screen reads it as
   * shortcuts.
   */
  pasted?: string;
}

/** Ctrl+C: leave the menu at once (callers let it propagate to the top). */
export class ExitRequested extends Error {
  constructor() {
    super('Ctrl+C');
    this.name = 'ExitPromptError';
  }
}

/** DEC 2026: the terminal shows a frame only when it is complete. Others ignore it, so only these are asked. */
const SYNC_BEGIN = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';

/**
 * How long a lone ESC waits for the rest of an escape sequence before it counts as the Esc key. Node's default is
 * 500 ms, which every Esc (back, close) waited for. Terminals send a key's whole sequence in one write, so a short wait
 * is enough.
 */
export const ESCAPE_TIMEOUT_MS = 25;

/** The most a single paste keeps; the rest is dropped. */
const MAX_PASTE = 64 * 1024;
/** Signals that end the process without a normal exit: the terminal is handed back first. */
const END_SIGNALS = ['SIGHUP', 'SIGBREAK', 'SIGTERM'] as const;
/** Colours reset, cursor shown, bracketed paste off, main screen back. */
const RESTORE = '\x1b[0m\x1b[?25h\x1b[?2004l\x1b[?1049l';

/** Whether this terminal is known to take synchronized updates (AGENT_SANDBOX_SYNC_UPDATE=1 or 0 overrides). */
export function supportsSyncUpdate(env: NodeJS.ProcessEnv = process.env): boolean {
  const forced = env.AGENT_SANDBOX_SYNC_UPDATE;
  if (forced === '1' || forced === '0') return forced === '1';
  const program = env.TERM_PROGRAM ?? '';
  return Boolean(env.WT_SESSION) || ['vscode', 'WezTerm', 'iTerm.app', 'ghostty', 'contour'].includes(program);
}

export class Terminal {
  private active = false;
  private frame: string[] = [];
  private queue: Key[] = [];
  private waiting: { resolve: (key: Key) => void; reject: (e: Error) => void } | null = null;
  private resizeHandler: (() => void) | null = null;
  private pasting: string[] | null = null;
  private pastedSize = 0;
  private readonly sync = supportsSyncUpdate();
  private readonly onKeypress = (str: string | undefined, key: readline.Key | undefined): void => this.push(str, key);
  private readonly onExit = (): void => this.restoreNow();
  private readonly onSignal = (): void => {
    this.restoreNow();
    process.exit(130);
  };
  private readonly onResize = (): void => {
    this.frame = [];
    this.resizeHandler?.();
  };

  constructor(
    private readonly stdin: NodeJS.ReadStream = process.stdin,
    private readonly stdout: NodeJS.WriteStream = process.stdout,
  ) {}

  get width(): number {
    return Math.max(40, this.stdout.columns ?? 80);
  }
  get height(): number {
    return Math.max(12, this.stdout.rows ?? 30);
  }
  /** Keys can be read from a real terminal here (the menu refuses to open without one). */
  get interactive(): boolean {
    return Boolean(this.stdin.isTTY && this.stdout.isTTY);
  }
  /** The window is smaller than the menu can draw in (40 x 12): a one-line message is shown instead. */
  get tooSmall(): boolean {
    return (this.stdout.columns ?? 80) < 40 || (this.stdout.rows ?? 30) < 12;
  }

  /** Called after the window was resized (the screen draws itself again). */
  onResized(handler: (() => void) | null): void {
    this.resizeHandler = handler;
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.frame = [];
    // The first call on a stream sets its decoder; later calls (and readline interfaces) keep it.
    readline.emitKeypressEvents(this.stdin, { escapeCodeTimeout: ESCAPE_TIMEOUT_MS } as unknown as readline.Interface);
    if (this.stdin.isTTY) this.stdin.setRawMode(true);
    this.stdin.on('keypress', this.onKeypress);
    this.stdin.resume();
    this.stdout.on('resize', this.onResize);
    process.once('exit', this.onExit);
    for (const signal of END_SIGNALS) process.on(signal, this.onSignal);
    this.stdout.write('\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[H\x1b[2J');
  }

  /** Hands the terminal back at once (process exit or a closing window): nothing here may wait or throw. */
  private restoreNow(): void {
    try {
      // stdout writes are asynchronous on Windows and an exit handler cannot wait; the menu's own stdout is fd 1.
      if (this.stdout === process.stdout) fs.writeSync(1, RESTORE);
      else this.stdout.write(RESTORE);
      if (this.stdin.isTTY) this.stdin.setRawMode(false);
    } catch {
      /* the terminal is already gone */
    }
  }

  /** Gives the terminal back exactly as it was (also on errors: callers use try/finally). */
  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.stdin.off('keypress', this.onKeypress);
    this.stdout.off('resize', this.onResize);
    process.off('exit', this.onExit);
    for (const signal of END_SIGNALS) process.off(signal, this.onSignal);
    this.pasting = null;
    if (this.stdin.isTTY) this.stdin.setRawMode(false);
    this.stdin.pause();
    this.queue = [];
    this.stdout.write(RESTORE);
  }

  get running(): boolean {
    return this.active;
  }

  /** Key presses are waiting to be read (the screen may skip a draw and show the result of the last one). */
  get hasKeys(): boolean {
    return this.queue.length > 0;
  }

  /** Draws a whole screen: `lines` are cut to the width and padded to the height; unchanged rows are not rewritten. */
  render(lines: string[]): void {
    if (this.tooSmall) {
      const room = Math.max(1, (this.stdout.columns ?? 80) - 1);
      this.stdout.write('\x1b[H\x1b[2J' + Text.fit('Window too small for the menu (needs 40 x 12).', room));
      this.frame = [];
      return;
    }
    const { width, height } = this;
    // One column is left free: writing the last column can scroll older consoles.
    const rows = Array.from({ length: height }, (_, i) => Text.fit(lines[i] ?? '', width - 1));
    // A different height (or nothing drawn yet: after a resize or a start) repaints everything.
    const repaint = this.frame.length !== rows.length;
    const out =
      (repaint ? '\x1b[H\x1b[2J' : '') +
      rows
        .map((row, i) => (repaint || this.frame[i] !== row ? '\x1b[' + (i + 1) + ';1H' + row + '\x1b[0m' : ''))
        .join('');
    this.frame = rows;
    if (out) this.stdout.write(this.sync ? SYNC_BEGIN + out + SYNC_END : out);
  }

  /** Forgets keys typed ahead (before a dialog that must be answered on purpose). */
  drainKeys(): void {
    this.queue = [];
  }

  /** The next key press. Ctrl+C rejects with ExitRequested. */
  key(): Promise<Key> {
    const next = this.queue.shift();
    if (next) return next.ctrl && next.name === 'c' ? Promise.reject(new ExitRequested()) : Promise.resolve(next);
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }

  private push(str: string | undefined, key: readline.Key | undefined): void {
    if (key?.name === 'paste-start') {
      this.pasting = [];
      this.pastedSize = 0;
      return;
    }
    if (this.pasting) {
      if (key?.name !== 'paste-end') {
        const piece = key?.name === 'return' || key?.name === 'enter' ? '\n' : (str ?? '');
        if (this.pastedSize + piece.length <= MAX_PASTE) {
          this.pasting.push(piece);
          this.pastedSize += piece.length;
        }
        return;
      }
      const pasted = this.pasting.join('');
      this.pasting = null;
      this.deliver({ name: 'paste', text: '', ctrl: false, meta: false, shift: false, pasted });
      return;
    }
    const event: Key = {
      // A terminal that sends a line feed for Enter is Enter.
      name: key?.name === 'enter' ? 'return' : (key?.name ?? ''),
      text: str && !key?.ctrl && !key?.meta && str.length >= 1 && str >= ' ' && str !== '\x7f' ? str : '',
      ctrl: Boolean(key?.ctrl),
      meta: Boolean(key?.meta),
      shift: Boolean(key?.shift),
    };
    this.deliver(event);
  }

  private deliver(event: Key): void {
    const waiting = this.waiting;
    if (!waiting) {
      this.queue.push(event);
      return;
    }
    this.waiting = null;
    if (event.ctrl && event.name === 'c') waiting.reject(new ExitRequested());
    else waiting.resolve(event);
  }
}
