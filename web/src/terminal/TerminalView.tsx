// xterm.js filling its area: fits on resize, sends keystrokes, shows the session's output. Terminal text goes only to
// xterm (no HTML); links in it open after a confirmation and clipboard writes (OSC 52) are not handled at all. The
// page drives it through a handle: search, font size, keys from the on-screen key row, focus.
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useComputedColorScheme } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import {
  CTRL_C_CONFIRM_MS,
  CTRL_C_COPY_HINT,
  CTRL_C_HINT,
  CTRL_C_HINT_GAP_MS,
  CtrlCDecider,
  classifyInput,
  hasClipboardWrite,
  TouchScroll,
} from '../../../src/shared/web/index';
import { TerminalConnection, type ConnectionState } from './connection';

const DARK = {
  background: '#0e1015',
  foreground: '#e6e8ee',
  cursor: '#e6e8ee',
  selectionBackground: '#3b4252',
  black: '#1a1d24',
  brightBlack: '#6c7383',
};
const LIGHT = {
  background: '#ffffff',
  foreground: '#1f2328',
  cursor: '#1f2328',
  selectionBackground: '#c7d2fe',
  black: '#1f2328',
  brightBlack: '#6e7781',
};

export const FONT_SIZES = [11, 12, 13, 14, 15, 16, 18, 20] as const;
/** A terminal in a hidden tab lets go of its session after this long. */
const HIDDEN_RELEASE_MS = 2 * 60_000;
/** Resizes are applied once the layout has been still this long. */
const FIT_SETTLE_MS = 120;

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

