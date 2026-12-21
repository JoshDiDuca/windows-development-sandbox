// xterm.js filling its area: fits on resize, sends keystrokes, shows the session's output. Terminal text goes only to
// xterm (no HTML); links in it open after a confirmation and clipboard writes (OSC 52) are not handled at all. The
// page drives it through a handle: search, font size, keys from the on-screen key row, focus. The terminal itself
// (xterm, its socket, its output queue) lives in live-terminals.ts and outlives this view: leaving the page and
// coming back shows the same terminal.
import { useComputedColorScheme } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import {
  CTRL_C_CONFIRM_MS,
  CTRL_C_COPY_HINT,
  CTRL_C_HINT,
  CTRL_C_HINT_GAP_MS,
  STOP_KEY_HINT,
} from '../../../src/shared/web/index';
import { type ConnectionState } from './connection';
import { acquireTerminal, destroyTerminal, DARK, LIGHT, releaseTerminal, type LiveTerminal } from './live-terminals';

export const FONT_SIZES = [11, 12, 13, 14, 15, 16, 18, 20] as const;

export interface TerminalHandle {
  /** Finds text in the scrollback, forwards or backwards; false when there is none. */
  find(text: string, backwards?: boolean): boolean;
  clearFind(): void;
  /** Types these bytes into the session (the key row). */
  type(text: string): void;
  setFontSize(size: number): void;
  focus(): void;
  /** Tries the connection again now (after it gave up). */
  reconnect(): void;
}

interface TerminalViewProps {
  readonly sessionId: string;
  readonly fontSize: number;
  readonly onState: (state: ConnectionState, detail?: string) => void;
  /** Called with a function that ends the connection (detach). */
  readonly onReady: (detach: () => void) => void;
  /** True while the session only lets this browser look. */
  readonly onReadOnly?: (readOnly: boolean) => void;
  /** The session has answered at least once. */
  readonly onConnected?: () => void;
}

/** Tells the user why a Ctrl+C was not sent; one notice at a time. */
function showHint(message: string): void {
  notifications.hide('ctrl-c');
  notifications.show({ id: 'ctrl-c', message, autoClose: CTRL_C_CONFIRM_MS });
}

function openLink(_event: MouseEvent, uri: string): void {
  if (!/^https?:\/\//i.test(uri)) return;
  if (window.confirm('Open this link in a new tab?\n\n' + uri.slice(0, 300)))
    window.open(uri, '_blank', 'noopener,noreferrer');
}

export const TerminalView = forwardRef<TerminalHandle, TerminalViewProps>(function TerminalView(
  { sessionId, fontSize, onState, onReady, onReadOnly, onConnected },
  ref,
) {
  const host = useRef<HTMLDivElement>(null);
  const live = useRef<LiveTerminal | null>(null);
  const readOnlyHandler = useRef(onReadOnly);
  readOnlyHandler.current = onReadOnly;
  const connectedHandler = useRef(onConnected);
  connectedHandler.current = onConnected;
  // Dark or light follows the app (which follows the operating system or the toggle).
  const dark = useComputedColorScheme('dark') === 'dark';
  const startDark = useRef(dark);
  const startSize = useRef(fontSize);

  useImperativeHandle(
    ref,
    () => ({
      find: (text, backwards = false) =>
        backwards ? (live.current?.finder.findPrevious(text) ?? false) : (live.current?.finder.findNext(text) ?? false),
      clearFind: () => live.current?.finder.clearDecorations(),
      type: (text) => live.current?.type(text),
      setFontSize: (size) => live.current?.setFontSize(size),
      focus: () => live.current?.term.focus(),
      reconnect: () => live.current?.reconnect(),
    }),
    [],
  );

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const terminal = acquireTerminal(sessionId, {
      fontSize: startSize.current,
      dark: startDark.current,
      openLink,
    });
    live.current = terminal;
    let lastHintAt = Number.NEGATIVE_INFINITY;
    terminal.attach(
      element,
      {
        state: onState,
        readOnly: (value) => readOnlyHandler.current?.(value),
        connected: () => connectedHandler.current?.(),
        hint: (kind, stopKey) => {
          const now = Date.now();
          if (now - lastHintAt < CTRL_C_HINT_GAP_MS) return;
          lastHintAt = now;
          showHint(kind === 'copy' ? CTRL_C_COPY_HINT : stopKey ? STOP_KEY_HINT : CTRL_C_HINT);
        },
      },
      startSize.current,
      startDark.current,
    );
    onReady(() => destroyTerminal(sessionId));
    return () => {
      live.current = null;
      releaseTerminal(terminal);
    };
  }, [sessionId, onState, onReady]);

  useEffect(() => {
    if (live.current) live.current.term.options.theme = dark ? DARK : LIGHT;
  }, [dark]);

  // The padding sits on the outer box and the terminal fills the inner one: fitting measures the inner box, so the last
  // row is never cut off.
  return (
    <div className="terminal-host">
      <div ref={host} className="terminal-fit" />
    </div>
  );
});
