import path from 'node:path';
import fs from 'node:fs';
import { AccountsService } from '../../services/index.js';
import { SandboxChannel } from '../../../host/channel/index.js';
import { describePrune, hostDataFolder, pruneStorage } from '../../../host/storage/index.js';
import { clearStaleLocks, RepoGuardStore, readDataSize, saveMarkedProjects } from '../../../host/guard/index.js';
import { ensureConpty, ensureTerminal } from '../../../host/tools/index.js';
import { planView, viewSkipped, saveActiveViews, WorkspaceView } from '../../../host/workspace-view/index.js';
import { saveForwards } from '../../../host/network/index.js';
import { saveAuditSettings } from '../../../host/audit/index.js';
import { humanBytes } from '../../../core/disk.js';
import { syncBeforeLaunch, watcherLog, watcherRunning } from '../../../sync/index.js';
import type { Config, ResolvedRun } from '../../../core/types.js';
import { errMsg, safeText } from '../../../core/util/index.js';
import { c, working } from '../../output/index.js';
import { type Context } from '../context.js';
import { firstStartNotice, pendingDownloads } from './first-start.js';
import { offerVmDumps } from './vm-dump-offer.js';
import {
  LifeRecord,
  readHeartbeat,
  readLastEnd,
  SessionLedger,
  unseenRun,
  UPDATE_RESTART_WARNING,
  updateRestartPending,
} from '../../../host/life/index.js';
import { helperLine } from '../../../host/helpers/index.js';

/** Nothing has been installed into this data set yet: the first start downloads every toolchain once. */
export function firstBoot(dataPath: string): boolean {
  return !fs.existsSync(path.join(hostDataFolder(dataPath, 'tools'), 'resolved-versions.json'));
}
/** The first-start heads-up (also when this project needs tools not downloaded yet), or null. */
export function firstBootNotice(
  dataPath: string,
  generated: { toolchains: Record<string, { on: boolean }>; databases: { database: string }[] },
): string | null {
  const wanted = [
    'node',
    ...Object.entries(generated.toolchains)
      .filter(([, d]) => d.on)
      .map(([name]) => name),
    ...generated.databases.map((d) => d.database),
  ];
  return firstStartNotice(
    firstBoot(dataPath),
    pendingDownloads(wanted, (dir) => fs.existsSync(path.join(hostDataFolder(dataPath, 'tools'), dir))),
  );
}

function syncSummary(config: Config, dataPath: string, workspaceHost: string): string {
  try {
    const s = syncBeforeLaunch(config, dataPath, workspaceHost);
    return s.history + ' file(s) of history in, claude-mem ' + s.claudeMem;
  } catch (e) {
    return 'FAILED: ' + errMsg(e);
  }
}

/**
 * workspaceFilter: brings the project's filtered view in step before the sandbox maps it, and tells the background
 * watcher to keep it in step while the sandbox runs. Returns the line for the launch table.
 */
async function prepareWorkspaceView(ctx: Context, run: ResolvedRun): Promise<string> {
  const plan = planView(run.config, ctx.storageRoot, run.workspaceHost);
  saveActiveViews(ctx.storageRoot, ctx.dataPath, plan ? [plan.options] : []);
  saveForwards(ctx.storageRoot, ctx.dataPath, run.config.sandbox.networking ? run.config.network.forwardPorts : []);
  saveAuditSettings(ctx.storageRoot, ctx.dataPath, { ...run.config.audit, projects: [run.workspaceHost] });
  saveMarkedProjects(ctx.storageRoot, ctx.dataPath, run.config.storage.markSandboxFiles ? [run.workspaceHost] : []);
  const size = readDataSize(ctx.storageRoot, ctx.dataPath);
  const limit = run.config.storage.warnDataGb;
  if (limit > 0 && size && size.bytes > limit * 1024 ** 3)
    console.warn(
      c.yellow(
        'The persisted data takes ' +
          humanBytes(size.bytes) +
          ' (more than storage.warnDataGb, ' +
          limit +
          ' GB). See what: sandbox data; free space: sandbox data clean <what>.',
      ),
    );
  if (!plan)
    return (
      viewSkipped(run.config, run.workspaceHost) ??
      'off (git-ignored files are visible in the sandbox; workspaceFilter.enabled keeps them out)'
    );
  const stats = await working('Preparing the workspace without its git-ignored files', () =>
    new WorkspaceView(plan.options).prepare(),
  );
  return (
    'on: git-ignored files stay on this PC' +
    (stats.toView || stats.toHost
      ? ' (' +
        stats.toView +
        ' copied in, ' +
        stats.toHost +
        ' out' +
        (stats.conflicts ? ', ' + stats.conflicts + ' conflicts kept next to the file' : '') +
        ')'
      : '') +
    '; ' +
    plan.options.view
  );
}

