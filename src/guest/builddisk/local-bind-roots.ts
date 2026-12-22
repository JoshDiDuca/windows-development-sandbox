// The record of the node_modules folders bound to local folders (<localDir>\local-binds\binds.txt, one root per line),
// read without the daemon: pure, so the worktree tidy and its tests can use it (local-binds.ts adds the unbinding).
import fs from 'node:fs';

const MAX_ROOTS = 500;

/** The roots in a binds.txt: plain absolute `...\node_modules` paths, no repeats, at most 500. */
export function parseLocalBinds(text: string): string[] {
  const roots = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const root = line.trim();
    if (/^[A-Za-z]:\\/.test(root) && !root.includes('..') && /\\node_modules$/i.test(root) && roots.size < MAX_ROOTS)
      roots.set(root.toLowerCase(), root);
  }
  return [...roots.values()];
}

/** The recorded roots; no record is no binds, any other read error is `known: false` (the caller keeps what it has). */
export async function readLocalBindRoots(file: string): Promise<{ readonly known: boolean; readonly roots: string[] }> {
  try {
    return { known: true, roots: parseLocalBinds(await fs.promises.readFile(file, 'utf8')) };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { known: true, roots: [] } : { known: false, roots: [] };
  }
}

/** True when a bound root lies inside the folder (case-insensitive, whole path segments, either slash). */
export function bindInside(folder: string, roots: readonly string[]): boolean {
  const prefix = folder.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() + '\\';
  return roots.some((r) => r.replace(/\//g, '\\').toLowerCase().startsWith(prefix));
}
