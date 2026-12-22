// The git feature's work, over src/host/git: finds the project, asks the host service, writes the identity settings
// through the same config file Settings uses, and audits commits. Talks only through io; never prints.
import fs from 'node:fs';
import path from 'node:path';
import { hereDir } from '../../../cli/commands/projects/here.js';
import { ProjectsService } from '../../../cli/services/index.js';
import { fail, isInsideOrEqual } from '../../../core/util/index.js';
import { AuditLog } from '../../../host/audit/index.js';
import { GitRunner, GitService } from '../../../host/git/index.js';
import { implement, reloadSettings, type AppContext } from '../../context.js';
import { cancelled } from '../../kernel/index.js';
import { ConfigFile } from '../settings/settings-file.js';
import {
  gitBlame,
  gitCommit,
  gitCommitChanges,
  gitPush,
  gitDiff,
  gitFile,
  gitIdentities,
  gitIdentityAdd,
  gitIdentityRemove,
  gitIdentityUse,
  gitLog,
  gitMessage,
  gitStage,
  gitStageHunk,
  gitState,
  gitStatus,
  gitTree,
  gitUnstage,
  type GitIdentities,
} from './git.def.js';

const runners = new Map<string, GitRunner>();
const services = new Map<string, GitService>();

/** The project's folder: the one asked for (or the folder you are in), which must be inside one of your projects. */
export function projectFolder(ctx: AppContext, given: string | undefined): string {
  const candidate = path.resolve(given ?? hereDir(ctx));
  const rows = new ProjectsService(ctx).rows();
  const row = rows.find((r) => isInsideOrEqual(r.folder, candidate));
  if (!row) return fail("That folder isn't one of your projects.", 'Add the project first.');
  // The nearest folder from here up to the project that has a .git.
  for (let dir = candidate; isInsideOrEqual(row.folder, dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (dir === path.dirname(dir)) break;
  }
  return fail("This folder isn't a git repository.", 'Open a project that has a .git folder.');
}

export function gitServiceFor(ctx: AppContext, given: string | undefined): GitService {
  const storage = path.join(ctx.storageRoot, 'git');
  let runner = runners.get(storage);
  if (!runner) {
    runner = new GitRunner({
      storage,
      // A git.exe the sandbox could have written is never the one this PC runs.
      refuseInside: () => [
        ...new ProjectsService(ctx).rows().map((r) => r.folder),
        ctx.dataPath,
        ...ctx.loaded.config.projects.roots,
      ],
    });
    runners.set(storage, runner);
  }
  const folder = projectFolder(ctx, given);
  const key = storage + '|' + folder.toLowerCase();
  let service = services.get(key);
  if (!service) {
    service = new GitService(runner, folder);
    services.set(key, service);
  }
  return service;
}

function currentIdentity(ctx: AppContext, folder: string): string {
  const chosen = ctx.loaded.config.git.projectIdentity[folder];
  return chosen ?? 'pc';
}

function audit(ctx: AppContext, text: string, project: string): void {
  try {
    const { days, maxMb } = ctx.loaded.config.audit;
    new AuditLog(AuditLog.dirFor(ctx.storageRoot, ctx.dataPath), { days, maxMb }).append([
      { t: new Date().toISOString(), k: 'note', p: text, w: project },
    ]);
  } catch {
    // The audit log is a record, never a reason for a commit to fail.
  }
}

export const gitStateRun = implement(gitState, (ctx, input) => {
  const service = gitServiceFor(ctx, input.project);
  // Nothing changed since last time: the answer is ready, no promise, no process.
  return service.stateIfUnchanged() ?? service.state();
});
export const gitStatusRun = implement(gitStatus, (ctx, input) =>
  gitServiceFor(ctx, input.project).status(input.untracked),
);
export const gitLogRun = implement(gitLog, (ctx, input) =>
  gitServiceFor(ctx, input.project).log({
    ref: input.ref,
    path: input.path,
    text: input.text,
    author: input.author,
    cursor: input.cursor,
    limit: input.limit,
  }),
);
export const gitCommitRun = implement(gitCommit, (ctx, input) => gitServiceFor(ctx, input.project).commit(input.oid));
export const gitDiffRun = implement(gitDiff, (ctx, input) =>
  gitServiceFor(ctx, input.project).diff(
    input.oid ? { oid: input.oid, path: input.path } : { against: input.against, path: input.path },
    input.context,
  ),
);
export const gitFileRun = implement(gitFile, (ctx, input) =>
  gitServiceFor(ctx, input.project).file(input.at, input.path),
);
export const gitBlameRun = implement(gitBlame, (ctx, input) =>
  gitServiceFor(ctx, input.project).blame(input.at, input.path),
);
export const gitTreeRun = implement(gitTree, async (ctx, input) => ({
  entries: await gitServiceFor(ctx, input.project).tree(input.at, input.folder),
}));
export const gitMessageRun = implement(gitMessage, (ctx, input) => gitServiceFor(ctx, input.project).message());

export const gitIdentitiesRun = implement(gitIdentities, async (ctx, input): Promise<GitIdentities> => {
  const service = gitServiceFor(ctx, input.project);
  return {
    pc: await service.pc.identity(),
    saved: ctx.loaded.config.git.identities,
    current: currentIdentity(ctx, service.projectDir),
    signing: (await service.signing()).on,
  };
});

function pathsOrAll(input: { paths: string[]; all: boolean }): string[] | 'all' {
  if (input.all) return 'all';
  if (!input.paths.length) return fail('Say which files.', 'Give file names, or use --all.');
  return input.paths;
}

export const gitStageRun = implement(gitStage, async (ctx, input) => ({
  staged: await gitServiceFor(ctx, input.project).stage(pathsOrAll(input)),
}));
export const gitUnstageRun = implement(gitUnstage, async (ctx, input) => ({
  unstaged: await gitServiceFor(ctx, input.project).unstage(pathsOrAll(input)),
}));
export const gitStageHunkRun = implement(gitStageHunk, async (ctx, input) => {
  await gitServiceFor(ctx, input.project).stageHunk(
    input.path,
    { oldStart: input.oldStart, newStart: input.newStart, header: input.header },
    input.unstage,
  );
  return { ok: true as const };
});

export const gitCommitChangesRun = implement(gitCommitChanges, async (ctx, input, io) => {
  const service = gitServiceFor(ctx, input.project);
  const git = ctx.loaded.config.git;
  const id = input.identity ?? currentIdentity(ctx, service.projectDir);
  const saved = id === 'pc' ? null : git.identities.find((i) => i.id === id);
  if (id !== 'pc' && !saved) fail('There is no identity called "' + id + '".', 'Save it first as a commit identity.');
  let message = input.message;
  if (message === undefined) {
    const prefill = await service.message();
    message = await io.text({
      title: 'Commit message',
      lines: [(await service.signing()).on ? 'Signed with your own setup.' : 'Unsigned.'],
      initial: prefill.text,
      validate: (v) => (v.trim() ? true : 'Write a commit message.'),
    });
    if (message === undefined) cancelled();
  }
  const made = await service.commitChanges(message, saved ? { name: saved.name, email: saved.email } : null);
  if (input.rememberForProject && id !== currentIdentity(ctx, service.projectDir)) {
    const outcome = ConfigFile.user(ctx.loaded.configPath).set(['git', 'projectIdentity'], {
      ...git.projectIdentity,
      [service.projectDir]: id,
    });
    if (typeof outcome === 'object') fail("Couldn't save that identity for the project.", outcome.problems.join(' '));
    reloadSettings(ctx);
  }
  audit(
    ctx,
    'committed ' + made.oid.slice(0, 8) + ' on ' + made.branch + ' as ' + made.identity.name,
    service.projectDir,
  );
  return made;
});

function saveIdentities(ctx: AppContext, identities: unknown): void {
  const outcome = ConfigFile.user(ctx.loaded.configPath).set(['git', 'identities'], identities);
  if (typeof outcome === 'object') fail("Couldn't save the identities.", outcome.problems.join(' '));
  reloadSettings(ctx);
}

export const gitIdentityAddRun = implement(gitIdentityAdd, (ctx, input) => {
  const others = ctx.loaded.config.git.identities.filter((i) => i.id !== input.id);
  saveIdentities(ctx, [...others, { id: input.id, name: input.name, email: input.email }]);
  return { message: 'Saved "' + input.id + '" (' + input.name + ' <' + input.email + '>).' };
});

export const gitIdentityRemoveRun = implement(gitIdentityRemove, (ctx, input) => {
  const git = ctx.loaded.config.git;
  if (!git.identities.some((i) => i.id === input.id)) fail('There is no identity called "' + input.id + '".');
  saveIdentities(
    ctx,
    git.identities.filter((i) => i.id !== input.id),
  );
  const stale = Object.entries(git.projectIdentity).filter(([, v]) => v === input.id);
  if (stale.length) {
    const rest = Object.fromEntries(Object.entries(git.projectIdentity).filter(([, v]) => v !== input.id));
    ConfigFile.user(ctx.loaded.configPath).set(['git', 'projectIdentity'], rest);
    reloadSettings(ctx);
  }
  return { message: 'Removed "' + input.id + '".' };
});

export const gitIdentityUseRun = implement(gitIdentityUse, (ctx, input) => {
  const git = ctx.loaded.config.git;
  const folder = gitServiceFor(ctx, input.project).projectDir;
  if (input.id !== 'pc' && !git.identities.some((i) => i.id === input.id))
    fail('There is no identity called "' + input.id + '".', 'Save it first as a commit identity.');
  const outcome = ConfigFile.user(ctx.loaded.configPath).set(['git', 'projectIdentity'], {
    ...git.projectIdentity,
    [folder]: input.id,
  });
  if (typeof outcome === 'object') fail("Couldn't save that.", outcome.problems.join(' '));
  reloadSettings(ctx);
  return { message: folder + ' commits as ' + input.id + '.' };
});

export const gitPushRun = implement(gitPush, async (ctx, input, io) => {
  const service = gitServiceFor(ctx, input.project);
  const trusted = ctx.loaded.config.git.trustedPushHosts;
  io.progress('Looking at the remote address');
  const plan = await service.pushPlan(trusted);
  if (!plan.trusted) {
    const answer = await io.choose({
      title: 'Push to ' + plan.host + '?',
      lines: [
        'This project sends ' + plan.branch + ' to ' + plan.url + ', which is not github.com or a host you trust.',
      ],
      choices: [
        { value: 'once', label: 'Push this once' },
        { value: 'always', label: 'Push, and trust ' + plan.host + ' from now on' },
      ],
      noTerminal: {
        message: plan.host + " isn't a host you trust yet.",
        fix: 'Add it to git.trustedPushHosts in Settings, or push from a terminal and choose to trust it.',
      },
    });
    if (answer === undefined) cancelled();
    if (answer === 'always' && /^[a-z0-9.-]{1,253}(:\d{1,5})?$/.test(plan.host)) {
      const outcome = ConfigFile.user(ctx.loaded.configPath).set(['git', 'trustedPushHosts'], [...trusted, plan.host]);
      if (typeof outcome === 'object') fail("Couldn't save the trusted host.", outcome.problems.join(' '));
      reloadSettings(ctx);
    }
  }
  if (input.force) {
    if (!plan.leaseOid) fail('There is nothing to compare with yet.', 'Fetch in the sandbox first, then force push.');
    const yes = await io.confirm({
      title: 'Overwrite ' + plan.branch + ' on ' + plan.host + '?',
      lines: ['Commits that are only on the remote branch are lost, unless it changed since you last fetched.'],
      yes: 'Force push',
      danger: true,
      typed: plan.branch,
    });
    if (!yes) cancelled();
  }
  io.progress('Pushing ' + plan.branch);
  const done = await service.push(plan, input.force);
  audit(
    ctx,
    'pushed ' + done.oid.slice(0, 8) + ' on ' + done.branch + ' to ' + plan.host + (done.forced ? ' (forced)' : ''),
    service.projectDir,
  );
  return { branch: done.branch, oid: done.oid, host: plan.host, forced: done.forced };
});
