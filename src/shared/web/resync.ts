// Seamless reconnect for the web terminal (pure, no DOM). A new connection replays the session's screen from the start;
// written into the xterm that already shows it, that would blank the screen first and, with a history the terminal
// already holds, put every line in the scrollback twice. So the replay is written as: reset + "synchronized
// output" on (xterm draws nothing until it ends: the old screen stays up), the replay, synchronized output off.

const ESC = '\x1b';
/**
 * A soft reset (it also ends synchronized output, so it comes first), synchronized output on (xterm draws nothing until it ends), then what a full reset does without ESC c: ESC c makes
 * the renderer clear its rows at once, which shows a blank frame. Soft reset, mouse / paste / focus modes off, normal
 * screen, scrollback and screen erased, cursor home.
 */
const RESET_SYNC =
  ESC +
  '[!p' +
  ESC +
  '[?2026h' +
  ESC +
  '[?1000l' +
  ESC +
  '[?1002l' +
  ESC +
  '[?1003l' +
  ESC +
  '[?1005l' +
  ESC +
  '[?1006l' +
  ESC +
  '[?1015l' +
  ESC +
  '[?1004l' +
  ESC +
  '[?2004l' +
  ESC +
  '[?9001l' +
  ESC +
  '[?1l' +
  ESC +
  '[?1049l' +
  ESC +
  '[3J' +
  ESC +
  '[2J' +
  ESC +
  '[H';
const SYNC_END = ESC + '[?2026l';
const encoder = new TextEncoder();
const RESET_SYNC_BYTES = encoder.encode(RESET_SYNC);
const SYNC_END_BYTES = encoder.encode(SYNC_END);

/** No replay output for this long after a chunk ends the resync (an old ptyhost sends no end-of-replay marker). */
export const RESYNC_QUIET_MS = 60;
/** The resync ends this long after it began, at the latest. */
export const RESYNC_MAX_MS = 800;

export class Resync {
  private resyncing = false;
  private started = false;
  private beganAt = 0;
  private lastAt = 0;

  /** The connection is ready: what arrives next is the replay. */
  begin(now: number): void {
    this.resyncing = true;
    this.started = false;
    this.beganAt = now;
    this.lastAt = now;
  }

  get active(): boolean {
    return this.resyncing;
  }

  /** What to write to the terminal for this chunk of output. */
  output(bytes: Uint8Array, now: number): Uint8Array[] {
    if (!this.resyncing) return [bytes];
    this.lastAt = now;
    if (this.started) return [bytes];
    this.started = true;
    return [RESET_SYNC_BYTES, bytes];
  }

  /** The replay is complete (marker or fallback): what to write to end it (nothing when no resync is running). */
  replayed(): Uint8Array[] {
    if (!this.resyncing) return [];
    const out = this.started ? [SYNC_END_BYTES] : [RESET_SYNC_BYTES, SYNC_END_BYTES];
    this.resyncing = false;
    this.started = false;
    return out;
  }

  /** Milliseconds until the fallback ends the resync, or null when none runs. */
  wait(now: number): number | null {
    if (!this.resyncing) return null;
    const at = Math.min(this.lastAt + RESYNC_QUIET_MS, this.beganAt + RESYNC_MAX_MS);
    return Math.max(0, at - now);
  }
}

// What a terminal types back on its own account (answers to the program's queries), not what a person typed.
const CPR = /^\x1b\[\??\d{1,5};\d{1,5}R$/;
const DEVICE_ATTRIBUTES = /^\x1b\[[?>]?\d{0,5}(?:;\d{1,5}){0,8}c$/;
const MODE_REPORT = /^\x1b\[\??\d{1,5};\d{1,2}\$y$/;
const TERMINAL_VERSION = /^\x1bP>\|[^\x1b]{0,100}\x1b\\$/;
const FOCUS = /^\x1b\[[IO]$/;
const COLOUR_REPORT = /^\x1b\][0-9]{1,3};[^\x07\x1b]{0,100}(?:\x07|\x1b\\)$/;

/** True for the terminal's own answers to a query (cursor position, device attributes, mode report, version, focus). */
export function isTerminalReply(text: string): boolean {
  if (text.length > 160 || text.charCodeAt(0) !== 0x1b) return false;
  return (
    CPR.test(text) ||
    DEVICE_ATTRIBUTES.test(text) ||
    MODE_REPORT.test(text) ||
    TERMINAL_VERSION.test(text) ||
    FOCUS.test(text) ||
    COLOUR_REPORT.test(text)
  );
}
