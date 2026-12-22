// Git for a project, seen from this PC: its state, changes, history, files and blame, staging and commits. Pure:
// schemas, wording and CLI hints; git.run.ts does the work through src/host/git (a host-owned shadow git dir, never the
// project's own config or hooks). Every string a query returns came from the repo, so each has a limit.
import { z } from 'zod';
import {
  CodeBlockSchema,
  DiffFileSchema,
  defineOperation,
  defineQuery,
  type CodeBlock,
  type DiffFile,
} from '../../kernel/index.js';

const NOT_YET = 'package G2 (menu) or W4 (web) adds this page and removes the exemption; the command line is complete';
const OTHER_SURFACES = { except: { menu: NOT_YET, web: NOT_YET } } as const;

const Project = z
  .string()
  .max(1024)
  .optional()
  .describe('The project folder on this PC (left out: the folder you are in; it must be one of your projects)');

const Oid = z.string().min(1).max(64);
const Short = (n: number) => z.string().max(n);

const ChangeKind = z.enum(['added', 'modified', 'deleted', 'renamed', 'typechange']);
export const FileChangeSchema = z.object({
  path: Short(1024),
  oldPath: Short(1024).optional(),
  kind: ChangeKind,
  additions: z.number().int().min(0).optional().describe('Lines added'),
  deletions: z.number().int().min(0).optional().describe('Lines removed'),
});

export const GitStateSchema = z.object({
  branch: Short(256).nullable().describe('The branch, or none when HEAD is detached'),
  head: Oid.nullable().describe('The commit it is on'),
  upstream: Short(256).nullable().describe('The branch it follows'),
  ahead: z.number().int().min(0),
  behind: z.number().int().min(0),
  changed: z.number().int().min(0).describe('Files with changes'),
  conflicted: z.number().int().min(0),
  merging: z.boolean(),
  problems: z.array(Short(300)).max(20),
  stamp: Short(32).describe('Changes when the repository does'),
});
export type GitState = z.output<typeof GitStateSchema>;

export const GitStatusSchema = z.object({
  staged: z.array(FileChangeSchema).max(2000),
  unstaged: z.array(FileChangeSchema).max(2000),
  untracked: z.array(Short(1024)).max(2000),
  conflicted: z.array(Short(1024)).max(2000),
  truncated: z.boolean().describe('Some files are left out (too many, or untracked files skipped)'),
  updating: z.boolean().describe('Showing the last result while a new one is made'),
  tookMs: z.number().int().min(0),
  branch: Short(256).nullable(),
  head: Oid.nullable(),
  upstream: Short(256).nullable(),
  ahead: z.number().int().min(0),
  behind: z.number().int().min(0),
});
export type GitStatus = z.output<typeof GitStatusSchema>;

export const LogCommitSchema = z.object({
  oid: Oid,
  parents: z.array(Oid).max(8),
  author: Short(200),
  email: Short(200),
  when: z.number().int().min(0).describe('Unix seconds'),
  subject: Short(1000),
  refs: z.array(Short(200)).max(30),
  pushed: z.boolean().describe('The remote has it'),
});
export const GitLogSchema = z.object({
  commits: z.array(LogCommitSchema).max(500),
  next: z.number().int().nullable().describe('The cursor of the next page, if there is one'),
});
export type GitLog = z.output<typeof GitLogSchema>;

export const GitCommitSchema = z.object({
  oid: Oid,
  parents: z.array(Oid).max(8),
  author: Short(200),
  email: Short(200),
  authored: z.number().int().min(0),
  committer: Short(200),
  committed: z.number().int().min(0),
  subject: Short(1000),
  body: Short(64 * 1024),
  files: z
    .array(
      z.object({
        path: Short(1024),
        oldPath: Short(1024).optional(),
        status: ChangeKind,
        additions: z.number(),
        deletions: z.number(),
      }),
    )
    .max(2000),
  diff: z.array(DiffFileSchema).max(300),
});
export type GitCommit = z.output<typeof GitCommitSchema>;

export const GitTreeSchema = z.object({
  entries: z
    .array(
      z.object({
        name: Short(255),
        kind: z.enum(['file', 'folder', 'link', 'submodule']),
        size: z.number().int().min(0).optional(),
      }),
    )
    .max(5000),
});

export const GitMessageSchema = z.object({
  text: Short(64 * 1024).describe('The message to start with'),
  from: z.enum(['merge', 'squash', 'prepared', 'template', 'none']).describe('Where it came from'),
});

