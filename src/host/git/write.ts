// What changes the project's git folder: the index (stage, unstage, a hunk), new objects (commit-tree) and one branch
// ref. All of it runs in the shadow git dir with the project's index and object folder named explicitly, so the
// sandbox's git finds the result, and none of it reads the project's config or runs its hooks.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks, fail } from '../../core/util/index.js';
import { cleanMessage } from '../../app/kernel/message.js';
import { patchForHunk } from '../../app/kernel/patch.js';
import type { DiffFile, DiffHunk } from '../../app/kernel/code.js';
import type { RepoPaths } from './locate.js';
import { assertRelPath, assertRev, validRefName, type GitRunner } from './runner.js';
import { parseConfigIni } from './parse.js';

const BUSY = 'An agent is using git in this project right now. Try again in a moment.';

export interface WriteContext {
  runner: GitRunner;
  paths: RepoPaths;
  shadowDir: string;
}

/** `--git-dir`/`--work-tree` plus the settings of the repo that are safe to take (line-ending handling). */
export function treeArgs(ctx: WriteContext): { args: string[]; config: string[]; env: Record<string, string> } {
  const config: string[] = [];
  try {
    const file = path.join(ctx.paths.commonDir, 'config');
    assertNoLinks(ctx.paths.commonDir, file);
    const st = fs.statSync(file);
    if (st.isFile() && st.size <= 256 * 1024) {
      const ini = parseConfigIni(fs.readFileSync(file, 'utf8'), (k) => k === 'core.autocrlf' || k === 'core.eol');
      const crlf = ini.values.get('core.autocrlf');
      const eol = ini.values.get('core.eol');
      if (crlf && /^(true|false|input)$/.test(crlf)) config.push('core.autocrlf=' + crlf);
      if (eol && /^(lf|crlf|native)$/.test(eol)) config.push('core.eol=' + eol);
    }
  } catch {
    // No readable config: git's defaults.
  }
  return {
    args: [
      '--git-dir=' + ctx.shadowDir,
      '--work-tree=' + ctx.paths.workTree,
      '--no-optional-locks',
      '-c',
      'core.ignoreSubmodules=all',
    ],
    config,
    env: {
      GIT_INDEX_FILE: path.join(ctx.paths.gitDir, 'index'),
      GIT_OBJECT_DIRECTORY: ctx.paths.objects[0],
      // Cleared from the environment only: git still follows the project's own objects/info/alternates, which
      // locateRepo has already checked to name folders inside the project.
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '',
    },
  };
}

function ensureNotBusy(ctx: WriteContext): void {
  if (fs.existsSync(path.join(ctx.paths.gitDir, 'index.lock'))) fail(BUSY);
}

function nulList(paths: readonly string[]): string {
  return paths.map((p) => assertRelPath(p)).join('\0') + '\0';
}

async function runWrite(ctx: WriteContext, args: string[], stdin?: string): Promise<void> {
  const t = treeArgs(ctx);
  ensureNotBusy(ctx);
  const r = await ctx.runner.run([...t.args, ...args], { env: 'read', extraEnv: t.env, config: t.config, stdin });
  if (r.timedOut) fail('Git took too long.', 'Try again.');
  if (r.code !== 0) {
    if (/index\.lock/.test(r.stderr)) fail(BUSY);
    fail('Git could not do that: ' + (r.stderr.trim().split('\n')[0] || 'exit code ' + r.code).slice(0, 300));
  }
}

export async function stageFiles(ctx: WriteContext, paths: readonly string[] | 'all'): Promise<number> {
  if (paths === 'all') {
    await runWrite(ctx, ['add', '--all']);
    return -1;
  }
  await runWrite(ctx, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], nulList(paths));
  return paths.length;
}

export async function unstageFiles(
  ctx: WriteContext,
  paths: readonly string[] | 'all',
  unborn: boolean,
): Promise<number> {
  const list = paths === 'all' ? [] : paths;
  if (unborn) {
    if (paths === 'all') await runWrite(ctx, ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', '.']);
    else
      await runWrite(
        ctx,
        ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'],
        nulList(list),
      );
    return paths === 'all' ? -1 : paths.length;
  }
  if (paths === 'all') await runWrite(ctx, ['restore', '--staged', '--', '.']);
  else await runWrite(ctx, ['restore', '--staged', '--pathspec-from-file=-', '--pathspec-file-nul'], nulList(list));
  return paths === 'all' ? -1 : paths.length;
}

export async function applyHunk(ctx: WriteContext, file: DiffFile, hunk: DiffHunk, reverse: boolean): Promise<void> {
  assertRelPath(file.path);
  if (file.oldPath) assertRelPath(file.oldPath);
  const patch = patchForHunk(file, hunk);
  try {
    await runWrite(ctx, ['apply', '--cached', ...(reverse ? ['--reverse'] : []), '--recount', '-'], patch);
  } catch (e) {
    if (e instanceof Error && e.message.includes('An agent is using git')) throw e;
    fail('This change moved.', 'Refresh and try again.');
  }
}

export interface CommitInput {
  headOid: string | null;
  /** refs/heads/<name> */
  ref: string;
  mergeHeads: readonly string[];
  message: string;
  author: { name: string; email: string };
  /** Sign with the PC's own setup: the key it names. */
  signKey: string | null;
  unmerged: boolean;
  headTree: string | null;
}

function zone(d: Date): string {
  const off = -d.getTimezoneOffset();
  const a = Math.abs(off);
  return (off < 0 ? '-' : '+') + String(Math.floor(a / 60)).padStart(2, '0') + String(a % 60).padStart(2, '0');
}

function readRefValue(commonDir: string, ref: string): string | null {
  const loose = path.join(commonDir, ref);
  try {
    assertNoLinks(commonDir, loose);
    const v = fs.readFileSync(loose, 'utf8').trim();
    if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v)) return v;
  } catch {
    // not a loose ref: look in packed-refs
  }
  try {
    for (const line of fs.readFileSync(path.join(commonDir, 'packed-refs'), 'utf8').split('\n'))
      if (line.endsWith(' ' + ref) && /^[0-9a-f]{40}([0-9a-f]{24})? /.test(line))
        return line.slice(0, line.indexOf(' '));
  } catch {
    // no packed-refs
  }
  return null;
}

