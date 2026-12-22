// Removes the merged, clean, quiet worktrees under <repo>\.worktrees (the decision is guest/hygiene/worktrees.ts).
// The work itself, with nothing of the daemon in it. The daemon step (worktree-tidy.ts) runs it before the repo's
// git gc, on the quiet trigger only (the throttled delete is too slow for a close).
// Everything here is async: the daemon never blocks. The branch of a removed worktree is always kept.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  decideWorktree,
  insideWorktreesFolder,
  isRegenerable,
  mentionsFolder,
  parseStatusZ,
  pathAliases,
  type MappedPlace,
  type SubstDrive,
  type WorktreeFacts,
} from './worktrees.js';

/** The whole removal pass of one repo on the quiet trigger. */
export const WORKTREE_BUDGET_MS = 5 * 60 * 1000;
/** Between two folders of the throttled delete. */
const PAUSE_MS = 100;
const GIT_MS = 30000;

/** What the runner needs from the daemon and the disk: replaceable, so a test can run it on a plain temp repo. */
export interface TidyDeps {
  readonly git: string;
  /** A session or an exec in flight works inside this folder. */
  inUse(folder: string): boolean;
  /** Whether a build disk or bind is active under this folder: known=false when that cannot be told. */
  binds(folder: string): Promise<{ readonly known: boolean; readonly bound: boolean }>;
  /** The subst drives (F: is C:\Mirror\F): a program may name a worktree through any spelling. */
  readonly subst: readonly SubstDrive[];
  /** The folders mapped from the PC (guest path and PC path): C:\Projects\X is F:\X. */
  readonly places: readonly MappedPlace[];
  /** The command line and executable path of every running program, one per entry; null when they cannot be listed. */
  processes(): Promise<string[] | null>;
  /** The heavy slot (null: none came free, the pass is skipped). */
  slot(): Promise<{ release(): Promise<void> } | null>;
  now(): number;
  /** One line for the daemon log. */
  report(message: string): void;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Listed {
  readonly path: string;
  readonly isMain: boolean;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly locked: boolean;
  readonly prunable: boolean;
}

/** `git worktree list --porcelain`: blocks separated by an empty line, the first one is the main worktree. */
export function parseWorktreeList(text: string): Listed[] {
  const listed: Listed[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/).filter((l) => l.length > 0);
    const first = lines.find((l) => l.startsWith('worktree '));
    if (!first) continue;
    const ref = lines.find((l) => l.startsWith('branch '));
    listed.push({
      path: first.slice('worktree '.length).trim().replace(/\//g, '\\'),
      isMain: listed.length === 0,
      branch: ref
        ? ref
            .slice('branch '.length)
            .trim()
            .replace(/^refs\/heads\//, '')
        : null,
      detached: lines.includes('detached'),
      locked: lines.some((l) => l === 'locked' || l.startsWith('locked ')),
      prunable: lines.some((l) => l === 'prunable' || l.startsWith('prunable ')),
    });
  }
  return listed;
}

/** A program's exit code and output, without blocking (ended after GIT_MS). */
function runProgram(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(file, [...args], {
      env,
      windowsHide: true,
      timeout: GIT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => (stdout += c.length > 4e6 ? '' : c));
    child.stderr?.on('data', (c: string) => (stderr += c.length > 4e6 ? '' : c));
    child.once('error', (e) => resolve({ status: -1, stdout: '', stderr: e.message }));
    child.once('close', (code) => resolve({ status: code ?? -1, stdout, stderr }));
  });
}

class Git {
  constructor(
    private readonly exe: string,
    private readonly cwd: string,
  ) {}