const IdentitySchema = z.object({ name: Short(200), email: Short(200) });
export const GitIdentitiesSchema = z.object({
  pc: IdentitySchema.nullable().describe("Your PC's own git name and email, if it has them"),
  saved: z.array(z.object({ id: Short(32), name: Short(100), email: Short(200) })).max(20),
  current: Short(32).describe('"pc", or the id of the identity this project commits as'),
  signing: z.boolean().describe("Commits are signed with your PC's own setup"),
});
export type GitIdentities = z.output<typeof GitIdentitiesSchema>;

const Context = z.number().int().min(0).max(50).default(3).describe('Lines of context around each change');

const when = (s: number): string => new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ');
const KIND_MARK = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', typechange: 'T' } as const;
const counts = (c: { additions?: number; deletions?: number }): string =>
  c.additions === undefined ? '' : '  +' + c.additions + ' -' + (c.deletions ?? 0);
const changeLine = (c: z.output<typeof FileChangeSchema>): string =>
  '  ' + KIND_MARK[c.kind] + ' ' + (c.oldPath ? c.oldPath + ' -> ' : '') + c.path + counts(c);

/** A diff as the text a terminal shows (unified, with line numbers left out). */
export function diffText(file: DiffFile): string {
  const head =
    file.path + (file.oldPath ? ' (was ' + file.oldPath + ')' : '') + '  +' + file.additions + ' -' + file.deletions;
  if (file.binary) return head + '\n  Binary file.';
  const body = file.hunks.flatMap((h) => [
    h.header,
    ...h.lines.map((l) => (l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' ') + l.text),
  ]);
  return [head, ...body, ...(file.truncated ? ['  (more lines than are shown)'] : [])].join('\n');
}

/** A file or blame as numbered lines. */
export function codeText(code: CodeBlock): string {
  if (code.binary) return code.path + ': binary file.';
  const width = String(code.lines.length).length;
  const rows = code.lines.map((line, i) => {
    const b = code.blame?.[i];
    const who = b
      ? b.oid.slice(0, 8) + ' ' + b.author.slice(0, 16).padEnd(16) + ' ' + when(b.when).slice(0, 10) + '  '
      : '';
    return who + String(i + 1).padStart(width) + '  ' + line;
  });
  return [...rows, ...(code.truncated ? ['(more lines than are shown)'] : [])].join('\n');
}

export const gitState = defineQuery({
  id: 'git.state',
  title: 'Git state',
  summary: 'the branch, what it follows and how far ahead or behind it is',
  input: z.object({ project: Project }),
  output: GitStateSchema,
  live: { everyMs: 2000 },
  surfaces: OTHER_SURFACES,
  text: (o) =>
    [
      'Branch   ' + (o.branch ?? '(detached)'),
      'Commit   ' + (o.head ? o.head.slice(0, 8) : '(none yet)'),
      'Follows  ' + (o.upstream ? o.upstream + '  (' + o.ahead + ' to push, ' + o.behind + ' to pull)' : '-'),
      'Changed  ' + o.changed + (o.conflicted ? ', ' + o.conflicted + ' with conflicts' : ''),
      ...(o.merging ? ['Merging  in progress'] : []),
      ...o.problems,
    ].join('\n'),
  cli: { name: 'git', action: 'state', json: true },
});

export const gitStatus = defineQuery({
  id: 'git.status',
  title: 'Changes',
  summary: 'the changed files of a project: staged, unstaged, untracked and conflicted',
  input: z.object({
    project: Project,
    untracked: z.enum(['all', 'no']).default('all').describe('Show untracked files (all) or leave them out (no)'),
  }),
  output: GitStatusSchema,
  live: { everyMs: 3000 },
  surfaces: OTHER_SURFACES,
  text: (o) => {
    const section = (title: string, rows: string[]): string[] =>
      rows.length ? [title + ' (' + rows.length + ')', ...rows] : [];
    const lines = [
      ...section('Staged', o.staged.map(changeLine)),
      ...section('Changes', o.unstaged.map(changeLine)),
      ...section(
        'Untracked',
        o.untracked.map((p) => '  ? ' + p),
      ),
      ...section(
        'Conflicts',
        o.conflicted.map((p) => '  U ' + p),
      ),
    ];
    const head =
      (o.branch ?? '(detached)') +
      (o.upstream ? ' -> ' + o.upstream + ' (' + o.ahead + ' to push, ' + o.behind + ' to pull)' : '');
    return [
      head,
      ...(lines.length ? lines : ['Nothing changed.']),
      ...(o.truncated ? ['Some files are left out.'] : []),
      ...(o.updating ? ['updating…'] : []),
    ].join('\n');
  },
  cli: { name: 'git', action: 'status', json: true, flags: { untracked: { flag: '--untracked', value: 'all|no' } } },
});

