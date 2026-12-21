// Whether a folder holds files git tracks: those never go to the build disk (edits to tracked files must reach the PC).
// It fails closed: only "git ran and listed nothing", or "there is no repository here", means nothing is tracked.
// One `git ls-files` answers every folder of a repository at once, and the answer is remembered while the repository's
// index and HEAD are unchanged. Pure of the guest runtime (the caller passes git's path): the self-test imports it.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { z } from 'zod';
import { readValid, writeJsonAtomic } from '../../shared/io/json.js';

const GIT_MS = 20_000;
const CHUNK = 100;

/** The environment git runs in: the agent's own GIT_* variables (GIT_DIR under access "none") would mislead it. */
export function cleanGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!k.toUpperCase().startsWith('GIT_')) clean[k] = v;
  return clean;
}

interface GitRun {
  readonly ok: boolean;
  readonly out: string;
  readonly err: string;
}

function runGit(git: string, repo: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<GitRun> {
  return new Promise((resolve) => {
    execFile(
      git,
      ['-c', 'safe.directory=*', '-C', repo, ...args],
      { windowsHide: true, timeout: GIT_MS, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', env: cleanGitEnv(env) },
      (error, stdout, stderr) => resolve({ ok: !error, out: String(stdout), err: String(stderr) }),
    );
  });
}

/** `git ls-files -- <name>` in the folder's parent (a plugin that is its own repository is seen): true unless empty. */
export async function hasTrackedFiles(
  git: string,
  folder: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  const r = await runGit(git, path.dirname(folder), ['ls-files', '--', path.basename(folder)], env);
  if (r.ok) return r.out.trim() !== '';
  // Not a repository at all: nothing is tracked. Anything else (a timeout, a crash, no git) means "cannot say".
  return !/not a git repository/i.test(r.err);
}

/** The folder that is the repository holding `rel`: the project root, or a nested folder with its own `.git`. */
export function repoOf(root: string, rel: string): string {
  const parts = rel.split(/[\\/]/).filter(Boolean);
  let best = root;
  for (let i = 1; i < parts.length; i++) {
    const dir = path.join(root, ...parts.slice(0, i));
    if (fs.existsSync(path.join(dir, '.git'))) best = dir;
  }
  return best;
}

const CacheSchema = z.object({
  repos: z.record(z.string(), z.object({ key: z.string(), folders: z.record(z.string(), z.boolean()) })),
});

/** Changes whenever the repository's tracked files can have changed; null when it cannot be told (no cache then). */
export function repoKey(repo: string): string | null {
  try {
    const dotGit = path.join(repo, '.git');
    if (!fs.statSync(dotGit).isDirectory()) return null; // a worktree or submodule pointer: ask git every time
    const index = fs.statSync(path.join(dotGit, 'index')).mtimeMs;
    const head = fs.readFileSync(path.join(dotGit, 'HEAD'), 'utf8').trim().slice(0, 200);
    return index + '|' + head;
  } catch {
    return null; // no repository, or not readable
  }
}

/**
 * For each relative folder of the project: whether it holds tracked files (true: it stays on the share). `cacheFile`
 * keeps the answers between boots. A folder whose parent is missing counts as tracked (nothing is made there).
 */
export async function trackedFolders(
  git: string,
  root: string,
  rels: readonly string[],
  cacheFile: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Map<string, boolean>> {
  const answers = new Map<string, boolean>();
  const cache = readValid(CacheSchema, cacheFile) ?? { repos: {} };
  let changed = false;
  const byRepo = new Map<string, string[]>();
  for (const rel of rels) {
    if (!fs.existsSync(path.dirname(path.join(root, rel)))) {
      answers.set(rel, true);
      continue;
    }
    const repo = repoOf(root, rel);
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), rel]);
  }
  for (const [repo, list] of byRepo) {
    const cacheName = repo.toLowerCase();
    const key = repoKey(repo);
    const known = key !== null && cache.repos[cacheName]?.key === key ? cache.repos[cacheName].folders : {};
    const rest: string[] = [];
    for (const rel of list) {
      const hit = known[rel.toLowerCase()];
      if (hit === undefined) rest.push(rel);
      else answers.set(rel, hit);
    }
    for (let i = 0; i < rest.length; i += CHUNK) {
      const chunk = rest.slice(i, i + CHUNK);
      const specs = chunk.map((rel) => ':(literal)' + path.relative(repo, path.join(root, rel)).replace(/\\/g, '/'));
      const r = await runGit(git, repo, ['ls-files', '-z', '--', ...specs], env);
      const none = !r.ok && /not a git repository/i.test(r.err);
      const listed = r.ok ? r.out.split('\0').filter(Boolean) : [];
      for (const rel of chunk) {
        const prefix = path.relative(repo, path.join(root, rel)).replace(/\\/g, '/').toLowerCase() + '/';
        const tracked = r.ok ? listed.some((p) => p.toLowerCase().startsWith(prefix)) : !none;
        answers.set(rel, tracked);
        // Only a clean answer from git (or no repository at all) is remembered.
        if (key !== null && r.ok) {
          const entry = (cache.repos[cacheName] ??= { key, folders: {} });
          if (entry.key !== key) {
            entry.key = key;
            entry.folders = {};
          }
          entry.folders[rel.toLowerCase()] = tracked;
          changed = true;
        }
      }
    }
  }
  if (changed) {
    try {
      writeJsonAtomic(cacheFile, cache);
    } catch {
      // the cache is only a speed-up
    }
  }
  return answers;
}