/** WebGL only on a real GPU: software WebGL (remote desktops, VMs) can hang the page; the DOM renderer is fine. */
function hasGoodWebgl(): boolean {
  try {
    return document.createElement('canvas').getContext('webgl2', { failIfMajorPerformanceCaveat: true }) !== null;
  } catch {
    return false;
  }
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
  const terminal = useRef<Terminal | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const send = useRef<(text: string) => void>(() => undefined);
  const canType = useRef(false);
  const reconnectNow = useRef<() => void>(() => undefined);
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
        backwards ? (search.current?.findPrevious(text) ?? false) : (search.current?.findNext(text) ?? false),
      clearFind: () => search.current?.clearDecorations(),
      type: (text) => send.current(text),
      setFontSize: (size) => {
        if (!terminal.current) return;
        terminal.current.options.fontSize = size;
        fit.current?.fit();
      },
      focus: () => terminal.current?.focus(),
      reconnect: () => reconnectNow.current(),
    }),
    [],
  );

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const fitter = new FitAddon();
    const finder = new SearchAddon();
    const term = new Terminal({
      fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, ui-monospace, Menlo, monospace',
      fontSize: startSize.current,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 10000,
      allowProposedApi: true,
      theme: startDark.current ? DARK : LIGHT,
      linkHandler: { activate: openLink },
    });
    term.loadAddon(fitter);
    term.loadAddon(finder);
    term.loadAddon(new WebLinksAddon(openLink));
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = '11';
    term.open(element);
    // A finger dragging up or down scrolls the scrollback (xterm has no touch scrolling); a tap still focuses.
    const touch = new TouchScroll();
    const rowPx = (): number => {
      const rows = element.querySelector('.xterm-rows')?.getBoundingClientRect().height;
      return rows && term.rows ? rows / term.rows : 16;
    };
    const onTouchStart = (e: TouchEvent): void => touch.start(e.touches.length, e.touches[0]?.clientY ?? 0);
    const onTouchMove = (e: TouchEvent): void => {
      const lines = touch.move(e.touches.length, e.touches[0]?.clientY ?? 0, rowPx());
      if (lines !== 0) term.scrollLines(lines);
      if (e.cancelable) e.preventDefault();
    };
    const onTouchEnd = (): void => touch.end();
    element.addEventListener('touchstart', onTouchStart, { passive: true });
    element.addEventListener('touchmove', onTouchMove, { passive: false });
    element.addEventListener('touchend', onTouchEnd);
    element.addEventListener('touchcancel', onTouchEnd);
    if (hasGoodWebgl()) {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      try {
        term.loadAddon(webgl);
      } catch {
        // WebGL can be unavailable in remote or software-rendered browsers; xterm keeps its DOM renderer.
        webgl.dispose();
      }
    }
    // Ctrl+C with text selected copies it, as everywhere else. Without one, CtrlCDecider decides: after a selection made
    // inside the program it is "copy" and not sent; otherwise a lone Ctrl+C is held and a second one soon after sent.
    const decider = new CtrlCDecider(true);
    let lastHintAt = Number.NEGATIVE_INFINITY;
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown' || !e.ctrlKey || e.shiftKey || e.altKey) return true;
      const key = e.key.toLowerCase();
      // Ctrl+D, Ctrl+Z and Ctrl+\ end or suspend a program like Ctrl+C: none of them is ever sent.
      if (key !== 'c' && key !== 'd' && key !== 'z' && key !== '\\') return true;
      if (key === 'c' && term.hasSelection()) {
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => undefined);
        term.clearSelection();
        return false;
      }
      const now = Date.now();
      const action = key === 'c' ? decider.ctrlC(now) : decider.stopKey(now);
      if (action === 'send') return true;
      if (now - lastHintAt >= CTRL_C_HINT_GAP_MS) {
        lastHintAt = now;
        showHint(action === 'copy' ? CTRL_C_COPY_HINT : CTRL_C_HINT);
      }
      return false;
    });
    // What the program sees decides whether the next Ctrl+C is "copy": see CtrlCDecider.
    const watchInput = (text: string): void => {
      const c = classifyInput(text);
      if (c.keys || c.mouse === 'click') decider.otherInput();
      else if (c.mouse === 'drag') decider.selection();
    };
    terminal.current = term;
    search.current = finder;
    fit.current = fitter;
    fitter.fit();

    let pendingOutputBytes = 0;
    let outputPaused = false;
    const connection = new TerminalConnection(sessionId, {
      state: (state, detail) => {
        if (state !== 'connected') {
          canType.current = false;
          term.options.disableStdin = true;
        } else {
          term.options.disableStdin = !canType.current;
          connectedHandler.current?.();
        }
        onState(state, detail);
      },
      readOnly: (value) => {
        canType.current = !value;
        term.options.disableStdin = value;
        // A look-only terminal must not raise the phone keyboard.
        if (term.textarea) {
          term.textarea.readOnly = value;
          if (value) {
            term.textarea.setAttribute('inputmode', 'none');
            term.textarea.blur();
          } else term.textarea.removeAttribute('inputmode');
        }
        readOnlyHandler.current?.(value);
      },
      output: (bytes) => {
        if (hasClipboardWrite(latin1.decode(bytes))) decider.selection();
        pendingOutputBytes += bytes.byteLength;
        if (!outputPaused && pendingOutputBytes > 2 * 1024 * 1024) {
          outputPaused = true;
          connection.pauseOutput(true);
        }
        term.write(bytes, () => {
          pendingOutputBytes = Math.max(0, pendingOutputBytes - bytes.byteLength);
          if (outputPaused && pendingOutputBytes < 512 * 1024) {
            outputPaused = false;
            connection.pauseOutput(false);
          }
        });
      },
      reset: () => term.reset(),
    });
    const encoder = new TextEncoder();
    const latin1 = new TextDecoder('latin1');
    send.current = (text) => {
      if (canType.current) connection.send(encoder.encode(text));
    };
    term.onData((text) => {
      watchInput(text);
      if (canType.current) connection.send(encoder.encode(text));
    });
    term.onBinary((text) => {
      watchInput(text);
      if (canType.current) connection.send(Uint8Array.from(text, (ch) => ch.charCodeAt(0)));
    });
    term.onResize(({ cols, rows }) => connection.resize(cols, rows));
    // Layout settles in bursts (fonts loading, a toolbar wrapping, the find bar): fit once it has settled, and only
    // when the size in cells really changes. Fitting on every notification sent a stream of resizes, and each one
    // repainted the whole screen for every viewer (the terminal blinked and bounced).
    let fitTimer: number | undefined;
    const refit = (): void => {
      window.clearTimeout(fitTimer);
      fitTimer = window.setTimeout(() => {
        const next = fitter.proposeDimensions();
        if (next && (next.cols !== term.cols || next.rows !== term.rows)) fitter.fit();
      }, FIT_SETTLE_MS);
    };
    const observer = new ResizeObserver(refit);
    observer.observe(element);
    // The terminal you click into is the one you look at: it takes over the session's size (typing already did), so
    // it is not left showing the screen at another viewer's size.
    const claim = (): void => connection.claim(term.cols, term.rows);
    term.textarea?.addEventListener('focus', claim);
    // A terminal nobody looks at lets go of the session after a while; it reconnects (and redraws) when shown again.
    // Closing the page closes it at once.
    let hiddenTimer: number | undefined;
    const onVisibility = (): void => {
      window.clearTimeout(hiddenTimer);
      if (document.hidden) hiddenTimer = window.setTimeout(() => connection.suspend(), HIDDEN_RELEASE_MS);
      else {
        connection.resume();
        connection.retryNow();
      }
    };
    const onOnline = (): void => connection.retryNow();
    reconnectNow.current = () => connection.retryNow();
    const onPageHide = (event: PageTransitionEvent): void => {
      if (event.persisted) connection.suspend();
      else connection.close();
    };
    const onPageShow = (event: PageTransitionEvent): void => {
      if (event.persisted) connection.resume();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);

    onReady(() => connection.close());
    // Open once the fonts and layout have settled, so the first size sent is the final one (a second, corrected size
    // makes the agent redraw).
    let disposed = false;
    void document.fonts.ready.then(() =>
      window.requestAnimationFrame(() => {
        if (disposed) return;
        fitter.fit();
        connection.open(term.cols, term.rows);
        if (!term.textarea?.readOnly) term.focus();
      }),
    );
    return () => {
      disposed = true;
      element.removeEventListener('touchstart', onTouchStart);
      element.removeEventListener('touchmove', onTouchMove);
      element.removeEventListener('touchend', onTouchEnd);
      element.removeEventListener('touchcancel', onTouchEnd);
      window.removeEventListener('online', onOnline);
      reconnectNow.current = () => undefined;
      window.clearTimeout(hiddenTimer);
      window.clearTimeout(fitTimer);
      term.textarea?.removeEventListener('focus', claim);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
      observer.disconnect();
      connection.close();
      term.dispose();
      terminal.current = null;
      search.current = null;
      fit.current = null;
      send.current = () => undefined;
    };
  }, [sessionId, onState, onReady]);

  useEffect(() => {
    if (terminal.current) terminal.current.options.theme = dark ? DARK : LIGHT;
  }, [dark]);

  // The padding sits on the outer box and the terminal fills the inner one: fitting measures the inner box, so the last
  // row is never cut off.
  return (
    <div className="terminal-host">
      <div ref={host} className="terminal-fit" />
    </div>
  );
});