export const gitLog = defineQuery({
  id: 'git.log',
  title: 'History',
  summary: 'the commits of a branch (or all), newest first',
  input: z.object({
    project: Project,
    ref: Short(255).default('HEAD').describe('A branch, a commit id, or "all" for every branch'),
    path: Short(1024).optional().describe('Only commits that changed this file (follows renames)'),
    text: Short(200).optional().describe('Only commits whose message has this text'),
    author: Short(200).optional().describe('Only commits by this author'),
    cursor: z.number().int().min(0).max(1e7).optional().describe('Where the page starts (from the last page)'),
    limit: z.number().int().min(1).max(500).default(200).describe('How many commits'),
  }),
  output: GitLogSchema,
  surfaces: OTHER_SURFACES,
  text: (o) =>
    [
      ...o.commits.map(
        (c) =>
          c.oid.slice(0, 8) +
          '  ' +
          when(c.when) +
          '  ' +
          c.author.slice(0, 20).padEnd(20) +
          '  ' +
          c.subject +
          (c.refs.length ? '  (' + c.refs.join(', ') + ')' : '') +
          (c.pushed ? '' : '  [not pushed]'),
      ),
      ...(o.commits.length ? [] : ['No commits.']),
      ...(o.next !== null ? ['More: --cursor ' + o.next] : []),
    ].join('\n'),
  cli: {
    name: 'git',
    action: 'log',
    json: true,
    flags: {
      ref: { flag: '--ref', value: 'branch' },
      path: { flag: '--path', value: 'file' },
      text: { flag: '--text', value: 'text' },
      author: { flag: '--author', value: 'name' },
      cursor: { flag: '--cursor', value: 'n' },
      limit: { flag: '--limit', value: 'n' },
    },
  },
});

export const gitCommit = defineQuery({
  id: 'git.commit',
  title: 'Commit',
  summary: 'one commit: who, when, the message, its files and their changes',
  input: z.object({ project: Project, oid: Short(255).describe('The commit (id, branch or HEAD)') }),
  output: GitCommitSchema,
  surfaces: OTHER_SURFACES,
  text: (o) =>
    [
      'commit ' + o.oid,
      'Author  ' + o.author + ' <' + o.email + '>  ' + when(o.authored),
      '',
      o.body,
      '',
      ...o.files.map(
        (f) =>
          '  ' +
          KIND_MARK[f.status] +
          ' ' +
          (f.oldPath ? f.oldPath + ' -> ' : '') +
          f.path +
          '  +' +
          f.additions +
          ' -' +
          f.deletions,
      ),
      '',
      ...o.diff.map(diffText),
    ].join('\n'),
  cli: { name: 'git', action: 'show', json: true, positional: ['oid'] },
});

export const gitDiff = defineQuery({
  id: 'git.diff',
  title: 'Diff',
  summary: "one file's changes: in a commit, staged, unstaged, or an untracked file",
  input: z.object({
    project: Project,
    path: Short(1024).describe('The file, relative to the project'),
    oid: Short(255).optional().describe('Show the file in this commit'),
    against: z
      .enum(['staged', 'unstaged', 'untracked'])
      .default('unstaged')
      .describe('Without a commit: what to compare'),
    context: Context,
  }),
  output: DiffFileSchema,
  surfaces: OTHER_SURFACES,
  text: diffText,
  cli: {
    name: 'git',
    action: 'diff',
    json: true,
    positional: ['path'],
    flags: {
      oid: { flag: '--commit', value: 'id' },
      against: { flag: '--against', value: 'staged|unstaged|untracked' },
      context: { flag: '--context', value: 'n' },
    },
  },
});

export const gitFile = defineQuery({
  id: 'git.file',
  title: 'File',
  summary: 'a file as it is in a commit, in HEAD, or in the project',
  input: z.object({
    project: Project,
    path: Short(1024).describe('The file, relative to the project'),
    at: Short(255).default('HEAD').describe('A commit, a branch, HEAD, or "worktree" for the file on disk'),
  }),
  output: CodeBlockSchema,
  surfaces: OTHER_SURFACES,
  text: codeText,
  cli: {
    name: 'git',
    action: 'cat',
    json: true,
    positional: ['path'],
    flags: { at: { flag: '--at', value: 'commit' } },
  },
});

