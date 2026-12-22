// Which git worktrees under <repo>\.worktrees may be removed when nothing can be lost from them: the branch is merged
// into the default branch, the tree is clean (only regenerable folders are ignored), nothing uses it and nobody touched
// it for 2 hours. Pure: the facts are gathered elsewhere, so this decision can be tested on plain data.

/** Ignored folders that a build recreates: a worktree whose only ignored files sit in these may be removed. */
export const REGENERABLE_FOLDERS: readonly string[] = [
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'bin',
  'obj',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
];

/** The index of the worktree must be older than this (nobody is working in it). */
export const MIN_QUIET_MS = 2 * 60 * 60 * 1000;

/** What was found about one worktree (see `git worktree list --porcelain` and `git status`). */
export interface WorktreeFacts {
  /** The main repository folder (the one whose .git is a directory). */
  readonly repo: string;
  /** The worktree folder, as `git worktree list --porcelain` prints it. */
  readonly path: string;
  readonly isMain: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
  readonly detached: boolean;
  /** The checked-out branch (short name), null when none. */
  readonly branch: string | null;
  /** `git status --porcelain=v1 -z --untracked-files=all` (see parseStatusZ): empty when the tree is clean. */
  readonly statusLines: readonly string[];
  /**
   * The `!! <path>` entries of `git status --porcelain=v1 -z --ignored=matching --untracked-files=all`. A folder
   * git ignored as a whole ends in `/` (the runner checks on disk that it is one); any other entry is a file.
   */
  readonly ignoredLines: readonly string[];
  /** The tip is an ancestor of the local default branch; null when it could not be told. */
  readonly merged: boolean | null;
  /** A stash entry names this branch (`On <branch>:` or `WIP on <branch>:`). */
  readonly stashed: boolean;
  /** A session or an exec in flight has its working folder inside the worktree. */
  readonly inUse: boolean;
  /** The running programs could be listed; false keeps the worktree. */
  readonly processesKnown: boolean;
  /** A running program's command line or executable lies inside the worktree (a dev server, a shell that cd'ed). */
  readonly programRunning: boolean;
  /** Milliseconds since the worktree's own index was written; null when it cannot be read. */
  readonly indexAgeMs: number | null;
  /** The build disk and the local binds could be read; false keeps the worktree. */
  readonly bindsKnown: boolean;
  /** A build disk or a local bind is active under the worktree. */
  readonly bound: boolean;
}

export interface WorktreeDecision {
  readonly remove: boolean;
  readonly reason: string;
}

const keep = (reason: string): WorktreeDecision => ({ remove: false, reason });

const slashes = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '');

/** True when `candidate` is a folder inside `<repo>\.worktrees\` (case-insensitive, whole path segments). */
export function insideWorktreesFolder(repo: string, candidate: string): boolean {
  const prefix = slashes(repo).toLowerCase() + '\\.worktrees\\';
  const path = slashes(candidate).toLowerCase();
  return path.startsWith(prefix) && path.length > prefix.length;
}

/**
 * The entries of `git status --porcelain=v1 -z`, each as `XY <path>`: NUL-separated, paths never quoted. A rename or
 * copy entry carries its origin as one more token, which is skipped.
 */
export function parseStatusZ(text: string): string[] {
  const tokens = text.split('\0');
  const entries: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.length < 4 || token[2] !== ' ') continue;
    entries.push(token);
    if (/[RC]/.test(token.slice(0, 2))) i++;
  }
  return entries;
}

/** The path of a `!! <path>` entry; null for any other entry. */
function ignoredPath(line: string): string | null {
  return line.startsWith('!! ') ? line.slice(3) : null;
}

/**
 * An ignored entry is regenerable only when it is a whole folder (git prints it with a trailing slash) whose own
 * name is on the list (case-sensitive). A file, or a folder inside one, never is: `src/build/x.env` and a file named
 * `bin` are kept.
 */
export function isRegenerable(ignored: string): boolean {
  if (!ignored.endsWith('/')) return false;
  const last = ignored.slice(0, -1).split('/').pop() ?? '';
  return REGENERABLE_FOLDERS.includes(last);
}

/** A subst drive: `letter:\` is the same folder as `target` (C:\Mirror\F). */
export interface SubstDrive {
  readonly letter: string;
  readonly target: string;
}

