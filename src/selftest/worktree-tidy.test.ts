// Which worktrees under <repo>\.worktrees the sandbox may remove (guest/hygiene/worktrees.ts): only ones where nothing
// can be lost. The decision is pure, so each rule is checked on plain facts; the PC's repository guard must not call a
// removed worktree a suspicious change.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findOnPath } from '../core/util/index.js';
import { tidyWorktrees, type TidyDeps } from '../guest/hygiene/worktree-runner.js';
import { RepoGuard } from '../host/guard/index.js';
import { decideWorktree, MIN_QUIET_MS, type WorktreeFacts } from '../guest/hygiene/worktrees.js';
import type { Suite } from './support/suite.js';

const REPO = 'C:\\Projects\\AgentProjects\\app';
const HOUR = 60 * 60 * 1000;

/** A worktree that is removable; each test spoils one fact. */
const GOOD: WorktreeFacts = {
  repo: REPO,
  path: REPO + '\\.worktrees\\feature',
  isMain: false,
  locked: false,
  prunable: false,
  detached: false,
  branch: 'feature',
  statusLines: [],
  ignoredLines: [],
  merged: true,
  stashed: false,
  inUse: false,
  indexAgeMs: 3 * HOUR,
  bindsKnown: true,
  bound: false,
};

export const worktreeTidySuite: Suite = {
  name: 'worktree-tidy',
  title: 'worktree tidy: which merged worktrees may be removed',
  run: (t) => {
    t.section('the decision');
    const decide = (over: Partial<WorktreeFacts>): { remove: boolean; reason: string } =>
      decideWorktree({ ...GOOD, ...over });
    t.equal(decide({}).remove, true, 'merged + clean + old: removed');
    t.equal(decide({ merged: false }).remove, false, 'an unmerged branch is kept');
    t.equal(decide({ merged: null }).remove, false, 'a merge state that could not be read is kept');
    t.equal(decide({ statusLines: ['?? notes.txt'] }).remove, false, 'an untracked file is kept');
    t.equal(decide({ statusLines: [' M src/a.ts'] }).remove, false, 'a modified file is kept');
    t.equal(decide({ ignoredLines: ['!! .env'] }).remove, false, 'an ignored .env is kept');
    t.equal(decide({ ignoredLines: ['!! data.sqlite'] }).remove, false, 'an ignored database is kept');
    t.equal(
      decide({ ignoredLines: ['!! node_modules/', '!! target/', '!! packages/a/dist/', '!! "my app/obj/"'] }).remove,
      true,
      'only regenerable folders ignored (node_modules, target, a nested dist, a quoted obj): removed',
    );
    t.equal(
      decide({ ignoredLines: ['!! src/notes/', '!! node_modules/'] }).remove,
      false,
      'one other ignored path keeps it',
    );
    t.equal(decide({ locked: true }).remove, false, 'a locked worktree is kept');
    t.equal(decide({ prunable: true }).remove, false, 'a prunable entry is left to git');
    t.equal(decide({ detached: true, branch: null }).remove, false, 'a detached head is kept');
    t.equal(decide({ isMain: true }).remove, false, 'the main worktree is kept');
    t.equal(
      decide({ path: 'C:\\Projects\\AgentProjects\\other\\wt' }).remove,
      false,
      'a path outside .worktrees is kept',
    );
    t.equal(decide({ path: REPO + '\\.worktreesX\\feature' }).remove, false, '.worktreesX does not match .worktrees');
    t.equal(decide({ path: REPO + '\\.worktrees' }).remove, false, 'the .worktrees folder itself is kept');
    t.equal(
      decide({ path: REPO.toUpperCase() + '/.WORKTREES/feature' }).remove,
      true,
      'the folder test ignores case and accepts forward slashes',
    );
    t.equal(decide({ stashed: true }).remove, false, 'a stash entry on the branch keeps it');
    t.equal(decide({ inUse: true }).remove, false, 'a session or exec inside keeps it');
    t.equal(decide({ indexAgeMs: 30 * 60 * 1000 }).remove, false, 'an index 30 minutes old is kept');
    t.equal(decide({ indexAgeMs: MIN_QUIET_MS - 1 }).remove, false, 'just under 2 hours is kept');
    t.equal(decide({ indexAgeMs: null }).remove, false, 'an index age that could not be read is kept');
    t.equal(decide({ bindsKnown: false }).remove, false, 'a bind status that cannot be read is kept');
    t.equal(decide({ bound: true }).remove, false, 'a build disk or bind under it keeps it');
    t.check(decide({ merged: false }).reason.includes('feature'), 'the reason names the branch');

    t.section('the PC guard does not flag a removed worktree');
    const repo = t.at('guard-repo');
    t.write(path.join(repo, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
    t.write(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/master\n');
    t.write(path.join(repo, '.git', 'hooks', 'pre-commit.sample'), 'sample');
    const admin = path.join(repo, '.git', 'worktrees', 'feature');
    t.write(path.join(admin, 'gitdir'), path.join(repo, '.worktrees', 'feature', '.git') + '\n');
    t.write(path.join(admin, 'commondir'), '../..\n');
    t.write(path.join(admin, 'HEAD'), 'ref: refs/heads/feature\n');
    t.write(path.join(admin, 'index'), 'index');
    const tree = path.join(repo, '.worktrees', 'feature');
    t.write(path.join(tree, '.git'), 'gitdir: ' + admin + '\n');
    t.write(path.join(tree, 'src', 'a.ts'), 'a');
    t.write(path.join(tree, 'node_modules', 'x', 'index.js'), 'x');
    const guard = new RepoGuard();
    const before = guard.snapshot(repo);
    t.equal(guard.guard(repo, before).length, 0, 'with the worktree present nothing is found');
    fs.rmSync(tree, { recursive: true, force: true });
    fs.rmSync(admin, { recursive: true, force: true });
    t.equal(guard.guard(repo, before), [], 'after the worktree and its .git\\worktrees entry are removed: no finding');
    t.check(
      fs.existsSync(path.join(repo, '.git', 'config')) && fs.existsSync(path.join(repo, '.git', 'hooks')),
      'the repo is untouched by the guard',
    );
  },
};

export const liveWorktreeTidySuite: Suite = {
  name: 'live-worktree-tidy',
  title: 'live: the worktree tidy on a temp repo (merged + clean + old goes, the rest stays, the branch stays)',
  live: true,
  run: async (t) => {
    const git = findOnPath(['git.exe']);
    if (!git) {
      t.skip('worktree tidy (no git.exe on PATH)');
      return;
    }
    const repo = t.at('wt-repo');
    fs.mkdirSync(repo, { recursive: true });
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
      GIT_CONFIG_GLOBAL: path.join(t.dir('wt-home'), 'none'),
    };
    const run = (cwd: string, ...args: string[]): void => {
      const r = spawnSync(git, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
      if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stdout + r.stderr);
    };
    const stamp = (name: string): void => {
      const old = new Date(Date.now() - 3 * HOUR);
      fs.utimesSync(path.join(repo, '.git', 'worktrees', name, 'index'), old, old);
    };
    run(repo, 'init', '-q', '-b', 'main');
    t.write(path.join(repo, '.gitignore'), 'node_modules/\n.worktrees/\n');
    t.write(path.join(repo, 'a.txt'), 'a');
    run(repo, 'add', '.');
    run(repo, 'commit', '-q', '-m', 'one');
    // b: a commit, merged into main, with a build folder. c: merged too (no commit) but holds an untracked file.
    run(repo, 'worktree', 'add', '-q', '-b', 'b', path.join(repo, '.worktrees', 'b'));
    t.write(path.join(repo, '.worktrees', 'b', 'b.txt'), 'b');
    run(path.join(repo, '.worktrees', 'b'), 'add', 'b.txt');
    run(path.join(repo, '.worktrees', 'b'), 'commit', '-q', '-m', 'b');
    run(repo, 'merge', '-q', 'b');
    t.write(path.join(repo, '.worktrees', 'b', 'node_modules', 'x', 'i.js'), 'x');
    run(repo, 'worktree', 'add', '-q', '-b', 'c', path.join(repo, '.worktrees', 'c'));
    t.write(path.join(repo, '.worktrees', 'c', 'notes.txt'), 'mine');
    fs.mkdirSync(path.join(repo, '.worktrees', 'notes'), { recursive: true });
    stamp('b');
    stamp('c');
    const lines: string[] = [];
    const deps: TidyDeps = {
      git,
      inUse: () => false,
      binds: () => ({ known: true, bound: false }),
      slot: () => Promise.resolve({ release: () => Promise.resolve() }),
      now: () => Date.now(),
      report: (m) => lines.push(m),
    };
    const removed = await tidyWorktrees(repo, deps);
    t.equal(removed, 1, 'one worktree was removed');
    t.check(
      !fs.existsSync(path.join(repo, '.worktrees', 'b')),
      'the merged, clean, old worktree is gone',
      lines.join('|'),
    );
    t.check(
      fs.existsSync(path.join(repo, '.worktrees', 'c', 'notes.txt')),
      'the worktree with an untracked file stays',
    );
    t.check(fs.existsSync(path.join(repo, '.worktrees', 'notes')), 'a folder that is not a worktree is never touched');
    const branches = spawnSync(git, ['branch', '--list', 'b', 'c'], { cwd: repo, env, encoding: 'utf8' }).stdout;
    t.check(/\bb\b/.test(branches) && /\bc\b/.test(branches), 'the branch of the removed worktree is kept', branches);
    t.check(
      lines.some((l) => l.includes('Removed merged worktree') && l.includes('merged into main')) &&
        lines.some((l) => l.startsWith('kept ') && l.includes('untracked')),
      'what happened is reported',
      lines.join('|'),
    );
  },
};