  run(args: readonly string[], cwd: string = this.cwd): Promise<{ status: number; stdout: string; stderr: string }> {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT']) delete env[name];
    return runProgram(this.exe, ['-C', cwd, '-c', 'core.safecrlf=false', ...args], env);
  }
}

/** The local default branch: the target of origin/HEAD when it exists locally, else main, else master; null: none. */
async function defaultBranch(git: Git): Promise<string | null> {
  const origin = await git.run(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  const names = [
    ...(origin.status === 0 ? [origin.stdout.trim().replace(/^refs\/remotes\/origin\//, '')] : []),
    'main',
    'master',
  ].filter((n) => n.length > 0);
  for (const name of names) {
    if ((await git.run(['rev-parse', '--verify', '--quiet', 'refs/heads/' + name])).status === 0) return name;
  }
  return null;
}

/** Ignored entries from `git status --ignored`: only the `!! ` lines. */
const ignoredOnly = (lines: readonly string[]): string[] => lines.filter((l) => l.startsWith('!! '));

/** A folder entry (trailing slash) that is not a real folder on disk (a link, a file, gone) loses its slash: kept. */
async function confirmFolders(wt: string, entries: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('/')) {
      out.push(entry);
      continue;
    }
    const stat = await fs.promises.lstat(path.join(wt, ...entry.slice(3, -1).split('/'))).catch(() => null);
    out.push(stat?.isDirectory() && !stat.isSymbolicLink() ? entry : entry.slice(0, -1));
  }
  return out;
}

async function gatherFacts(
  git: Git,
  repo: string,
  entry: Listed,
  base: string,
  stashes: string,
  deps: TidyDeps,
): Promise<WorktreeFacts> {
  const plain = await git.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], entry.path);
  const all = await git.run(
    ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all'],
    entry.path,
  );
  let merged: boolean | null = null;
  if (entry.branch) {
    const m = await git.run(['merge-base', '--is-ancestor', 'refs/heads/' + entry.branch, 'refs/heads/' + base]);
    merged = m.status === 0 ? true : m.status === 1 ? false : null;
  }
  const lines = (text: string): string[] => text.split(/\r?\n/).filter((l) => l.length > 0);
  const stashed =
    entry.branch !== null &&
    lines(stashes).some((l) => l.includes('On ' + entry.branch + ':') || l.includes('WIP on ' + entry.branch + ':'));
  const binds = await deps.binds(entry.path);
  return {
    repo,
    path: entry.path,
    isMain: entry.isMain,
    locked: entry.locked,
    prunable: entry.prunable,
    detached: entry.detached,
    branch: entry.branch,
    // A status that failed is not "clean": a made-up line keeps the worktree.
    statusLines: plain.status === 0 ? parseStatusZ(plain.stdout) : ['? status failed'],
    ignoredLines: all.status === 0 ? await confirmFolders(entry.path, ignoredOnly(parseStatusZ(all.stdout))) : ['!! ?'],
    merged,
    stashed,
    inUse: deps.inUse(entry.path),
    // The running programs are listed later, only for a worktree that passes every other check.
    processesKnown: true,
    programRunning: false,
    indexAgeMs: await indexAge(repo, entry.path, deps.now()),
    bindsKnown: binds.known,
    bound: binds.bound,
  };
}

/** How long ago the worktree's own index was written (its git folder is named in the worktree's .git file). */
async function indexAge(repo: string, wt: string, now: number): Promise<number | null> {
  const text = await fs.promises.readFile(path.join(wt, '.git'), 'utf8').catch(() => null);
  const match = text === null ? null : /^gitdir:\s*(.+)$/m.exec(text);
  if (!match) return null;
  const admin = path.resolve(wt, match[1].trim());
  // It must be the repo's own worktrees folder, never a path the worktree's file made up.
  if (!insideWorktreesAdmin(repo, admin)) return null;
  const stat = await fs.promises.stat(path.join(admin, 'index')).catch(() => null);
  return stat ? Math.max(0, now - stat.mtimeMs) : null;
}

function insideWorktreesAdmin(repo: string, admin: string): boolean {
  const prefix = path.join(repo, '.git', 'worktrees') + path.sep;
  return (admin + path.sep).toLowerCase().startsWith(prefix.toLowerCase());
}

/**
 * Deletes the regenerable ignored folders of a worktree one child at a time, with a pause between. False when the
 * budget ran out first (the next pass goes on) or something in the way was a link (nothing is followed).
 */
async function clearIgnored(
  wt: string,
  ignoredLines: readonly string[],
  deadline: number,
  deps: TidyDeps,
): Promise<boolean> {
  for (const line of ignoredOnly(ignoredLines)) {
    if (!isRegenerable(line.slice(3))) return false;
    const rel = line.slice(3, -1);
    const target = path.join(wt, ...rel.split('/'));
    if (!(await noLinkPath(wt, target))) return false;
    const stat = await fs.promises.lstat(target).catch(() => null);
    if (!stat) continue;
    const children = stat.isDirectory() ? await fs.promises.readdir(target).catch(() => [] as string[]) : [];
    for (const child of children) {
      if (deps.now() > deadline) return false;
      await fs.promises.rm(path.join(target, child), { recursive: true, force: true });
      await sleep(PAUSE_MS);
    }
    await fs.promises.rm(target, { recursive: true, force: true });
  }
  return true;
}

/** Every existing component from the worktree down to the target is a plain folder or file. */
async function noLinkPath(root: string, target: string): Promise<boolean> {
  const parts = path.relative(root, target).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.promises.lstat(current).catch(() => null);
    if (stat === null) return true;
    if (stat.isSymbolicLink()) return false;
  }
  const top = await fs.promises.lstat(root).catch(() => null);
  return top !== null && !top.isSymbolicLink();
}

