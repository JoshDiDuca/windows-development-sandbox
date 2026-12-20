// A Ctrl+C is easy to send by accident, and one that reaches an agent cancels its turn and its subagents. Rules:
// 1. After you select text in the program (a mouse drag it received, or it wrote the clipboard with OSC 52), or the
//    clipboard changed (you copied: the sandbox window copies on select), every Ctrl+C is "copy" and is never sent,
//    until you press another key or click.
// 2. Otherwise no Ctrl+C, Ctrl+D, Ctrl+Z or Ctrl+\ is sent: it is swallowed and a hint points at Esc. Only with
//    attach.confirmCtrlC off is a lone Ctrl+C sent. No key sequence ends a session.
// 3. A held key or a burst is one press. A paste (bracketed) is sent untouched.
// Esc still stops an agent at once. The rules live in CtrlCDecider (pure, shared with the web terminal).
import {
  CTRL_C_CONFIRM_MS,
  CTRL_C_HINT_GAP_MS,
  CTRL_C_COPY_HINT,
  CTRL_C_HINT,
  STOP_KEY_HINT,
  CtrlCDecider,
  STOP_KEYS,
  classifyInput,
  hasClipboardWrite,
} from '../web/index.js';

export { CTRL_C_CONFIRM_MS, CTRL_C_HINT_GAP_MS, CTRL_C_COPY_HINT, CTRL_C_HINT, STOP_KEY_HINT };

const OSC_TITLE = /\x1b\][02];([^\x07\x1b]{0,256})(?:\x07|\x1b\\)/g;
const PASTE_START = Buffer.from('\x1b[200~', 'latin1');

export interface GuardResult {
  /** What may go to the program. */
  readonly send: Buffer;
  /** A Ctrl+C or another stop key was held back (show the hint: `hint`). */
  readonly held: boolean;
  /** A Ctrl+C was taken as "copy". */
  readonly copied: boolean;
  /** Which hint a held key shows. */
  readonly hint: 'hold' | 'key';
}

export class CtrlCGuard {
  private readonly decider: CtrlCDecider;
  private lastTitle = '';

  constructor(options: { confirm?: boolean } = {}) {
    this.decider = new CtrlCDecider(options.confirm !== false);
  }

  /**
   * What to send for one read from the keyboard. Stop keys in it are split out and decided one by one (all at the same
   * time: a burst is one press); the bytes between them go through as typed.
   */
  push(chunk: Buffer, nowMs: number): GuardResult {
    const stop = chunk.some((b) => STOP_KEYS.includes(b)) && !chunk.includes(PASTE_START);
    if (!stop) {
      this.watchInput(chunk);
      return { send: chunk, held: false, copied: false, hint: 'hold' };
    }
    const out: Buffer[] = [];
    let start = 0;
    let held = false;
    let copied = false;
    let hint: 'hold' | 'key' = 'hold';
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i];
      if (!STOP_KEYS.includes(byte)) continue;
      if (i > start) {
        const part = chunk.subarray(start, i);
        this.watchInput(part);
        out.push(part);
      }
      start = i + 1;
      const action = byte === 0x03 ? this.decider.ctrlC(nowMs) : this.decider.stopKey(nowMs);
      if (action === 'send') out.push(chunk.subarray(i, i + 1));
      else if (action === 'copy') copied = true;
      else {
        held = true;
        hint = byte === 0x03 ? 'hold' : 'key';
      }
    }
    if (start < chunk.length) {
      const part = chunk.subarray(start);
      this.watchInput(part);
      out.push(part);
    }
    return { send: Buffer.concat(out), held, copied, hint };
  }

  private watchInput(bytes: Buffer): void {
    const c = classifyInput(bytes.toString('latin1'));
    if (c.keys || c.mouse === 'click') this.decider.otherInput();
    else if (c.mouse === 'drag') this.decider.selection();
  }

  /** The clipboard changed since the last key: you just copied. */
  clipboardChanged(): void {
    this.decider.selection();
  }

  /** The program wrote to the clipboard: that is a selection too. */
  watchClipboard(raw: string): void {
    if (hasClipboardWrite(raw)) this.decider.selection();
  }

  /** Remembers the title the program last set (from its output), to put it back after the hint. */
  watchOutput(text: string): void {
    for (const m of text.matchAll(OSC_TITLE)) this.lastTitle = m[1];
  }

  /** The escape sequence that shows the hint, and the one that puts the program's title back. */
  hintTitle(kind: 'hold' | 'copy' | 'key' = 'hold'): string {
    const text = kind === 'copy' ? CTRL_C_COPY_HINT : kind === 'key' ? STOP_KEY_HINT : CTRL_C_HINT;
    return '\x1b]0;' + text + '\x07';
  }

  restoreTitle(): string {
    return '\x1b]0;' + this.lastTitle.replace(/[\x00-\x1f\x7f]/g, '') + '\x07';
  }
}
