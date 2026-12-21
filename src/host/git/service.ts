// One project's git, seen from this PC: reads (state, status, log, commit, diff, file, blame, tree, message) and the
// writes (stage, unstage, a hunk, commit). Everything goes through the shadow git dir and the hardened runner; the
// results are bounded and cleaned (parse.ts), so a surface may show them as they are.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks, fail } from '../../core/util/index.js';
import { MAX_CODE_LINES, MAX_DIFF_LINES, type CodeBlock, type DiffFile } from '../../app/kernel/code.js';
import { GitCache } from './cache.js';
import { PcGit, type PcIdentity, type SigningSetup } from './identity.js';
import { locateRepo, type RepoPaths } from './locate.js';
import { prefillMessage, type Prefill } from './message.js';
import {
  clean,
  isOid,
  parseBlamePorcelain,
  parseConfigIni,
  parseLog,
  parseLsTree,
  parseNumstat,
  parseStatusV2,
  parseUnifiedDiff,
  type ChangeKind,
  type LogEntry,
  type NumstatEntry,
  type TreeEntry,
} from './parse.js';
import { assertRelFolder, assertRelPath, assertRev, STATUS_TIMEOUT_MS, type GitRunner } from './runner.js';
import { ShadowRepo, type MirroredRefs } from './shadow.js';
import { applyHunk, commitStaged, stageFiles, treeArgs, unstageFiles, type WriteContext } from './write.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const NUMSTAT_LIMIT = 300;

export interface FileChange {
  path: string;
  oldPath?: string;
  kind: ChangeKind;
  additions?: number;
  deletions?: number;
}

export interface StatusResult {
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: string[];
  conflicted: string[];
  truncated: boolean;
  tookMs: number;
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
}

export interface StateResult {
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  changed: number;
  conflicted: number;
  merging: boolean;
  problems: string[];
  stamp: string;
}

export interface LogResult {
  commits: (LogEntry & { pushed: boolean })[];
  next: number | null;
}

export interface LogQuery {
  ref: string;
  path?: string;
  text?: string;
  author?: string;
  cursor?: number;
  limit?: number;
}

export interface CommitView {
  oid: string;
  parents: string[];
  author: string;
  email: string;
  authored: number;
  committer: string;
  committed: number;
  subject: string;
  body: string;
  files: { path: string; oldPath?: string; status: ChangeKind; additions: number; deletions: number }[];
  diff: DiffFile[];
}

function numstatKind(e: NumstatEntry): ChangeKind {
  return e.oldPath ? 'renamed' : 'modified';
}

export class GitService {
  private readonly shadow: ShadowRepo;
  readonly pc: PcGit;

  constructor(
    readonly runner: GitRunner,
    readonly projectDir: string,
  ) {
    this.shadow = new ShadowRepo(path.join(runner.storage, 'projects'), projectDir);
    this.pc = new PcGit(runner);
  }

  readonly cache = new GitCache();
  private opened: { stamp: string; paths: RepoPaths; refs: MirroredRefs; ctx: WriteContext } | null = null;
  /** Changed-file counts of the last status (what state shows without running git again). */
  private lastCounts: { changed: number; conflicted: number } | null = null;

  /**
   * A cheap fingerprint of the repository from stats only: HEAD, packed-refs, the ref folders' times, the index and
   * the config. Same stamp, same answers, and no git process.
   */
  private stampOf(paths: RepoPaths): string {
    const parts: string[] = [];
    const stat = (file: string): string => {
      try {
        const st = fs.statSync(file);
        return st.size + ':' + st.mtimeMs;
      } catch {
        return '-';
      }
    };
    try {
      parts.push(fs.readFileSync(path.join(paths.gitDir, 'HEAD'), 'utf8').slice(0, 300));
    } catch {
      parts.push('-');
    }
    parts.push(stat(path.join(paths.commonDir, 'packed-refs')), stat(path.join(paths.gitDir, 'index')));
    parts.push(stat(path.join(paths.commonDir, 'config')), stat(path.join(paths.commonDir, 'shallow')));
    parts.push(stat(path.join(paths.gitDir, 'MERGE_HEAD')));
    let dirs = 0;
    const walk = (dir: string): void => {
      if (dirs >= 20_000) return;
      dirs++;
      let entries: fs.Dirent[];
      try {
        parts.push(dir.length + ':' + fs.statSync(dir).mtimeMs);
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return; // not there (no tags yet)
      }
      for (const e of entries) if (e.isDirectory()) walk(path.join(dir, e.name));
    };
    for (const root of ['heads', 'remotes', 'tags']) walk(path.join(paths.commonDir, 'refs', root));
    return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
  }

