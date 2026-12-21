// What the web terminal does with a key before xterm sees it (pure: no DOM, no xterm). Everything not named here goes
// to xterm unchanged (arrows, Home/End, PgUp/PgDn, F-keys, Alt+key as ESC key, Tab, Shift+Tab, Esc), so a program such
// as Claude Code sees what a local terminal would send. Composition (IME, dead keys) is never touched.
import type { CtrlCDecider } from './ctrl-c.js';

export interface KeyInput {
  readonly type: string;
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly isComposing: boolean;
  readonly keyCode: number;
}

export type KeyAction =
  /** xterm handles it. */
  | { readonly kind: 'xterm' }
  /** Not sent, not handled (the browser may act: paste). */
  | { readonly kind: 'drop' }
  /** Send these bytes to the program instead of what xterm would send. */
  | { readonly kind: 'send'; readonly text: string }
  /** Copy the selection (and clear it). */
  | { readonly kind: 'copy' }
  /** Not sent; tell the user why (a hint at most once per CTRL_C_HINT_GAP_MS). */
  | { readonly kind: 'hint'; readonly hint: 'copy' | 'hold' };

export interface KeyState {
  readonly hasSelection: boolean;
  readonly nowMs: number;
  readonly decider: CtrlCDecider;
}

/** A newline in Claude Code's prompt (what its /terminal-setup makes terminals send for Shift+Enter). */
export const NEWLINE_KEY = '\x1b\r';

export function mapKey(e: KeyInput, state: KeyState): KeyAction {
  if (e.type !== 'keydown' || e.isComposing || e.keyCode === 229) return { kind: 'xterm' };
  const key = e.key.toLowerCase();
  if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey) && !e.altKey && !e.metaKey)
    return { kind: 'send', text: NEWLINE_KEY };
  if (!e.ctrlKey || e.altKey || e.metaKey) return { kind: 'xterm' };
  if (key === 'v') return { kind: 'drop' }; // the browser pastes; xterm's paste handling does the bracketing
  if (e.shiftKey)
    return key === 'c' && state.hasSelection ? { kind: 'copy' } : key === 'c' ? { kind: 'drop' } : { kind: 'xterm' };
  // Ctrl+C is as in Windows Terminal: it copies when xterm has a selection (and clears it), otherwise it is always
  // sent, with no hint of ours, whatever the timing and whatever the program copied. Ctrl+D, Ctrl+Z and Ctrl+\ keep the
  // earlier rule: not sent (they end or suspend a program), with a hint.
  if (key === 'c') return state.hasSelection ? { kind: 'copy' } : { kind: 'xterm' };
  if (key !== 'd' && key !== 'z' && key !== '\\') return { kind: 'xterm' };
  const action = state.decider.stopKey(state.nowMs);
  if (action === 'send') return { kind: 'xterm' };
  return { kind: 'hint', hint: action };
}
