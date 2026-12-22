// storage.markSandboxFiles: programs and scripts that appear or change in a project while a sandbox runs get Windows'
// "downloaded from the internet" mark (Zone.Identifier, zone 3), so SmartScreen and PowerShell's RemoteSigned policy
// stop a planted file from running on a double-click or a habit. Runs in the watcher; only the mark is written.
import fs from 'node:fs';
import path from 'node:path';
import { MissedChanges } from './missed-changes.js';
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

/** Gone since it was listed: nothing there can run. */
function isGone(e: unknown): boolean {
  return (e as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * The programs and scripts below `folder` that were made or changed since `since` (ms): what a watch that lost names
 * has to look at again. Only lists folders and reads file times, and never follows a link. `complete` is false when
 * something could not be looked at.
 */
async function programsChangedSince(folder: string, since: number): Promise<{ files: string[]; complete: boolean }> {
  const files: string[] = [];
  let complete = true;
  const folders = [folder];
  for (let dir = folders.pop(); dir !== undefined; dir = folders.pop()) {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e) {
      complete &&= isGone(e);
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP.test(entry.name)) folders.push(full);
      } else if (entry.isFile() && RISKY.test(entry.name)) {
        try {
          const stat = await fs.promises.lstat(full);
          // The time of the last change to the file or its details: a copied or unpacked file keeps its older mtime.
          if (Math.max(stat.ctimeMs, stat.birthtimeMs, stat.mtimeMs) >= since) files.push(full);
        } catch (e) {
          complete &&= isGone(e);
        }
      }
    }
  }
  return { files, complete };
}

export interface Marking {
  /** Ends the watches; resolves when a search that was still needed is done. */
  readonly stop: () => Promise<void>;
  /** Whether programs may still be unmarked because Windows dropped names. */
  readonly owed: () => boolean;
}

/**
 * Watches the projects while the sandbox runs and marks what appears or changes. When Windows drops names because too
 * much changed at once, the project is searched for them (missed-changes.ts says when). A file that has the mark is
 * never written again: written over in place it keeps the mark, and one put in its place comes without and is marked.
 */
export function watchAndMark(
  projects: readonly string[],
  note: (message: string) => void = () => undefined,
  /** Runs a marking round (the watcher times it). */
  round: (work: () => void) => void = (work) => work(),
): Marking {
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  const mark = (files: readonly string[]): void => {
    const marked = files.filter(markFromSandbox);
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
  const flush = (): void => {
    timer = undefined;
    const files = [...pending];
    pending.clear();
    round(() => mark(files));
  };
  const missed = new MissedChanges(async (project, since) => {
    const { files, complete } = await programsChangedSince(project, since);
    round(() => mark(files));
    const unmarked = files.filter((f) => !isMarked(f) && fs.existsSync(f)).length;
    if (unmarked) note(unmarked + ' programs from the sandbox could not be marked in ' + project);
    return complete && !unmarked;
  });
  const stops = projects.flatMap((project) => {
    try {
      missed.follow(project);
      return [
        watchProject(project, {
          changed: (_event, rel) => {
            missed.changed(project);
            if (!RISKY.test(rel) || SKIP.test(rel)) return;
            pending.add(path.join(project, rel));
            timer ??= setTimeout(flush, 1000);
          },
          missed: () => missed.lost(project),
        }),
      ];
    } catch {
      return [];
    }
  });
  return {
    stop: async () => {
      stops.forEach((stopWatching) => stopWatching());
      clearTimeout(timer);
      if (pending.size) flush();
      await missed.close();
    },
    owed: () => missed.owed(),
  };
}
