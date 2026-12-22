// The running sandbox as a whole: what it is doing, its window, and stopping it. Returns data, never prints.
import type { SandboxStatus, SessionStatus } from '../../core/types.js';
import { fail, safeText } from '../../core/util/index.js';
import { SandboxChannel } from '../../host/channel/index.js';
import { RepoGuardStore } from '../../host/guard/index.js';
import { BEAT_STALE_MS, lastBeatAge, SessionLedger } from '../../host/life/index.js';
import type { Registry, RegistryEntry } from '../../host/projects/index.js';
import { hideSandboxWindow, isSandboxRunning, showSandboxWindow } from '../../host/sandbox/index.js';
import { RunDir, type ProjectStatus } from '../../shared/channel/index.js';
import { memoryProtectionWarning } from '../../shared/memory/index.js';
import { isWithin, projectForGuestDir } from '../../shared/paths/index.js';
import { readSync, watcherRunning, type SyncHealth } from '../../sync/index.js';
import type { Context } from '../commands/context.js';
import { hereDir, locateHere, registryOf } from '../commands/projects/here.js';
import { AccountsService } from './accounts-service.js';
import { DatabasesService } from './databases-service.js';
import { SessionsService, viewerText, type ListedSession } from './sessions-service.js';
/** The tidy request: its budget, how long its reply is awaited, and when the hint appears. */
const TIDY_BUDGET_MS = 30000;
const TIDY_WAIT_MS = 40000;
const TIDY_SLOW_MS = 1500;

type Finding = ReturnType<RepoGuardStore['findings']>[number];

/** What is known about one project of the running sandbox. */
export interface ProjectInfo {
  readonly name: string;
  readonly host: string;
  readonly guest: string;
  readonly mechanism: RegistryEntry['mechanism'];
  readonly here: boolean;
  readonly setup: { readonly phase: string; readonly message: string };
  readonly databases: { readonly database: string; readonly port: number; readonly state: string }[];
  readonly sessions: {
    readonly id: string;
    readonly harness: string;
    readonly viewers: string;
    readonly started: string;
  }[];
  readonly repoGuard: string[];
}

export interface SandboxState {
  readonly running: boolean;
  readonly phase: string;
  readonly message: string | undefined;
  readonly headless: boolean | undefined;
  /** When the sandbox started (ms), if known. */
  readonly startedAt: number | null;
  readonly daemon: string;
  readonly account: string | null;
  readonly syncWatcher: boolean;
  /** `off` or `silent`: this sandbox runs without a working background sync. */
  readonly sync: SyncHealth;
}

export interface OtherSession {
  readonly id: string;
  readonly harness: string;
  readonly cwd: string;
}

export interface SandboxReport {
  readonly sandbox: SandboxState;
  readonly here: { readonly folder: string; readonly project: string | null; readonly guest: string | null };
  readonly roots: Registry['roots'];
  readonly projects: ProjectInfo[];
  readonly otherSessions: OtherSession[];
  readonly repoGuard: { readonly guarded: number; readonly findings: string[] };
  /** Set when sandbox.pressureResponse is off: the governor and the memory gate do not run. */
  readonly memoryProtection?: { readonly text: string };
}

/** What stopping would end: every project's sessions, and the ones outside this folder's project. */
export interface StopPlan {
  readonly sandbox: SandboxStatus;
  readonly running: SessionStatus[];
  readonly others: SessionStatus[];
}

export class SandboxService {
  constructor(private readonly ctx: Context) {}

  isRunning(): boolean {
    return isSandboxRunning();
  }

  /** Everything `status` shows. Text that comes from the sandbox goes through safeText. */
  async status(): Promise<SandboxReport> {
    const { ctx } = this;
    const running = isSandboxRunning();
    const run = new RunDir(ctx.dataPath);
    // The owner's repo guard, logins and watcher are their host state, outside the folders shared with this user.
    const guard = ctx.borrowed ? null : new RepoGuardStore(ctx.dataPath);
    const sandbox = run.readSandboxStatus();
    const registry = running ? registryOf(ctx).read() : null;
    const ready = running && sandbox?.phase === 'ready';
    const here = running ? locateHere(ctx, sandbox) : { project: null, guestDir: null };
    const sessionList = running ? await new SessionsService(ctx).list() : [];
    const provisioning = running ? run.listProjectStatus() : [];
    const ports = ready && sandbox ? await new DatabasesService(ctx).runningPorts(sandbox.guestWorkspace) : null;
    const findings = guard?.findings() ?? [];
    const startedAt = Number(/^(\d+)-/.exec(registry?.launchId ?? sandbox?.launchId ?? '')?.[1]) || null;
    // From its heartbeat, not a ping: open pages ask every few seconds, and a ping makes both sides write and delete
    // files the other one has just used.
    const daemon = ready
      ? helperAnswer(lastBeatAge(ctx.dataPath, startedAt), sessionList.filter((s) => s.phase === 'running').length)
      : '-';
    const protection = memoryProtectionWarning(ctx.loaded.config.sandbox.pressureResponse);
    const all = registry?.projects ?? [];
    const facts = { here: here.project?.name ?? null, provisioning, sessions: sessionList, ports, findings };
    const projects = all.map((p) => projectInfo(p, all, facts));
    return {
      sandbox: {
        running,
        phase: running ? (sandbox?.phase ?? 'unknown') : 'stopped',
        message: sandbox?.message,
        headless: sandbox?.headless,
        startedAt: running ? startedAt : null,
        daemon,
        account: ctx.borrowed ? null : new AccountsService(ctx).activeName(),
        syncWatcher: ctx.borrowed ? false : watcherRunning(ctx.dataPath),
        sync: running && !ctx.borrowed ? readSync(ctx.dataPath).state : 'unknown',
      },
      here: { folder: hereDir(ctx), project: here.project?.name ?? null, guest: here.guestDir },
      roots: registry?.roots ?? [],
      projects,
      otherSessions: sessionList
        .filter((s) => s.phase === 'running' && !projects.some((p) => p.sessions.some((x) => x.id === s.id)))
        .map((s) => ({ id: s.id, harness: safeText(s.harness), cwd: safeText(s.cwd) })),
      repoGuard: {
        guarded: guard?.guarded().length ?? 0,
        findings: findings.map((f) => f.kind + ': ' + f.detail),
      },
      ...(protection ? { memoryProtection: { text: protection } } : {}),
    };
  }

