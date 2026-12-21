// The web UI's keyboard shortcuts as a decision: which command a key press is, or none. Pure (no DOM), so the browser
// and the self-test share it. The rule that matters: a key typed into an input, an editor, a dialog or the terminal is
// never taken, and only Ctrl Shift K reaches the palette from the terminal.

/** What the focused element is, as far as keys are concerned. */
export type KeyTarget = 'page' | 'input' | 'terminal' | 'dialog';

export interface KeyPress {
  readonly key: string;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly meta: boolean;
  readonly target: KeyTarget;
  /** A "g" was pressed a moment ago (the first key of a go-to pair). */
  readonly afterG: boolean;
}

export type ShortcutCommand =
  | { readonly kind: 'palette' }
  | { readonly kind: 'search' }
  | { readonly kind: 'sidebar' }
  | { readonly kind: 'help' }
  | { readonly kind: 'new' }
  | { readonly kind: 'g' }
  | { readonly kind: 'go'; readonly letter: string };

/** The letters after "g", in the order the shortcuts sheet lists them. */
export const GO_LETTERS = ['h', 's', 'p', 'a', 'y', 't'] as const;

/** One row of the shortcuts sheet. */
export interface ShortcutHelp {
  readonly keys: string;
  readonly does: string;
}

export const SHORTCUT_HELP: readonly ShortcutHelp[] = [
  { keys: 'Ctrl K', does: 'Search pages, settings and actions' },
  { keys: 'Ctrl Shift K', does: 'Search, also inside a terminal' },
  { keys: '/', does: 'Search this page' },
  { keys: 'g then h s p a y t', does: 'Go to Home, Sessions, Projects, Agents, System, Settings' },
  { keys: 'n', does: 'New session' },
  { keys: 'j k  ↑ ↓  Enter', does: 'Move in a list, open' },
  { keys: '[', does: 'Narrow or widen the sidebar' },
  { keys: '?', does: 'This sheet' },
  { keys: 'Esc', does: 'Close a dialog or menu' },
];

/** The command this key press is, or null to leave it to the page (and the terminal). */
export function shortcutFor(press: KeyPress): ShortcutCommand | null {
  const k = press.key.length === 1 ? press.key.toLowerCase() : press.key;
  if (press.meta || press.alt) return null;
  if (press.ctrl) {
    if (k !== 'k') return null;
    // Ctrl K belongs to the terminal's shell (kill line); Ctrl Shift K is ours everywhere.
    if (press.shift) return { kind: 'palette' };
    return press.target === 'terminal' ? null : { kind: 'palette' };
  }
  // Single keys: never while typing, in a dialog or in the terminal.
  if (press.target !== 'page') return null;
  if (press.afterG) return (GO_LETTERS as readonly string[]).includes(k) ? { kind: 'go', letter: k } : null;
  switch (press.key) {
    case '/':
      return { kind: 'search' };
    case '[':
      return { kind: 'sidebar' };
    case '?':
      return { kind: 'help' };
    case 'n':
      return { kind: 'new' };
    case 'g':
      return { kind: 'g' };
    default:
      return null;
  }
}