export const gitBlame = defineQuery({
  id: 'git.blame',
  title: 'Blame',
  summary: 'who last changed each line of a file',
  input: z.object({
    project: Project,
    path: Short(1024).describe('The file, relative to the project'),
    at: Short(255).default('HEAD').describe('A commit, a branch or HEAD'),
  }),
  output: CodeBlockSchema,
  surfaces: OTHER_SURFACES,
  text: codeText,
  cli: {
    name: 'git',
    action: 'blame',
    json: true,
    positional: ['path'],
    flags: { at: { flag: '--at', value: 'commit' } },
  },
});

export const gitTree = defineQuery({
  id: 'git.tree',
  title: 'Files',
  summary: 'the files and folders in a commit',
  input: z.object({
    project: Project,
    at: Short(255).default('HEAD').describe('A commit, a branch or HEAD'),
    folder: Short(1024).default('').describe('A folder (left out: the top)'),
  }),
  output: GitTreeSchema,
  surfaces: OTHER_SURFACES,
  text: (o) =>
    o.entries.length
      ? o.entries
          .map((e) =>
            e.kind === 'folder' ? e.name + '/' : e.name + (e.size !== undefined ? '  ' + e.size + ' bytes' : ''),
          )
          .join('\n')
      : 'Nothing here.',
  cli: {
    name: 'git',
    action: 'ls',
    json: true,
    positional: ['folder'],
    flags: { at: { flag: '--at', value: 'commit' } },
  },
});

export const gitMessage = defineQuery({
  id: 'git.message',
  title: 'Commit message',
  summary: 'the message the commit box starts with (from a merge, a squash, a prepared message or the template)',
  input: z.object({ project: Project }),
  output: GitMessageSchema,
  access: 'owner',
  surfaces: OTHER_SURFACES,
  text: (o) => (o.text ? o.text : 'No message prepared.'),
  cli: { name: 'git', action: 'message', json: true },
});

export const gitIdentities = defineQuery({
  id: 'git.identities',
  title: 'Commit identities',
  summary: "the names you can commit as: your PC's own and the ones you saved",
  input: z.object({ project: Project }),
  output: GitIdentitiesSchema,
  access: 'owner',
  surfaces: OTHER_SURFACES,
  text: (o) =>
    [
      (o.current === 'pc' ? '* ' : '  ') +
        'pc  ' +
        (o.pc ? o.pc.name + ' <' + o.pc.email + '>' : '(your PC has no git name and email)'),
      ...o.saved.map((s) => (o.current === s.id ? '* ' : '  ') + s.id + '  ' + s.name + ' <' + s.email + '>'),
      o.signing ? 'Commits are signed.' : 'Commits are unsigned.',
    ].join('\n'),
  cli: { name: 'git', action: 'identity list', json: true },
});

const Paths = z.array(Short(1024)).max(2000).default([]).describe('The files');
const All = z.boolean().default(false).describe('Every changed file');

export const gitStage = defineOperation({
  id: 'git.stage',
  title: 'Stage',
  summary: 'stage files for the next commit',
  input: z.object({ project: Project, paths: Paths, all: All }),
  output: z.object({ staged: z.number().int().describe('How many files (-1: all)') }),
  surfaces: OTHER_SURFACES,
  text: (o) =>
    o.staged < 0 ? 'Staged everything.' : 'Staged ' + o.staged + ' file' + (o.staged === 1 ? '' : 's') + '.',
  cli: { name: 'git', action: 'stage', positional: ['paths'], flags: { all: { flag: '--all' } } },
});

export const gitUnstage = defineOperation({
  id: 'git.unstage',
  title: 'Unstage',
  summary: 'take files out of the next commit',
  input: z.object({ project: Project, paths: Paths, all: All }),
  output: z.object({ unstaged: z.number().int().describe('How many files (-1: all)') }),
  surfaces: OTHER_SURFACES,
  text: (o) =>
    o.unstaged < 0 ? 'Unstaged everything.' : 'Unstaged ' + o.unstaged + ' file' + (o.unstaged === 1 ? '' : 's') + '.',
  cli: { name: 'git', action: 'unstage', positional: ['paths'], flags: { all: { flag: '--all' } } },
});