  /** Brings the sandbox window to the front. */
  showWindow(): void {
    if (!showSandboxWindow(this.ctx.storageRoot))
      fail('Could not find the Windows Sandbox window.', 'It may still be starting; try again in a few seconds.');
  }

  async hideWindow(): Promise<void> {
    if (!(await hideSandboxWindow(this.ctx.storageRoot, 5)))
      fail(
        'Could not find a visible Windows Sandbox window.',
        'It may already be hidden (sandbox show brings it back).',
      );
  }

  /** What stopping ends. Fails when this sandbox was not started by this tool. */
  stopPlan(): StopPlan {
    const sandbox =
      new RunDir(this.ctx.dataPath).readSandboxStatus() ??
      fail('This sandbox was not started by this tool.', 'Close its window instead.');
    // Stopping ends every project's sessions, not just this folder's.
    const here = locateHere(this.ctx, sandbox);
    const running = new SandboxChannel(this.ctx.dataPath).currentSessions();
    const others = running.filter((s) => !(here.guestDir && isWithin(here.project?.guest ?? here.guestDir, s.cwd)));
    return { sandbox, running, others };
  }

  /**
   * Before the shutdown: the sandbox tidies the projects' repos (git gc, up to 30 s). `onSlow` is called when the
   * answer takes over 1.5 s. A missing answer (an older sandbox, a stopped daemon) is not an error.
   */
  async tidyRepos(onSlow: () => void): Promise<void> {
    if (!this.ctx.loaded.config.sandbox.gitGcWhenQuiet) return;
    const slow = setTimeout(onSlow, TIDY_SLOW_MS);
    try {
      await new SandboxChannel(this.ctx.dataPath).tidy(TIDY_BUDGET_MS, TIDY_WAIT_MS);
    } catch {
      /* no answer in time: the repos are tidied at the next quiet moment instead */
    } finally {
      clearTimeout(slow);
    }
  }

  /** Asks the sandbox to shut down (history and claude-mem sync back when it closes). */
  async shutdown(sandbox: SandboxStatus): Promise<void> {
    // On purpose, not a crash: its sessions are kept for the next start, and the watcher does not restart it. (Another
    // user's sandbox: that record is theirs; its watcher sees a shutdown with nothing wrong.)
    if (!this.ctx.borrowed) new SessionLedger(this.ctx.storageRoot, this.ctx.dataPath).markClosedOnPurpose();
    await new SandboxChannel(this.ctx.dataPath).exec(
      ['C:\\Windows\\System32\\shutdown.exe', '/s', '/t', '2'],
      sandbox.guestWorkspace,
      30,
    );
  }
}

/** The helper's state in words, from the age of its last heartbeat (ms, null: none in this sandbox). */
export function helperAnswer(beatAge: number | null, sessions: number): string {
  if (beatAge === null) return 'no answer (no heartbeat yet)';
  if (beatAge < BEAT_STALE_MS) return 'pong (' + sessions + ' session(s) running)';
  const seconds = Math.round(beatAge / 1000);
  return 'no answer (last heartbeat ' + (seconds < 120 ? seconds + ' s' : Math.floor(seconds / 60) + ' min') + ' ago)';
}

/** One project: its setup, databases, running sessions and repo guard findings (sandbox text through safeText). */
function projectInfo(
  p: RegistryEntry,
  all: Registry['projects'],
  facts: {
    readonly here: string | null;
    readonly provisioning: ProjectStatus[];
    readonly sessions: ListedSession[];
    readonly ports: Set<number> | null;
    readonly findings: Finding[];
  },
): ProjectInfo {
  const prov = facts.provisioning.find((s) => s.name.toLowerCase() === p.name.toLowerCase());
  const own = facts.sessions.filter((s) => s.phase === 'running' && projectForGuestDir(all, s.cwd)?.name === p.name);
  const { ports } = facts;
  return {
    name: p.name,
    host: p.host,
    guest: p.guest,
    mechanism: p.mechanism,
    here: facts.here === p.name,
    setup: prov
      ? { phase: prov.phase, message: safeText(prov.message) }
      : { phase: 'not set up yet', message: 'set up when you first start a session or command there' },
    databases: (prov?.databases ?? []).map((d) => ({
      database: safeText(d.database),
      port: d.port,
      state: ports ? (ports.has(d.port) ? 'running' : 'stopped') : 'unknown',
    })),
    sessions: own.map((s) => ({
      id: s.id,
      harness: safeText(s.harness),
      viewers: viewerText(s.viewers),
      started: s.startedAt,
    })),
    // With several guarded folders each finding starts with its folder.
    repoGuard: facts.findings
      .filter((f) => f.detail.toLowerCase().startsWith(p.host.toLowerCase() + ':'))
      .map((f) => f.kind + ': ' + safeText(f.detail)),
  };
}
