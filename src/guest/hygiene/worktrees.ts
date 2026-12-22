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
  /** `git status --porcelain=v1 --untracked-files=all`: empty when the tree is clean. */
  readonly statusLines: readonly string[];
  /** `git status --porcelain=v1 --ignored=matching --untracked-files=all`, only its `!! <path>` lines. */
  readonly ignoredLines: readonly string[];
  /** The tip is an ancestor of the local default branch; null when it could not be told. */
  readonly merged: boolean | null;
  /** A stash entry names this branch (`On <branch>:` or `WIP on <branch>:`). */
  readonly stashed: boolean;
  /** A session or an exec in flight has its working folder inside the worktree. */
  readonly inUse: boolean;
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

/** The path of a `!! <path>` status line, without git's quotes; null for any other line. */
function ignoredPath(line: string): string | null {
  if (!line.startsWith('!! ')) return null;
  const raw = line.slice(3).trim();
  return raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
}

/** An ignored path is regenerable when one of its folders (in any folder of the tree) is on the list. */
export function isRegenerable(ignored: string): boolean {
  return ignored
    .split(/[\\/]/)
    .filter((s) => s.length > 0)
    .some((s) => REGENERABLE_FOLDERS.includes(s));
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
  if (!facts.bindsKnown) return keep('could not read the build disk and bind status');
  if (facts.bound) return keep('a build disk or bind is active under it');
  if (facts.indexAgeMs === null) return keep('could not read when it was last used');
  if (facts.indexAgeMs < MIN_QUIET_MS) return keep('used in the last 2 hours');
  return { remove: true, reason: 'merged, clean and quiet' };
}
