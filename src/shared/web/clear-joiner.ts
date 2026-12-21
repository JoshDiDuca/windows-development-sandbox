// Windows' own ConPTY sends "clear the screen" as a message of its own and the repaint some milliseconds later, so a
// browser that draws between the two shows a blank screen (half the frames of a redrawing program). The joiner holds
// the drawing back across that gap with synchronized output (xterm shows nothing until it ends). Pure, no DOM.

const ESC = '\x1b';
const encoder = new TextEncoder();
const SYNC_START = encoder.encode(ESC + '[?2026h');
const SYNC_END = encoder.encode(ESC + '[?2026l');
/** What may follow the clear in the same chunk: cursor home, scrollback erase. */
const AFTER_CLEAR = [ESC + '[1;1H', ESC + '[H', ESC + '[3J'].map((s) => encoder.encode(s));
const CLEAR = encoder.encode(ESC + '[2J');

/** A dangling synchronized output (the repaint never came) is ended after this long. */
export const CLEAR_HOLD_MS = 50;

function endsWith(bytes: Uint8Array, end: number, token: Uint8Array): boolean {
  if (end < token.length) return false;
  for (let i = 0; i < token.length; i++) if (bytes[end - token.length + i] !== token[i]) return false;
  return true;
}

/** True when the chunk ends with ESC[2J, optionally followed by cursor-home / scrollback-erase sequences. */
export function endsWithClear(bytes: Uint8Array): boolean {
  let end = bytes.length;
  for (let guard = 0; guard < 4; guard++) {
    if (endsWith(bytes, end, CLEAR)) return true;
    const trailing = AFTER_CLEAR.find((token) => endsWith(bytes, end, token));
    if (!trailing) return false;
    end -= trailing.length;
  }
  return false;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export class ClearJoiner {
  private open = false;

  constructor(private enabled: boolean) {}

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  /** True while a synchronized output is open (the caller arms a CLEAR_HOLD_MS timer calling end()). */
  get holding(): boolean {
    return this.open;
  }

  push(bytes: Uint8Array): Uint8Array {
    if (!this.enabled) return bytes;
    const clear = endsWithClear(bytes);
    if (clear) {
      if (this.open) return bytes;
      this.open = true;
      return concat(bytes, SYNC_START);
    }
    if (!this.open) return bytes;
    this.open = false;
    // The repaint and the end of the hold go to xterm in one write, so nothing is drawn in between.
    return concat(bytes, SYNC_END);
  }

  /** Ends a dangling synchronized output (nothing came after the clear); empty when none is open. */
  end(): Uint8Array {
    if (!this.open) return new Uint8Array(0);
    this.open = false;
    return SYNC_END;
  }
}