/** Moves a branch from `expectedOld` to `next` under git's own lock file, and writes the reflog lines. */
/** A name or email as one reflog field: no control characters, no angle brackets. */
export function reflogField(text: string): string {
  return text
    .replace(/[\x00-\x1f\x7f<>]/g, '')
    .trim()
    .slice(0, 200);
}

const RENAME_TRIES = 4;
const RENAME_WAIT_MS = 50;

/** Renames the lock over the ref; Windows refuses while the sandbox's git or an editor holds the ref open. */
async function renameOverRef(
  lock: string,
  file: string,
  rename: (from: string, to: string) => Promise<void>,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(lock, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt >= RENAME_TRIES) {
        fs.rmSync(lock, { force: true });
        return fail(BUSY);
      }
      await new Promise((resolve) => setTimeout(resolve, RENAME_WAIT_MS));
    }
  }
}

export async function updateBranchRef(
  paths: RepoPaths,
  ref: string,
  expectedOld: string | null,
  next: string,
  who: { name: string; email: string },
  subject: string,
  rename: (from: string, to: string) => Promise<void> = fs.promises.rename,
): Promise<void> {
  if (!ref.startsWith('refs/heads/') || !validRefName(ref)) fail('That branch cannot be updated.');
  assertRev(next);
  const file = path.join(paths.commonDir, ref);
  assertNoLinks(paths.commonDir, file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + '.lock';
  let fd: number;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch {
    return fail(BUSY);
  }
  try {
    const current = readRefValue(paths.commonDir, ref);
    if (current !== expectedOld) {
      fs.closeSync(fd);
      fs.rmSync(lock);
      fd = -1;
      fail('The branch moved.', 'Refresh and try again.');
    }
    fs.writeSync(fd, next + '\n');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    await renameOverRef(lock, file, rename);
  } finally {
    if (fd !== -1) {
      fs.closeSync(fd);
      fs.rmSync(lock, { force: true });
    }
  }
  const now = new Date();
  const zero = '0'.repeat(next.length);
  const line =
    (expectedOld ?? zero) +
    ' ' +
    next +
    ' ' +
    reflogField(who.name) +
    ' <' +
    reflogField(who.email) +
    '> ' +
    Math.floor(now.getTime() / 1000) +
    ' ' +
    zone(now) +
    '\tcommit: ' +
    subject.replace(/[\r\n]+/g, ' ').slice(0, 500) +
    '\n';
  const logs: [string, string][] = [
    [paths.gitDir, path.join(paths.gitDir, 'logs', 'HEAD')],
    [paths.commonDir, path.join(paths.commonDir, 'logs', ref)],
  ];
  for (const [root, log] of logs) {
    assertNoLinks(root, log);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.appendFileSync(log, line);
  }
}

/** Writes the tree, makes the commit (no hooks; signed only with the PC's own setup) and moves the branch. */
export async function commitStaged(ctx: WriteContext, input: CommitInput): Promise<{ oid: string; subject: string }> {
  if (input.unmerged) fail('Fix the conflicts first.');
  ensureNotBusy(ctx);
  const t = treeArgs(ctx);
  const merging = input.mergeHeads.length > 0;
  const tree = (
    await ctx.runner.ok([...t.args, 'write-tree'], { env: 'read', extraEnv: t.env, config: t.config })
  ).stdout
    .toString('utf8')
    .trim();
  assertRev(tree);
  if (tree === input.headTree && !merging) fail('Nothing is staged.');
  const message = cleanMessage(input.message);
  if (!message) fail('Write a commit message.');
  const parents = [...(input.headOid ? [input.headOid] : []), ...input.mergeHeads.slice(0, 8)].map(assertRev);
  const args = [...t.args, 'commit-tree', tree];
  for (const p of parents) args.push('-p', p);
  if (input.signKey) args.push('-S' + input.signKey);
  args.push('-F', '-');
  const r = await ctx.runner.run(args, {
    env: input.signKey ? 'pc' : 'read',
    extraEnv: {
      ...t.env,
      GIT_AUTHOR_NAME: input.author.name,
      GIT_AUTHOR_EMAIL: input.author.email,
      GIT_COMMITTER_NAME: input.author.name,
      GIT_COMMITTER_EMAIL: input.author.email,
    },
    config: input.signKey ? [] : t.config,
    stdin: message + '\n',
    timeoutMs: input.signKey ? 60_000 : undefined,
  });
  if (r.code !== 0 || r.timedOut)
    fail(
      input.signKey ? 'Signing the commit failed.' : 'Git could not make the commit.',
      (r.stderr.trim().split('\n')[0] || 'Try again.').slice(0, 300),
    );
  const oid = assertRev(r.stdout.toString('utf8').trim());
  const subject = message.split('\n')[0];
  await updateBranchRef(ctx.paths, input.ref, input.headOid, oid, input.author, subject);
  if (merging)
    for (const name of ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE']) {
      const f = path.join(ctx.paths.gitDir, name);
      try {
        assertNoLinks(ctx.paths.gitDir, f);
        fs.rmSync(f, { force: true });
      } catch {
        // a link in its place is left alone
      }
    }
  return { oid, subject };
}