/**
 * Every agent that keeps a login starts the new sandbox on its default (the launched agent on --account when given),
 * so a session of any agent opened later uses the login you chose. Returns the launched agent's login.
 */
async function launchAccounts(ctx: Context, launched: string, wanted: string | null): Promise<string | null> {
  const accounts = new AccountsService(ctx);
  let account: string | null = null;
  for (const agent of accounts.agents().filter((a) => a.kept)) {
    if (agent.name === launched) {
      account = await accounts.ensure(launched, wanted);
      continue;
    }
    try {
      await accounts.ensure(agent.name, null);
    } catch (e) {
      // Another agent's saved login could not be put in place: the launch goes on, and that agent says so.
      console.warn(c.yellow('Could not switch ' + agent.name + ' to its default account: ' + errMsg(e)));
    }
  }
  for (const note of accounts.notes) console.warn(c.yellow(safeText(note)));
  return account;
}

/** What prepare did, for the launch summary. */
export interface Prepared {
  readonly account: string | null;
  readonly terminal: string;
  readonly history: string;
  readonly pruned: string;
  readonly filter: string;
}

/** Everything a real launch does before the sandbox starts (skipped by `generate`, which only writes files). */
export async function prepare(ctx: Context, run: ResolvedRun): Promise<Prepared> {
  const { options, dataPath, storageRoot } = ctx;
  const { config } = run;
  const account = await launchAccounts(ctx, run.harnessName, options.account ?? null);
  const terminal = config.provisioning.terminal.enabled
    ? await ensureTerminal(dataPath, config.provisioning.refresh, { pwsh: config.toolchains.pwsh.enabled !== false })
    : { exe: null, message: 'disabled' };
  const conpty = config.provisioning.conpty.enabled ? await ensureConpty(dataPath, config.provisioning.refresh) : 'off';
  const history = syncSummary(config, dataPath, run.workspaceHost);
  const guard = new RepoGuardStore(dataPath);
  const guarded = guard.check();
  if (guarded.length)
    console.warn(
      c.yellow(
        'SECURITY: neutralised ' +
          guarded.length +
          ' change(s) the last sandbox made that could run code on this PC (see sandbox status).',
      ),
    );
  const life = new LifeRecord(storageRoot, dataPath);
  const lastCause = life.read()?.ended?.cause ?? null;
  const watcherAlive = watcherRunning(dataPath);
  const lastEnd = readLastEnd(() => life.read(), dataPath, watcherAlive);
  if (lastEnd) console.log('Last sandbox: ' + lastEnd.text);
  const stopped = life.lastStopWarning(watcherAlive);
  if (stopped) console.warn(c.yellow(stopped));
  // The sandbox before this one ended with nobody watching: a git that died with it may have left its lock.
  const closedOnPurpose = new SessionLedger(storageRoot, dataPath).read()?.closedOnPurpose === true;
  const unseen = watcherAlive ? null : unseenRun(life.read(), closedOnPurpose, readHeartbeat(dataPath));
  if (unseen) clearStaleLocks(guard.writable(), unseen, (line) => helperLine(watcherLog(dataPath), line));
  await offerVmDumps(ctx, lastCause);
  if (updateRestartPending()) console.warn(c.yellow(UPDATE_RESTART_WARNING));
  new SandboxChannel(dataPath).reset();
  const filter = await prepareWorkspaceView(ctx, run);
  return {
    account,
    terminal: terminal.message + '; pseudo console: ' + conpty,
    history,
    pruned: describePrune(pruneStorage(storageRoot)),
    filter,
  };
}
