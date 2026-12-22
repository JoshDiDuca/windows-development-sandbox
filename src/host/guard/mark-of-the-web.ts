// storage.markSandboxFiles: programs and scripts that appear or change in a project while a sandbox runs get Windows'
// "downloaded from the internet" mark (Zone.Identifier, zone 3), so SmartScreen and PowerShell's RemoteSigned policy
// stop a planted file from running on a double-click or a habit. Runs in the watcher; only the mark is written.
import fs from 'node:fs';
import path from 'node:path';
import { watchProject } from './project-watch.js';

/**
 * What Windows runs when you open it (not source files such as .js or .py: those need a program you choose). Not .dll:
 * a library is never opened by a double-click, and .NET Framework refuses to load a marked one, so net48 tests found
 * and ran 0 tests with exit 0.
 */
export const RISKY =
  /\.(exe|com|scr|pif|msi|msix|msp|appx|appxbundle|bat|cmd|ps1|psm1|psd1|vbs|vbe|wsf|wsh|hta|lnk|url|jar|reg|cpl|application|gadget|chm)$/i;
const MARK = '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=about:windows-development-sandbox\r\n';
/** Folders not worth watching closely (git's own files; dependency and build folders are still marked). */
const SKIP = /(^|[\\/])\.git([\\/]|$)/i;
const MAX_NAMED = 10;
/** Between two searches of the projects: a long build overflows the watch again and again. */
const SEARCH_REST_MS = 30000;

/** Marks one file if it is a program or script (and a plain file, not a link). Returns true when it marked it. */
export function markFromSandbox(file: string): boolean {
  if (!RISKY.test(file) || SKIP.test(file)) return false;
  try {
    const stat = fs.lstatSync(file);
    // Already marked: writing the mark again would fire another change event for this file, so every marked file was
    // marked (and reported) again every second for as long as the sandbox ran.
    if (!stat.isFile() || isMarked(file)) return false;
    fs.writeFileSync(file + ':Zone.Identifier', MARK);
    return true;
  } catch {
    return false;
  }
}

/** Has this file the mark? */
export function isMarked(file: string): boolean {
  try {
    return fs.readFileSync(file + ':Zone.Identifier', 'utf8').includes('ZoneId=3');
  } catch {
    return false;
  }
}

/**
 * The programs and scripts below `folder` that were made or changed since `since` (ms): what a watch that lost names
 * has to look at again. Only lists folders and reads file times, and never follows a link.
 */
async function programsChangedSince(folder: string, since: number): Promise<string[]> {
  const found: string[] = [];
  const folders = [folder];
  for (let dir = folders.pop(); dir !== undefined; dir = folders.pop()) {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // Deleted since: nothing in it can run.
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP.test(entry.name)) folders.push(full);
      } else if (entry.isFile() && RISKY.test(entry.name)) {
        const stat = await fs.promises.lstat(full).catch(() => null);
        // The time of the last change to the file or its details: a copied or unpacked file keeps its older mtime.
        if (stat && Math.max(stat.ctimeMs, stat.birthtimeMs, stat.mtimeMs) >= since) found.push(full);
      }
    }
  }
  return found;
}

/**
 * Watches the projects while the sandbox runs and marks what appears or changes. When Windows drops names because too
 * much changed at once, the project is searched for what was missed. Returns a function that stops it; its promise
 * ends when a search that was still needed is done.
 */
export function watchAndMark(
  projects: readonly string[],
  note: (message: string) => void = () => undefined,
): () => Promise<void> {
  const pending = new Set<string>();
  const search = new Map<string, number>();
  let searching: Promise<void> | null = null;
  let rest: NodeJS.Timeout | undefined;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const flush = (): void => {
    timer = undefined;
    const marked = [...pending].filter(markFromSandbox);
    pending.clear();
    if (marked.length)
      note(
        'marked as from the sandbox (SmartScreen asks before they run here): ' +
          marked
            .slice(0, MAX_NAMED)
            .map((f) => path.basename(f))
            .join(', ') +
          (marked.length > MAX_NAMED ? ' and ' + (marked.length - MAX_NAMED) + ' more' : ''),
      );
  };
  const later = (): void => {
    timer ??= setTimeout(flush, 1000);
  };
  // One search at a time. Names lost while one runs are looked for by another, after a rest (at once when stopping).
  const searchAll = async (): Promise<void> => {
    const due = [...search];
    search.clear();
    for (const [project, since] of due) {
      for (const file of await programsChangedSince(project, since)) pending.add(file);
      flush();
    }
  };
  const searchSoon = (): void => {
    if (searching || rest) return;
    searching = searchAll().finally(() => {
      searching = null;
      if (stopped) return;
      rest = setTimeout(() => {
        rest = undefined;
        if (search.size) searchSoon();
      }, SEARCH_REST_MS);
      rest.unref();
    });
  };
  const stops = projects.flatMap((project) => {
    try {
      return [
        watchProject(project, {
          changed: (_event, rel) => {
            if (!RISKY.test(rel) || SKIP.test(rel)) return;
            pending.add(path.join(project, rel));
            later();
          },
          missed: (since) => {
            search.set(project, since);
            searchSoon();
          },
        }),
      ];
    } catch {
      return [];
    }
  });
  return async () => {
    stopped = true;
    stops.forEach((stopWatching) => stopWatching());
    clearTimeout(timer);
    clearTimeout(rest);
    if (pending.size) flush();
    await searching;
    await searchAll();
  };
}