export const gitStageHunk = defineOperation({
  id: 'git.stageHunk',
  title: 'Stage a change',
  summary: 'stage (or unstage) one change of a file, as shown by diff',
  input: z.object({
    project: Project,
    path: Short(1024).describe('The file'),
    oldStart: z.number().int().min(0).max(1e9).describe("The change's first line in the old file (from diff)"),
    newStart: z.number().int().min(0).max(1e9).describe("The change's first line in the new file (from diff)"),
    header: Short(1000).describe('The "@@ ... @@" line of the change (from diff)'),
    unstage: z.boolean().default(false).describe('Take it out of the next commit instead'),
  }),
  output: z.object({ ok: z.literal(true) }),
  surfaces: OTHER_SURFACES,
  text: () => 'Done.',
  cli: {
    name: 'git',
    action: 'stage-hunk',
    positional: ['path'],
    flags: {
      oldStart: { flag: '--old-start', value: 'n' },
      newStart: { flag: '--new-start', value: 'n' },
      header: { flag: '--header', value: 'line' },
      unstage: { flag: '--unstage' },
    },
  },
});

export const gitCommitChanges = defineOperation({
  id: 'git.commitChanges',
  title: 'Commit',
  summary: 'commit what is staged (no repo hooks run here; signed with your own setup when you have one)',
  input: z.object({
    project: Project,
    message: z
      .string()
      .max(64 * 1024)
      .optional()
      .describe('The message (left out: asked, starting with a prepared one)'),
    identity: Short(32).optional().describe('"pc" or a saved identity (left out: the one this project uses)'),
    rememberForProject: z.boolean().default(false).describe('Use this identity for this project from now on'),
  }),
  output: z.object({
    oid: Oid,
    branch: Short(256),
    subject: Short(1000),
    signed: z.boolean(),
    identity: IdentitySchema,
  }),
  surfaces: OTHER_SURFACES,
  text: (o) =>
    'Committed ' +
    o.oid.slice(0, 8) +
    ' on ' +
    o.branch +
    ' as ' +
    o.identity.name +
    (o.signed ? ' (signed)' : ' (unsigned)') +
    ': ' +
    o.subject,
  cli: {
    name: 'git',
    action: 'commit',
    flags: {
      message: { flag: '--message', short: '-m', value: 'text' },
      identity: { flag: '--identity', value: 'id' },
      rememberForProject: { flag: '--remember' },
    },
  },
});

export const gitIdentityAdd = defineOperation({
  id: 'git.identity.add',
  title: 'Add a commit identity',
  summary: 'save a name and email you can commit as',
  input: z.object({
    id: z
      .string()
      .regex(/^[a-z0-9-]{1,32}$/)
      .describe('A short name for it ("work")'),
    name: Short(100).min(1).describe('Name on the commits'),
    email: z
      .string()
      .min(3)
      .max(200)
      .regex(/^[^\s<>@]+@[^\s<>@]+$/)
      .describe('Email on the commits'),
  }),
  output: z.object({ message: Short(300) }),
  surfaces: OTHER_SURFACES,
  text: (o) => o.message,
  cli: { name: 'git', action: 'identity add', positional: ['id', 'name', 'email'] },
});

export const gitIdentityRemove = defineOperation({
  id: 'git.identity.remove',
  title: 'Remove a commit identity',
  summary: 'forget a saved identity',
  input: z.object({
    id: z
      .string()
      .regex(/^[a-z0-9-]{1,32}$/)
      .describe('Its short name'),
  }),
  output: z.object({ message: Short(300) }),
  surfaces: OTHER_SURFACES,
  text: (o) => o.message,
  cli: { name: 'git', action: 'identity remove', positional: ['id'] },
});

export const gitIdentityUse = defineOperation({
  id: 'git.identity.use',
  title: 'Commit as',
  summary: 'choose the identity this project commits as ("pc" = your PC\'s own)',
  input: z.object({ project: Project, id: Short(32).describe('"pc" or a saved identity') }),
  output: z.object({ message: Short(300) }),
  surfaces: OTHER_SURFACES,
  text: (o) => o.message,
  cli: { name: 'git', action: 'identity use', positional: ['id'] },
});

export const gitPush = defineOperation({
  id: 'git.push',
  title: 'Push',
  summary:
    'send the current branch to its remote from this PC (your own sign-in, no repo hooks; github.com, or a host you trust)',
  input: z.object({
    project: Project,
    force: z
      .boolean()
      .default(false)
      .describe(
        'Overwrite the remote branch, but only if it is still what you last fetched (asks you to type the branch)',
      ),
  }),
  output: z.object({
    branch: Short(256),
    oid: Oid,
    host: Short(253),
    forced: z.boolean(),
  }),
  surfaces: OTHER_SURFACES,
  text: (o) =>
    'Pushed ' + o.branch + ' (' + o.oid.slice(0, 8) + ') to ' + o.host + (o.forced ? ', overwriting it' : ''),
  cli: { name: 'git', action: 'push', flags: { force: { flag: '--force' } } },
});
