// Which worktrees under <repo>\.worktrees the sandbox may remove (guest/hygiene/worktrees.ts): only ones where nothing
// can be lost. The decision is pure, so each rule is checked on plain facts; the PC's repository guard must not call a
// removed worktree a suspicious change.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { findOnPath } from '../core/util/index.js';
import { tidyWorktrees, type TidyDeps } from '../guest/hygiene/worktree-runner.js';
import { RepoGuard } from '../host/guard/index.js';
import { bindInside, readLocalBindRoots } from '../guest/builddisk/local-bind-roots.js';
import {
  decideWorktree,
  mentionsFolder,
  pathAliases,
  MIN_QUIET_MS,
  parseStatusZ,
  type WorktreeFacts,
} from '../guest/hygiene/worktrees.js';
import type { Suite } from './support/suite.js';
import { runProcess } from './support/spawn.js';

const CSC = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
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
  processesKnown: true,
  programRunning: false,
  indexAgeMs: 3 * HOUR,
  bindsKnown: true,
  bound: false,
};

export const worktreeTidySuite: Suite = {
  name: 'worktree-tidy',
  title: 'worktree tidy: which merged worktrees may be removed',
  run: async (t) => {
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
      decide({ ignoredLines: ['!! node_modules/', '!! target/', '!! packages/a/dist/', '!! my app/obj/'] }).remove,
      true,
      'only regenerable folders ignored (node_modules, target, a nested dist, one with a space): removed',
    );
    t.equal(
      decide({ ignoredLines: ['!! src/notes/', '!! node_modules/'] }).remove,
      false,
      'one other ignored path keeps it',
    );
    t.equal(
      decide({ ignoredLines: ['!! src/build/x.env'] }).remove,
      false,
      'an ignored file inside a folder named build is kept',
    );
    t.equal(
      decide({ ignoredLines: ['!! tools/bin/key.pem', '!! out/notes.md'] }).remove,
      false,
      'files in bin/out kept',
    );
    t.equal(decide({ ignoredLines: ['!! build/'] }).remove, true, 'an ignored build/ folder: removed');
    t.equal(decide({ ignoredLines: ['!! bin'] }).remove, false, 'an ignored FILE named bin is kept');
    t.equal(decide({ ignoredLines: ['!! build/cache/'] }).remove, false, 'only the folder name itself counts: kept');
    t.equal(decide({ ignoredLines: ['!! Build/'] }).remove, false, 'the folder names are case-sensitive');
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
    t.equal(decide({ programRunning: true }).remove, false, 'a running program inside keeps it');
    t.equal(decide({ processesKnown: false }).remove, false, 'a program list that cannot be read keeps it');
    t.equal(decide({ indexAgeMs: 30 * 60 * 1000 }).remove, false, 'an index 30 minutes old is kept');
    t.equal(decide({ indexAgeMs: MIN_QUIET_MS - 1 }).remove, false, 'just under 2 hours is kept');
    t.equal(decide({ indexAgeMs: null }).remove, false, 'an index age that could not be read is kept');
    t.equal(decide({ bindsKnown: false }).remove, false, 'a bind status that cannot be read is kept');
    t.equal(decide({ bound: true }).remove, false, 'a build disk or bind under it keeps it');
    t.check(decide({ merged: false }).reason.includes('feature'), 'the reason names the branch');

    t.section('status entries, running programs and binds');
    t.equal(
      parseStatusZ(' M a b.ts\0R  new.ts\0old.ts\0!! \u00e9/\0?? x\0').join('|'),
      ' M a b.ts|R  new.ts|!! \u00e9/|?? x',
      'the -z status keeps spaces and non-ASCII names and skips a rename origin',
    );
    const wt = 'C:\\p\\.worktrees\\wt';
    t.check(mentionsFolder('node ' + wt + '\\node_modules\\.bin\\vite', wt), 'a path inside is named');
    t.check(mentionsFolder('"C:/P/.WORKTREES/WT/x.exe" --serve', wt), 'case and slashes do not matter');
    t.check(mentionsFolder('npm --prefix ' + wt, wt), 'the folder at the end of a line is named');
    t.check(
      !mentionsFolder('node ' + wt + '2\\a.js', wt) && !mentionsFolder('node ' + wt + '-old', wt),
      'wt2, wt-old differ',
    );
    const subst = [{ letter: 'F', target: 'C:\\Mirror\\F' }];
    const names = pathAliases('F:\\AgentProjects\\app\\.worktrees\\wt', subst);
    t.equal(
      names.join('|'),
      'F:\\AgentProjects\\app\\.worktrees\\wt|C:\\Mirror\\F\\AgentProjects\\app\\.worktrees\\wt',
      'the letter form also gives the mirror form',
    );
    t.check(
      pathAliases('c:/mirror/f/x/wt/', subst).includes('F:\\x\\wt'),
      'the mirror form also gives the letter form (any case, either slash)',
    );
    const places = [{ host: 'F:\\AgentProjects', guest: 'C:\\Projects\\AgentProjects' }];
    const chain = pathAliases('C:\\Projects\\AgentProjects\\app\\.worktrees\\wt', subst, places).map((p) =>
      p.toLowerCase(),
    );
    t.check(
      chain.includes('f:\\agentprojects\\app\\.worktrees\\wt') &&
        chain.includes('c:\\mirror\\f\\agentprojects\\app\\.worktrees\\wt'),
      'a mapped folder gives its PC form and, through the subst drive, its mirror form',
    );
    t.check(
      mentionsFolder(
        'F:\\AgentProjects\\app\\.worktrees\\wt\\',
        pathAliases('C:\\Projects\\AgentProjects\\app\\.worktrees\\wt', subst, places)[1],
      ),
      'an F: working folder names a worktree whose git path is C:\\Projects\\AgentProjects',
    );
    t.equal(pathAliases(wt, subst).length, 1, 'a folder on C: outside any mirror has one spelling');
    t.check(bindInside(wt, [wt + '\\node_modules']), 'a bound node_modules inside the worktree');
    t.check(!bindInside(wt, [wt + '2\\node_modules', 'C:\\p\\node_modules']), 'a sibling or parent bind is not inside');
    fs.mkdirSync(t.at('binds'), { recursive: true });
    const bindsFile = path.join(t.at('binds'), 'binds.txt');
    t.equal((await readLocalBindRoots(bindsFile)).known, true, 'no binds.txt: known, nothing bound');
    fs.writeFileSync(bindsFile, wt + '\\node_modules\r\n');
    const read = await readLocalBindRoots(bindsFile);
    t.check(read.known && bindInside(wt, read.roots), 'a recorded bind inside the worktree is found');
    t.equal((await readLocalBindRoots(t.at('binds'))).known, false, 'an unreadable record is unknown');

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
  covers: ['sandbox/csharp/ProcCwd.cs', 'sandbox/scripts/get-process-paths.ps1'],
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
    t.write(path.join(repo, '.gitignore'), 'node_modules/\n.worktrees/\n*.env\n');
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
    // d: an ignored file inside a folder named build. e: a program runs with its working folder in it.
    // f: a bound node_modules. g: a program's folder is named through a subst letter (Q: is the temp repo's folder).
    // h: a program's folder is named by its PC path (the repo is mapped from Z:\pc).
    for (const name of ['d', 'e', 'f', 'g', 'h'])
      run(repo, 'worktree', 'add', '-q', '-b', name, path.join(repo, '.worktrees', name));
    t.write(path.join(repo, '.worktrees', 'd', 'src', 'build', 'x.env'), 'SECRET=1');
    t.write(path.join(repo, '.worktrees', 'f', 'node_modules', 'x', 'i.js'), 'x');
    fs.mkdirSync(t.at('local-binds'), { recursive: true });
    const bindsFile = path.join(t.at('local-binds'), 'binds.txt');
    // The folder names git prints (a temp path may be in its short form here).
    const real = fs.realpathSync.native(repo);
    fs.writeFileSync(bindsFile, path.join(real, '.worktrees', 'f', 'node_modules') + '\r\n');
    for (const name of ['b', 'c', 'd', 'e', 'f', 'g', 'h']) stamp(name);
    const lines: string[] = [];
    let folders: string[] | null = null;
    let scans = 0;
    const deps: TidyDeps = {
      git,
      inUse: () => false,
      subst: [{ letter: 'Q', target: real }],
      places: [{ host: 'Z:\\pc', guest: real }],
      processes: () => {
        scans++;
        return Promise.resolve([...(folders ?? []), 'Q:\\.worktrees\\g\\', 'Z:\\pc\\.worktrees\\h\\']);
      },
      binds: async (folder) => {
        const local = await readLocalBindRoots(bindsFile);
        return { known: local.known, bound: bindInside(folder, local.roots) };
      },
      slot: () => Promise.resolve({ release: () => Promise.resolve() }),
      now: () => Date.now(),
      report: (m) => lines.push(m),
    };
    // A program started with its working folder inside e and a command line that does not name it: ProcCwd.exe,
    // compiled here as the sandbox does, must report that folder.
    const helper = path.join(t.dir('proccwd'), 'ProcCwd.exe');
    const built = await runProcess(CSC, [
      '/nologo',
      '/out:' + helper,
      path.join(t.packageRoot, 'sandbox', 'csharp', 'ProcCwd.cs'),
    ]);
    t.check(built.status === 0, 'ProcCwd.cs compiles', built.out + built.err);
    const child = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 120000)'], {
      cwd: path.join(real, '.worktrees', 'e'),
      stdio: 'ignore',
      windowsHide: true,
    });
    let removed = 0;
    try {
      const listed = await runProcess(helper, []);
      const mine = listed.out.split(/\r?\n/).find((l) => l.startsWith(String(child.pid) + '\t'));
      t.check(
        mine?.toLowerCase().includes('\\.worktrees\\e') === true,
        'ProcCwd reports the folder',
        listed.out.slice(0, 300),
      );
      folders = listed.status === 0 ? listed.out.split(/\r?\n/).map((l) => l.slice(l.indexOf('\t') + 1)) : null;
      removed = await tidyWorktrees(repo, deps);
    } finally {
      child.kill();
    }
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
    t.check(
      fs.existsSync(path.join(repo, '.worktrees', 'd', 'src', 'build', 'x.env')),
      'an ignored file inside a build folder keeps its worktree',
    );
    t.check(fs.existsSync(path.join(repo, '.worktrees', 'e')), 'a worktree a running program uses stays');
    t.equal(scans, 1, 'the running programs are listed once per pass');
    t.check(fs.existsSync(path.join(repo, '.worktrees', 'h')), 'a worktree named by its PC path stays');
    t.check(fs.existsSync(path.join(repo, '.worktrees', 'g')), 'a worktree named through a subst letter stays');
    t.check(fs.existsSync(path.join(repo, '.worktrees', 'f', 'node_modules')), 'a worktree with a local bind stays');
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
