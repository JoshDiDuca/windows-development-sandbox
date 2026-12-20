// When a Ctrl+C is "copy" and when it is swallowed, shared by the terminal client and the web terminal. Agents turn
// mouse tracking on, so selecting text happens inside the program (a mouse drag, or an OSC 52 clipboard write) and the
// terminal never sees a selection. Rules:
// 1. After a selection every Ctrl+C is "copy" and is not sent, until another key or a click.
// 2. Otherwise a Ctrl+C is never sent to the program (it would cancel the agent's turn and its subagents): it is held
//    back with a hint pointing at Esc. No Ctrl key sequence ends a session; closing the window or `exit` does.
// 3. A held key or a burst is one press: presses closer than CTRL_C_REPEAT_MS are one.
// The other keys that stop a program (STOP_KEYS) follow rule 2. Esc still stops an agent. Pure: no node imports.

/** How long the title hint stays, and the least time between two hints. */
export const CTRL_C_CONFIRM_MS = 1500;
export const CTRL_C_HINT_GAP_MS = 4000;

/** Presses closer than this are a held key (auto-repeat) or one burst: one press. */
export const CTRL_C_REPEAT_MS = 120;

/** What the title shows while a Ctrl+C is held back. */
export const CTRL_C_HINT = 'Ctrl+C copies selected text. Esc interrupts Claude.';

/** What the title shows while Ctrl+D, Ctrl+Z or Ctrl+\ is held back. */
export const STOP_KEY_HINT = 'That key is not sent to the agent. Esc interrupts Claude.';

/** What the title shows when a Ctrl+C was taken as "copy". */
export const CTRL_C_COPY_HINT = 'Copied: Ctrl+C after selecting text is not sent to the program (Esc stops an agent)';

/** Control bytes that end or suspend a program: Ctrl+C (interrupt), Ctrl+D (end of input), Ctrl+Z, Ctrl+\. */
export const STOP_KEYS: readonly number[] = [0x03, 0x04, 0x1a, 0x1c];

/** 'send' only with attach.confirmCtrlC off (a lone Ctrl+C). */
export type CtrlCAction = 'send' | 'hold' | 'copy';

export class CtrlCDecider {
  private lastPressAt = Number.NEGATIVE_INFINITY;
  private selected = false;

  constructor(private readonly confirm: boolean = true) {}

  /** Text was selected in the program: Ctrl+C is "copy" from now on. */
  selection(): void {
    this.selected = true;
  }

  /** Any other key or a click: Ctrl+C is an interrupt again. */
  otherInput(): void {
    this.selected = false;
  }

  /** What to do with a lone Ctrl+C pressed at `nowMs`. */
  ctrlC(nowMs: number): CtrlCAction {
    return this.press(nowMs, this.selected, false);
  }

  /** What to do with Ctrl+D, Ctrl+Z or Ctrl+\ pressed at `nowMs`: never "copy". */
  stopKey(nowMs: number): CtrlCAction {
    return this.press(nowMs, false, true);
  }

  private press(nowMs: number, copy: boolean, stop: boolean): CtrlCAction {
    const repeat = nowMs - this.lastPressAt < CTRL_C_REPEAT_MS;
    this.lastPressAt = nowMs;
    if (copy) return 'copy';
    if (!this.confirm && !stop && !repeat) return 'send';
    return 'hold';
  }
}

// SGR reports (ESC [ < b ; x ; y M|m) and X10 reports (ESC [ M and three characters); bounded, no backtracking.
const MOUSE_REPORT = /\x1b\[<(\d{1,4});\d{1,5};\d{1,5}([Mm])|\x1b\[M([\s\S])[\s\S]{2}/g;

/** What typed input holds: the strongest mouse report (a drag, else a click), and whether anything else is in it. */
export function classifyInput(text: string): { readonly mouse: 'drag' | 'click' | null; readonly keys: boolean } {
  let drag = false;
  let click = false;
  for (const m of text.matchAll(MOUSE_REPORT)) {
    const sgr = m[1] !== undefined;
    const b = sgr ? Number(m[1]) : (m[3] ?? ' ').charCodeAt(0) - 32;
    if (b & 64) continue;
    if (b & 32) {
      if ((b & 3) !== 3) drag = true;
    } else if (sgr ? m[2] === 'M' : (b & 3) !== 3) click = true;
  }
  // Focus reports (ESC [ I / ESC [ O) are neither keys nor mouse: coming back to the window keeps "copied".
  const keys = text.replace(MOUSE_REPORT, '').replace(/\x1b\[[IO]/g, '');
  return { mouse: drag ? 'drag' : click ? 'click' : null, keys: keys.length > 0 };
}

/** True when program output asks the terminal to write the clipboard (OSC 52). */
export function hasClipboardWrite(text: string): boolean {
  return /\x1b\]0{0,2}52;/.test(text) || /\u009d0{0,2}52;/.test(text);
}