  /** The repository and its mirrored refs; unchanged since the last call (same stamp) costs a few stats. */
  async open(): Promise<{ paths: RepoPaths; refs: MirroredRefs; ctx: WriteContext; stamp: string }> {
    if (this.opened) {
      const stamp = this.stampOf(this.opened.paths);
      if (stamp === this.opened.stamp && fs.existsSync(path.join(this.projectDir, '.git'))) return this.opened;
    }
    const paths = locateRepo(this.projectDir);
    const stamp = this.stampOf(paths);
    const refs = await this.shadow.sync(this.runner, paths);
    this.opened = { stamp, paths, refs, ctx: { runner: this.runner, paths, shadowDir: this.shadow.dir } };
    return this.opened;
  }

  private gitDirArgs(): string[] {
    return ['--git-dir=' + this.shadow.dir];
  }

  private async gitOut(
    args: string[],
    o: { stdin?: string; maxBytes?: number; timeoutMs?: number; okCodes?: number[] } = {},
  ): Promise<string> {
    const r = await this.runner.ok([...this.gitDirArgs(), ...args], o);
    return r.stdout.toString('utf8');
  }

  /** The revision to read: HEAD, a mirrored branch or tag name, or a commit id. */
  private resolveRev(refs: MirroredRefs, rev: string): string {
    if (isOid(rev)) return rev;
    if (rev === 'HEAD') {
      if (!refs.head.oid) fail('There are no commits yet.');
      return refs.head.oid;
    }
    for (const prefix of ['refs/heads/', 'refs/remotes/', 'refs/tags/']) {
      const oid = refs.refs.get(prefix + rev);
      if (oid) return oid;
    }
    return fail('There is no branch or commit called "' + clean(rev, 60) + '".');
  }