const keptReported = new Set<string>();

function keptOnce(wt: string, reason: string, deps: TidyDeps): void {
  const key = wt.toLowerCase();
  if (keptReported.has(key)) return;
  keptReported.add(key);
  deps.report('kept ' + wt + ': ' + reason);
}

/** One repo: every worktree under <repo>\.worktrees that may go, within the budget. Returns how many were removed. */
export async function tidyWorktrees(
  repo: string,
  deps: TidyDeps,
  budgetMs: number = WORKTREE_BUDGET_MS,
): Promise<number> {
  const deadline = deps.now() + budgetMs;
  const git = new Git(deps.git, repo);
  const list = await git.run(['worktree', 'list', '--porcelain']);
  if (list.status !== 0) return 0;
  const all = parseWorktreeList(list.stdout);
  // The folder names are compared in the form git prints (a short or mapped path of the same folder differs).
  const root = all[0]?.path ?? repo;
  const candidates = all.filter((w) => !w.isMain && insideWorktreesFolder(root, w.path));
  if (candidates.length === 0) return 0;
  const base = await defaultBranch(git);
  if (!base) return 0;
  const stashes = (await git.run(['stash', 'list', '--format=%gd%x09%gs'])).stdout;
  // The running programs, listed at most once per pass and only when a worktree has passed every other check.
  let running: string[] | null | undefined;
  let removed = 0;
  for (const entry of candidates) {
    if (deps.now() > deadline) break;
    const facts = await gatherFacts(git, root, entry, base, stashes, deps);
    let decision = decideWorktree(facts);
    if (decision.remove) {
      running ??= await deps.processes();
      const names = pathAliases(entry.path, deps.subst, deps.places);
      decision = decideWorktree({
        ...facts,
        processesKnown: running !== null,
        programRunning: running !== null && running.some((text) => names.some((name) => mentionsFolder(text, name))),
      });
    }
    if (!decision.remove) {
      keptOnce(entry.path, decision.reason, deps);
      continue;
    }
    const slot = await deps.slot();
    if (!slot) return removed;
    try {
      if (!(await clearIgnored(entry.path, facts.ignoredLines, deadline, deps))) {
        keptOnce(entry.path, 'its build folders were not all cleared in time (the next pass goes on)', deps);
        continue;
      }
      // Without --force: git checks again that the tree is clean, and refuses if it is not.
      const gone = await git.run(['worktree', 'remove', entry.path]);
      if (gone.status === 0) {
        removed++;
        deps.report(
          'Removed merged worktree ' + entry.path + ' (branch ' + entry.branch + ', merged into ' + base + ')',
        );
      } else keptOnce(entry.path, 'git refused to remove it: ' + gone.stderr.trim().slice(0, 200), deps);
    } finally {
      await slot.release();
    }
  }
  return removed;
}
