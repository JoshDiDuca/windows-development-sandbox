// Whether the sidebar shows icons only. The choice is kept in this browser; until it is made, the terminal's page is
// narrow (more columns) and every other page wide.
import { useSyncExternalStore } from 'react';

const KEY = 'sandbox.sidebar';
type Choice = 'icons' | 'wide' | null;

function read(): Choice {
  try {
    const value = window.localStorage.getItem(KEY);
    return value === 'icons' || value === 'wide' ? value : null;
  } catch {
    return null; // storage can be blocked: the default applies
  }
}

let choice: Choice = read();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Is the sidebar icons only? `bare` is the terminal page, which starts narrow. */
export function useSidebarCollapsed(bare: boolean): boolean {
  const current = useSyncExternalStore(subscribe, () => choice);
  return current === null ? bare : current === 'icons';
}

/** Flips the sidebar from what is shown now and remembers it. */
export function toggleSidebar(shownCollapsed: boolean): void {
  choice = shownCollapsed ? 'wide' : 'icons';
  try {
    window.localStorage.setItem(KEY, choice);
  } catch {
    /* kept for this visit only */
  }
  listeners.forEach((l) => l());
}