/** A folder of this PC (`host`) and where the sandbox shows it (`guest`): C:\Projects\X is F:\X. */
export interface MappedPlace {
  readonly host: string;
  readonly guest: string;
}

const MAX_SPELLINGS = 24;

const tidy = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '');

/** `folder` with its start `from` swapped for `to` (whole path segments, any case); null when not under `from`. */
function moved(folder: string, from: string, to: string): string | null {
  const f = tidy(from);
  const lower = folder.toLowerCase();
  if (f.length === 0 || (lower !== f.toLowerCase() && !lower.startsWith(f.toLowerCase() + '\\'))) return null;
  return tidy(to) + folder.slice(f.length);
}

/**
 * Every spelling of a folder, the folder itself first. One folder has several names in the sandbox: a mapped folder is
 * `C:\Projects\X` (guest) and `F:\X` (on the PC), and `F:\X` is `C:\Mirror\F\X` (the subst drive). Each relation
 * is followed in both directions until nothing new appears (at most 24 spellings), so a program may name
 * the folder in any of them. 8.3 short names are NOT normalised: a program only has its folder in that form when it was
 * started that way, and that is accepted as unseen.
 */
export function pathAliases(
  folder: string,
  subst: readonly SubstDrive[],
  places: readonly MappedPlace[] = [],
): string[] {
  const pairs: [string, string][] = [
    ...subst.map((d): [string, string] => [d.letter.replace(/:.*$/, '').toUpperCase() + ':', d.target]),
    ...places.map((p): [string, string] => [p.guest, p.host]),
  ];
  const seen = new Map<string, string>([[tidy(folder).toLowerCase(), tidy(folder)]]);
  const queue = [...seen.values()];
  for (let i = 0; i < queue.length; i++) {
    for (const [one, other] of pairs) {
      for (const next of [moved(queue[i], one, other), moved(queue[i], other, one)]) {
        if (next === null || seen.size >= MAX_SPELLINGS || seen.has(next.toLowerCase())) continue;
        seen.set(next.toLowerCase(), next);
        queue.push(next);
      }
    }
  }
  return [...seen.values()];
}

/** Whether a command line or executable path (any case, either slash) names the folder or something inside it. */
export function mentionsFolder(text: string, folder: string): boolean {
  const hay = text.replace(/\//g, '\\').toLowerCase();
  const needle = folder.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    // A longer name (`wt2`, `wt-old`) is another folder.
    if (!/[a-z0-9._-]/.test(hay[at + needle.length] ?? ' ')) return true;
  }
  return false;
}

/** Remove or keep, with the first reason that decided it. A fact that is unknown always means keep. */
export function decideWorktree(facts: WorktreeFacts): WorktreeDecision {
  if (facts.isMain) return keep('the main worktree');
  if (!insideWorktreesFolder(facts.repo, facts.path)) return keep('outside the .worktrees folder');
  if (facts.locked) return keep('locked');
  if (facts.prunable) return keep('prunable (git prunes it itself)');
  if (facts.detached || facts.branch === null) return keep('no branch (detached)');
  if (facts.merged === null) return keep('could not tell whether the branch is merged');
  if (!facts.merged) return keep('branch ' + facts.branch + ' is not merged');
  if (facts.statusLines.length > 0) return keep('has changes or untracked files');
  const blocking = facts.ignoredLines.map(ignoredPath).find((p) => p === null || !isRegenerable(p));
  if (blocking !== undefined) return keep('has an ignored file that a build would not recreate: ' + (blocking ?? '?'));
  if (facts.stashed) return keep('a stash entry names branch ' + facts.branch);
  if (facts.inUse) return keep('a session or exec is working inside it');
  if (!facts.processesKnown) return keep('could not list the running programs');
  if (facts.programRunning) return keep('a running program uses a path inside it');
  if (!facts.bindsKnown) return keep('could not read the build disk and bind status');
  if (facts.bound) return keep('a build disk or bind is active under it');
  if (facts.indexAgeMs === null) return keep('could not read when it was last used');
  if (facts.indexAgeMs < MIN_QUIET_MS) return keep('used in the last 2 hours');
  return { remove: true, reason: 'merged, clean and quiet' };
}
