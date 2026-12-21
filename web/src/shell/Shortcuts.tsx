// The keyboard: one keydown listener on the window (docs/design/web-ui-redesign-2026-12.md 4.7). The decision of what
// a key is lives in src/shared/web/shortcuts.ts; this file only looks at the focused element and acts. A key typed
// into an input, an editor, a dialog or the terminal is never taken, and a page that handled a key first (it called
// preventDefault) keeps it.
import { Kbd, Stack, Text } from '@mantine/core';
import { modals } from '@mantine/modals';
import { useEffect, useRef } from 'react';
import { SHORTCUT_HELP, shortcutFor, type KeyTarget } from '../../../src/shared/web/index';
import { visibleNav } from '../access';
import { useAct } from '../render/actions';
import { navigate, viewPath } from '../router';
import { currentActions, useCurrentPage } from './CurrentPage';
import { toggleSidebar } from './layout';
import { palette } from './spotlight';

/** Which kind of element has the keyboard. */
function targetOf(element: EventTarget | null): KeyTarget {
  if (!(element instanceof Element)) return 'page';
  if (element.closest('.xterm')) return 'terminal';
  if (element.closest('[role="dialog"], .mantine-Modal-root, .mantine-Popover-dropdown, .mantine-Menu-dropdown'))
    return 'dialog';
  const tag = element.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return 'input';
  if ((element as HTMLElement).isContentEditable || element.closest('[contenteditable="true"]')) return 'input';
  return 'page';
}

/** The place each "g" letter goes to (labels of the navigation's entries). */
const GO: Readonly<Record<string, string>> = {
  h: 'Home',
  s: 'Sessions',
  p: 'Projects',
  a: 'Agents',
  y: 'System',
  t: 'Settings',
};

export function openShortcutSheet(): void {
  modals.open({
    title: 'Keyboard shortcuts',
    children: (
      <Stack gap="sm">
        <div className="shortcut-list">
          {SHORTCUT_HELP.map((row) => (
            <ShortcutRow key={row.keys} keys={row.keys} does={row.does} />
          ))}
        </div>
        <Text size="xs" c="dimmed">
          Keys are ignored while you type and in the terminal.
        </Text>
      </Stack>
    ),
  });
}

function ShortcutRow({ keys, does }: { readonly keys: string; readonly does: string }) {
  return (
    <>
      <span>
        <Kbd>{keys}</Kbd>
      </span>
      <span>{does}</span>
    </>
  );
}

export function Shortcuts({ collapsed }: { readonly collapsed: boolean }) {
  const act = useAct();
  const currentPage = useCurrentPage();
  // The listener is added once; it reads what it needs from here.
  const latest = useRef({ act, currentPage, collapsed });
  latest.current = { act, currentPage, collapsed };

  useEffect(() => {
    let afterG = false;
    let timer: number | undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      const command = shortcutFor({
        key: event.key,
        ctrl: event.ctrlKey,
        shift: event.shiftKey,
        alt: event.altKey,
        meta: event.metaKey,
        target: targetOf(document.activeElement ?? event.target),
        afterG,
      });
      afterG = false;
      window.clearTimeout(timer);
      if (!command) return;
      const now = latest.current;
      switch (command.kind) {
        case 'palette':
          palette.toggle();
          break;
        case 'search': {
          const box = document.querySelector<HTMLInputElement>('.app-main input[placeholder^="Search"]');
          if (box) box.focus();
          else palette.open();
          break;
        }
        case 'sidebar':
          toggleSidebar(now.collapsed);
          break;
        case 'help':
          openShortcutSheet();
          break;
        case 'new': {
          const make = currentActions(now.currentPage()).find((a) => a.key === 'n');
          if (make) void now.act(make);
          else return;
          break;
        }
        case 'g':
          afterG = true;
          timer = window.setTimeout(() => (afterG = false), 1200);
          return;
        case 'go': {
          const entry = visibleNav().find((n) => n.label === GO[command.letter]);
          if (entry?.view) navigate(viewPath(entry.view));
          else return;
          break;
        }
      }
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.clearTimeout(timer);
    };
  }, []);
  return null;
}