  private upstreamOf(paths: RepoPaths, refs: MirroredRefs): { name: string; oid: string } | null {
    const branch = refs.head.ref?.replace(/^refs\/heads\//, '');
    if (!branch) return null;
    try {
      const file = path.join(paths.commonDir, 'config');
      assertNoLinks(paths.commonDir, file);
      if (fs.statSync(file).size > 256 * 1024) return null;
      const ini = parseConfigIni(fs.readFileSync(file, 'utf8'), (k) => k.startsWith('branch.'));
      const remote = ini.values.get('branch.' + branch + '.remote');
      const merge = ini.values.get('branch.' + branch + '.merge');
      if (!remote || !merge?.startsWith('refs/heads/') || remote === '.') return null;
      const name = 'refs/remotes/' + remote + '/' + merge.slice('refs/heads/'.length);
      const oid = refs.refs.get(name);
      return oid ? { name, oid } : null;
    } catch {
      return null; // unreadable config: no upstream shown
    }
  }

  async status(untracked: 'all' | 'no' = 'all'): Promise<StatusResult> {
    const { paths, refs, ctx } = await this.open();
    const t = treeArgs(ctx);
    const started = Date.now();
    const run = async (mode: string): Promise<{ text: string; ok: boolean; truncated: boolean }> => {
      const r = await this.runner.run(
        [
          ...t.args,
          'status',
          '--porcelain=v2',
          '-z',
          '--branch',
          '--untracked-files=' + mode,
          '--ignore-submodules=all',
        ],
        { env: 'read', extraEnv: t.env, config: t.config, timeoutMs: STATUS_TIMEOUT_MS },
      );
      return { text: r.stdout.toString('utf8'), ok: r.code === 0 && !r.timedOut, truncated: r.truncated };
    };
    let result = await run(untracked);
    let degraded = false;
    // Too many files to look at: leave the untracked ones out rather than hang.
    if (!result.ok && untracked === 'all') {
      result = await run('no');
      degraded = true;
    }
    if (!result.ok) fail("Git couldn't read the changes here.", 'Try again in a moment.');
    const parsed = parseStatusV2(result.text);
    const withCounts = async (staged: boolean, list: FileChange[]): Promise<FileChange[]> => {
      if (!list.length || parsed.staged.length + parsed.unstaged.length > NUMSTAT_LIMIT) return list;
      const r = await this.runner.run(
        [...t.args, 'diff', ...(staged ? ['--cached'] : []), '--numstat', '-z', '--no-ext-diff', '--no-textconv', '-M'],
        { env: 'read', extraEnv: t.env, config: t.config, timeoutMs: STATUS_TIMEOUT_MS },
      );
      if (r.code !== 0) return list;
      const counts = new Map(parseNumstat(r.stdout.toString('utf8')).map((e) => [e.path, e]));
      return list.map((c) => {
        const n = counts.get(c.path);
        return n ? { ...c, additions: n.additions, deletions: n.deletions } : c;
      });
    };
    const staged = await withCounts(true, parsed.staged);
    const unstaged = await withCounts(false, parsed.unstaged);
    void paths;
    this.lastCounts = {
      changed: staged.length + unstaged.length + parsed.untracked.length,
      conflicted: parsed.conflicted.length,
    };
    const up = this.upstreamOf(paths, refs);
    return {
      staged,
      unstaged,
      untracked: parsed.untracked,
      conflicted: parsed.conflicted,
      truncated: parsed.truncated || degraded,
      tookMs: Date.now() - started,
      branch: refs.head.ref?.replace(/^refs\/heads\//, '') ?? null,
      head: refs.head.oid,
      upstream: up ? up.name.replace(/^refs\/remotes\//, '') : null,
      ahead: parsed.ahead,
      behind: parsed.behind,
    };
  }

  async state(): Promise<StateResult> {
    const { paths, refs, stamp } = await this.open();
    const key =
      'state:' + stamp + ':' + (this.lastCounts ? this.lastCounts.changed + ',' + this.lastCounts.conflicted : '?');
    const hit = this.cache.get<StateResult>(key);
    if (hit) return hit;
    if (!this.lastCounts) await this.status('all');
    const counts = this.lastCounts ?? { changed: 0, conflicted: 0 };
    const up = this.upstreamOf(paths, refs);
    let ahead = 0;
    let behind = 0;
    if (refs.head.oid && up) {
      const out = (
        await this.gitOut(['rev-list', '--left-right', '--count', refs.head.oid + '...' + up.oid], { okCodes: [128] })
      ).trim();
      const m = /^(\d+)\s+(\d+)$/.exec(out);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    }
    const problems: string[] = [];
    if (refs.truncated) problems.push('This repository has more than 20000 branches and tags; some are not shown.');
    if (fs.existsSync(path.join(paths.gitDir, 'index.lock'))) problems.push('An agent is using git here right now.');
    const result: StateResult = {
      branch: refs.head.ref?.replace(/^refs\/heads\//, '') ?? null,
      head: refs.head.oid,
      upstream: up ? up.name.replace(/^refs\/remotes\//, '') : null,
      ahead,
      behind,
      changed: counts.changed,
      conflicted: counts.conflicted,
      merging: fs.existsSync(path.join(paths.gitDir, 'MERGE_HEAD')),
      problems,
      stamp,
    };
    this.cache.set('state:' + stamp + ':' + counts.changed + ',' + counts.conflicted, result);
    return result;
  }

  async log(q: LogQuery): Promise<LogResult> {
    const { stamp } = await this.open();
    return this.cache.through('log:' + stamp + ':' + JSON.stringify(q), () => this.logUncached(q));
  }

  private async logUncached(q: LogQuery): Promise<LogResult> {
    const { paths, refs } = await this.open();
    const limit = Math.min(Math.max(q.limit ?? 200, 1), 500);
    const cursor = Math.max(q.cursor ?? 0, 0);
    if (!refs.refs.size && !refs.head.oid) return { commits: [], next: null };
    const args = [
      'log',
      '-z',
      '--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00%D',
      '--max-count=' + (limit + 1),
      '--skip=' + cursor,
      '--no-ext-diff',
      '--no-textconv',
    ];
    if (q.ref === 'all') args.push('--all');
    else args.push(this.resolveRev(refs, q.ref));
    if (q.author) args.push('--fixed-strings', '--author=' + q.author.slice(0, 200));
    if (q.text) args.push('--fixed-strings', '-i', '--grep=' + q.text.slice(0, 200));
    if (q.path) args.push('--follow');
    if (q.path) args.push('--', assertRelPath(q.path));
    const up = this.upstreamOf(paths, refs);
    // Everything git can reach that the remote does not have yet (asked at the same time as the page).
    const unpushed = new Set<string>();
    const [logOut, notPushed] = await Promise.all([
      this.gitOut(args, { timeoutMs: 10_000 }),
      this.runner.run(
        [...this.gitDirArgs(), 'rev-list', '--max-count=10000', '--all', '--not', ...(up ? [up.oid] : ['--remotes'])],
        { timeoutMs: 10_000 },
      ),
    ]);
    const entries = parseLog(logOut, limit + 1);
    if (notPushed.code === 0)
      for (const l of notPushed.stdout.toString('utf8').split('\n')) if (isOid(l)) unpushed.add(l);
    const page = entries.slice(0, limit).map((e) => ({ ...e, pushed: !unpushed.has(e.oid) }));
    return { commits: page, next: entries.length > limit ? cursor + limit : null };
  }

  async commit(oidIn: string): Promise<CommitView> {
    const { refs } = await this.open();
    const oid = this.resolveRev(refs, assertRevOrName(oidIn));
    return this.cache.through('commit:' + oid, () => this.commitUncached(oid));
  }

  private async commitUncached(oid: string): Promise<CommitView> {
    const patchArgs = [
      'show',
      '--format=',
      '--patch',
      '-U3',
      '-M',
      '-m',
      '--first-parent',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      oid,
    ];
    // The three questions do not depend on each other: asked together.
    const [headerOut, numstatOut, patchOut] = await Promise.all([
      this.gitOut([
        'show',
        '-s',
        '-z',
        '--no-ext-diff',
        '--no-textconv',
        '--format=%H%x00%P%x00%an%x00%ae%x00%at%x00%cn%x00%ct%x00%B',
        oid,
      ]),
      this.gitOut(['show', '--format=', '--numstat', '-z', '-M', '-m', '--first-parent', oid]),
      this.gitOut(patchArgs, { timeoutMs: 10_000 }),
    ]);
    const header = headerOut.split('\0');
    if (header.length < 8 || !isOid(header[0])) fail('That commit was not found.');
    const numstat = parseNumstat(numstatOut, 2000);
    const body = header[7].replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
    const lines = numstat.reduce((n, e) => n + e.additions + e.deletions, 0);
    const files = numstat.map((e) => ({
      path: e.path,
      ...(e.oldPath ? { oldPath: e.oldPath } : {}),
      status: numstatKind(e),
      additions: e.additions,
      deletions: e.deletions,
    }));
    // All files when the change is small, else the first one only.
    const diff = parseUnifiedDiff(patchOut, lines > 2000 ? 1 : 300);
    return {
      oid,
      parents: header[1].split(' ').filter(isOid).slice(0, 8),
      author: clean(header[2], 200),
      email: clean(header[3], 200),
      authored: Number.parseInt(header[4], 10) || 0,
      committer: clean(header[5], 200),
      committed: Number.parseInt(header[6], 10) || 0,
      subject: clean(body.split('\n')[0] ?? ''),
      body: clean(body, 64 * 1024),
      files,
      diff,
    };
  }

  async diff(
    target: { oid: string; path: string } | { against: 'staged' | 'unstaged' | 'untracked'; path: string },
    context = 3,
  ): Promise<DiffFile> {
    const rel = assertRelPath(target.path);
    const { paths, refs, ctx } = await this.open();
    const empty: DiffFile = {
      path: rel,
      status: 'modified',
      binary: false,
      additions: 0,
      deletions: 0,
      hunks: [],
      truncated: false,
    };
    const u = '-U' + Math.min(Math.max(context, 0), 50);
    const common = ['--no-ext-diff', '--no-textconv', '--no-color', '-M'];
    if ('oid' in target) {
      const oid = this.resolveRev(refs, assertRevOrName(target.oid));
      const out = await this.gitOut([
        'show',
        '--format=',
        '--patch',
        u,
        ...common,
        '-m',
        '--first-parent',
        oid,
        '--',
        rel,
      ]);
      return parseUnifiedDiff(out)[0] ?? empty;
    }
    if (target.against === 'untracked') return readUntracked(paths.workTree, rel);
    const t = treeArgs(ctx);
    const r = await this.runner.ok(
      [...t.args, 'diff', ...(target.against === 'staged' ? ['--cached'] : []), '--patch', u, ...common, '--', rel],
      { env: 'read', extraEnv: t.env, config: t.config },
    );
    return parseUnifiedDiff(r.stdout.toString('utf8'))[0] ?? empty;
  }

  async file(at: string, relPath: string): Promise<CodeBlock> {
    const rel = assertRelPath(relPath);
    const { paths, refs } = await this.open();
    if (at === 'worktree') return readWorktreeFile(paths.workTree, rel);
    const oid = this.resolveRev(refs, assertRevOrName(at));
    const r = await this.runner.ok([...this.gitDirArgs(), 'cat-file', 'blob', oid + ':' + rel], {
      maxBytes: MAX_FILE_BYTES + 1,
    });
    return toCode(rel, at, r.stdout);
  }

  async blame(at: string, relPath: string): Promise<CodeBlock> {
    const rel = assertRelPath(relPath);
    const { refs } = await this.open();
    const oid = this.resolveRev(refs, assertRevOrName(at));
    return this.cache.through('blame:' + oid + ':' + rel, async () => {
      const raw = await this.gitOut(['blame', '--porcelain', '-w', oid, '--', rel], { timeoutMs: 10_000 });
      const { lines, blame } = parseBlamePorcelain(raw);
      return { path: rel, at, binary: false, lines, truncated: lines.length >= MAX_CODE_LINES, blame };
    });
  }

  async tree(at: string, folder = ''): Promise<TreeEntry[]> {
    const rel = assertRelFolder(folder);
    const { refs } = await this.open();
    const oid = this.resolveRev(refs, assertRevOrName(at));
    const args = ['ls-tree', '-z', '-l', oid];
    if (rel) args.push('--', rel + '/');
    return this.cache.through('tree:' + oid + ':' + rel, async () => parseLsTree(await this.gitOut(args)));
  }

  private async headInfo(refs: MirroredRefs): Promise<{ committedAt: number; message: string } | null> {
    if (!refs.head.oid) return null;
    const out = await this.gitOut(['log', '-1', '-z', '--format=%ct%x00%B', refs.head.oid], { okCodes: [128] });
    const [ct, ...rest] = out.split('\0');
    return Number.isFinite(Number(ct)) && ct ? { committedAt: Number(ct), message: rest[0] ?? '' } : null;
  }

  /** What the commit box starts with (MERGE_MSG, SQUASH_MSG, a fresh COMMIT_EDITMSG, the template). */
  async message(): Promise<Prefill> {
    const { paths, refs } = await this.open();
    return prefillMessage(paths, await this.headInfo(refs));
  }

  async stage(paths: readonly string[] | 'all'): Promise<number> {
    const { ctx } = await this.open();
    return stageFiles(ctx, paths);
  }

  async unstage(paths: readonly string[] | 'all'): Promise<number> {
    const { ctx, refs } = await this.open();
    return unstageFiles(ctx, paths, refs.head.oid === null);
  }

  async stageHunk(
    relPath: string,
    hunk: { oldStart: number; newStart: number; header: string },
    unstage: boolean,
  ): Promise<void> {
    const rel = assertRelPath(relPath);
    const { ctx } = await this.open();
    const file = await this.diff({ against: unstage ? 'staged' : 'unstaged', path: rel }, 3);
    const found = file.hunks.find(
      (h) => h.oldStart === hunk.oldStart && h.newStart === hunk.newStart && h.header === hunk.header,
    );
    if (!found) fail('This change moved.', 'Refresh and try again.');
    await applyHunk(ctx, file, found, unstage);
  }

  /** Whether the commit would be signed (the PC's own setup), for the commit box. */
  async signing(): Promise<SigningSetup> {
    return this.pc.signing();
  }

  /** Commits what is staged as `identity` (null = the PC's own). Returns what was made. */
  async commitChanges(
    message: string,
    identity: PcIdentity | null,
  ): Promise<{ oid: string; branch: string; subject: string; signed: boolean; identity: PcIdentity }> {
    const { paths, refs, ctx } = await this.open();
    if (!refs.head.ref) fail('Switch to a branch in the sandbox first.');
    const who = identity ?? (await this.pc.identity());
    if (!who)
      fail(
        'Your PC has no git name and email.',
        "Set user.name and user.email in your PC's git config, or save an identity in Settings.",
      );
    const signing = await this.pc.signing();
    const t = treeArgs(ctx);
    const unmerged =
      (await this.runner.ok([...t.args, 'ls-files', '-u', '-z'], { env: 'read', extraEnv: t.env, config: t.config }))
        .stdout.length > 0;
    let headTree: string | null = null;
    if (refs.head.oid) {
      const r = await this.runner.ok([...this.gitDirArgs(), 'rev-parse', refs.head.oid + '^{tree}']);
      headTree = r.stdout.toString('utf8').trim();
    }
    const mergeHeads: string[] = [];
    try {
      const f = path.join(paths.gitDir, 'MERGE_HEAD');
      assertNoLinks(paths.gitDir, f);
      for (const line of fs.readFileSync(f, 'utf8').split('\n').slice(0, 20))
        if (isOid(line.trim())) mergeHeads.push(line.trim());
    } catch {
      // not merging
    }
    const made = await commitStaged(ctx, {
      headOid: refs.head.oid,
      ref: refs.head.ref,
      mergeHeads: mergeHeads.slice(0, 8),
      message,
      author: who,
      signKey: signing.on ? signing.key : null,
      unmerged,
      headTree,
    });
    return { ...made, branch: refs.head.ref.replace(/^refs\/heads\//, ''), signed: signing.on, identity: who };
  }
}

/** A revision as a caller may give it: HEAD, a name, or an id. Never an option. */
function assertRevOrName(rev: string): string {
  if (rev === 'HEAD' || isOid(rev)) return rev;
  if (!rev || rev.startsWith('-') || rev.length > 255 || /[\x00-\x20\x7f~^:?*[\\]/.test(rev))
    fail('That is not a branch or commit.');
  void assertRev;
  return rev;
}

function toCode(rel: string, at: string, bytes: Buffer): CodeBlock {
  const tooBig = bytes.length > MAX_FILE_BYTES;
  const data = tooBig ? bytes.subarray(0, MAX_FILE_BYTES) : bytes;
  if (data.subarray(0, 8192).includes(0)) return { path: rel, at, binary: true, lines: [], truncated: false };
  const all = data.toString('utf8').replace(/\r\n?/g, '\n').split('\n');
  if (all[all.length - 1] === '') all.pop();
  const lines = all.slice(0, MAX_CODE_LINES).map((l) => clean(l));
  return { path: rel, at, binary: false, lines, truncated: tooBig || all.length > MAX_CODE_LINES };
}

function readFileBounded(workTree: string, rel: string): Buffer {
  const file = path.join(workTree, ...rel.split('/'));
  assertNoLinks(workTree, file);
  const st = fs.statSync(file, { throwIfNoEntry: false });
  if (!st?.isFile()) fail('That file is not there.');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(st.size, MAX_FILE_BYTES + 1));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function readWorktreeFile(workTree: string, rel: string): CodeBlock {
  return toCode(rel, 'worktree', readFileBounded(workTree, rel));
}

/** An untracked file as an all-added diff, built here (git does not diff what it does not track). */
function readUntracked(workTree: string, rel: string): DiffFile {
  const code = readWorktreeFile(workTree, rel);
  if (code.binary)
    return { path: rel, status: 'added', binary: true, additions: 0, deletions: 0, hunks: [], truncated: false };
  const lines = code.lines.slice(0, MAX_DIFF_LINES);
  return {
    path: rel,
    status: 'added',
    binary: false,
    additions: code.lines.length,
    deletions: 0,
    truncated: code.truncated || code.lines.length > MAX_DIFF_LINES,
    hunks: lines.length
      ? [
          {
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: lines.length,
            header: '@@ -0,0 +1,' + lines.length + ' @@',
            lines: lines.map((text, i) => ({ kind: 'add' as const, text, newNo: i + 1 })),
          },
        ]
      : [],
  };
}
