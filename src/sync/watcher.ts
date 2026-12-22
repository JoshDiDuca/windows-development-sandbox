// When history and claude-mem move: in before every launch, out every minute while the sandbox runs (history) and
// once more when it closes (history + claude-mem). The watcher runs detached on the host for the sandbox's lifetime.
// Its pid file and log live in host-only storage, never in the data folder the sandbox can write.
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../shared/io/index.js';
import { refuseInSelfTest } from '../host/test-guard.js';
import { captureOutput, errMsg, sleep } from '../core/util/index.js';
import { SYSTEM } from '../shared/system.js';
import { hostToolsExe, nativeScript } from '../host/native.js';
import { RepoGuardStore } from '../host/guard/index.js';
import { realContainedDeps, sandboxStateAsync, spawnDetached } from '../host/sandbox/index.js';
import { readActiveViews, WorkspaceView, type ViewOptions } from '../host/workspace-view/index.js';
import { readForwards, sandboxAddress, startPortForwards } from '../host/network/index.js';
import { AuditCollector, AuditLog, readAuditSettings } from '../host/audit/index.js';
import { readMarkedProjects, saveDataSize, watchAndMark } from '../host/guard/index.js';
import { sizeWithin } from '../core/disk.js';
import {
  autoRestartAllowed,
  explainEnd,
  readHeartbeat,
  readStopEvents,
  vanishedCause,
  appendHostMemory,
  cpuPercentBetween,
  KeepAwake,
  LifeRecord,
  FlightWatch,
  HostLog,
  appendHostLine,
  HostMemoryStream,
  readHostMemoryAsync,
  readLoadSettings,
  REQUEST_SECONDS,
  WATCHDOG_START,
  watchdogStep,
  type WatchdogState,
  saveCrashReportFull,
  SessionLedger,
  type StopCause,
} from '../host/life/index.js';
import { launchMemoryLine, readLaunchMemoryAsync } from '../host/launch/index.js';
import { recordLastVpn } from '../host/vpn/index.js';
import { SandboxChannel } from '../host/channel/index.js';
import { ProjectRegistry } from '../host/projects/registry.js';
import { ContainedStorage, setNameOf, storageOf } from '../host/storage/index.js';
import { clearSecrets } from '../host/secrets/index.js';
import {
  clearClipboardFiles,
  HostClipboardBridge,
  openHostClipboard,
  readClipboardSettings,
} from '../host/clipboard/index.js';
import { clearLiveRecord } from '../host/engines/index.js';
import { endSharing, sharingDeps } from '../host/sharing/index.js';
import { PACKAGE_ROOT } from '../core/package-info.js';
import { HistoryOut } from './history.js';
import { syncBackAsync } from './sync-cycle.js';
import os from 'node:os';

const WATCH_INTERVAL_MS = 60 * 1000;
/** The first sync waits this long: the sandbox is still booting. */
const FIRST_SYNC_MS = 30000;
const AUDIT_FLUSH_MS = 10000;
/** How often this PC's memory and CPU are sampled (the sample runs asynchronously: it never holds anything up). */
const WATCHDOG_MS = 10000;
/** The host memory log gets a line this often, and at every sample while the PC is low. */
const HOST_LOG_EVERY_MS = 60000;
/** After the sandbox closed: a moment for its last writes to land before the final sync. */
const SETTLE_MS = 3000;
/** The longest the watcher may take after the sandbox closed (final syncs) before it stops anyway. */
const END_DEADLINE_MS = 3 * 60 * 1000;
/** Measuring the data folder for storage.warnDataGb may take this long at most. */
const SIZE_BUDGET_MS = 20000;

function hostRunDir(dataPath: string): string {
  return path.join(storageOf(dataPath), 'run');
}

function watcherPidFile(dataPath: string): string {
  return path.join(hostRunDir(dataPath), 'watcher-' + path.basename(dataPath) + '.pid');
}

function watcherLog(dataPath: string): string {
  return path.join(storageOf(dataPath), 'logs', 'host-sync-' + path.basename(dataPath) + '.log');
}

/** Signal 0 only asks whether the process exists. pid 0 would mean "my own process group", so it never counts. */
function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The start time from HostTools (a few ms) when it is built; '' when it is not, cannot be built or answers badly. */
function startTicksFromHostTools(pid: number, storageRoot: string): string {
  try {
    const exe = hostToolsExe(storageRoot);
    if (!exe) return '';
    const out = captureOutput(exe, ['process-start', '--pid', String(pid)], { timeout: 5000 }).trim();
    return /^\d{1,20}$/.test(out) ? out : '';
  } catch {
    // hostToolsExe refuses in the self-test and may fail to build: the PowerShell script answers instead.
    return '';
  }
}

/** When a process started, as UTC ticks (a string, too big for a JSON number), or '' when it is gone or unreadable. */
export function processStartTicks(pid: number, storageRoot?: string): string {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  const fast = storageRoot ? startTicksFromHostTools(pid, storageRoot) : '';
  if (fast !== '') return fast;
  const out = captureOutput(
    SYSTEM.powershell(),
    nativeScript('scripts/get-process-start.ps1', ['-ProcessId', String(pid)]),
    {
      timeout: 20000,
    },
  ).trim();
  return /^\d{1,20}$/.test(out) ? out : '';
}

/** What the pid file holds: the pid and when that process started. A bare number (an older file) has no start. */
export function parseWatcherPid(text: string): { readonly pid: number; readonly start: string } | null {
  const trimmed = text.trim();
  if (/^\d{1,10}$/.test(trimmed)) return { pid: Number(trimmed), start: '' };
  try {
    const value: unknown = JSON.parse(trimmed);
    if (typeof value !== 'object' || value === null) return null;
    const { pid, start } = value as { pid?: unknown; start?: unknown };
    if (typeof pid !== 'number' || !Number.isInteger(pid) || typeof start !== 'string') return null;
    return { pid, start };
  } catch {
    return null;
  }
}

/** Whether a pid file's process is the watcher that wrote it: alive, and (when recorded) started at the same moment. */
export function pidFileIsLive(text: string, startOf: (pid: number) => string = processStartTicks): boolean {
  const record = parseWatcherPid(text);
  if (!record || !alive(record.pid)) return false;
  // No recorded start (an older file): the pid is all there is to go on.
  if (record.start === '') return true;
  const now = startOf(record.pid);
  // A process whose start cannot be read is not taken for the watcher; its file is stale.
  return now === record.start;
}

export function watcherRunning(dataPath: string): boolean {
  try {
    const storageRoot = storageOf(dataPath);
    return pidFileIsLive(fs.readFileSync(watcherPidFile(dataPath), 'utf8'), (pid) =>
      processStartTicks(pid, storageRoot),
    );
  } catch {
    return false;
  }
}

/** What the watcher may do about a crash: start the sandbox again (resume.restartAfterCrash), with this CLI. */
export interface WatcherResume {
  readonly restartAfterCrash: boolean;
  readonly entry?: string;
  readonly config?: string;
}

/** The ways the sandbox itself ends badly (the PC going down takes the watcher with it, so it never gets here). */
/**
 * Ends that start the sandbox again: only those Windows logged. A "vanished" end (busy, no word of leaving, nothing
 * in the log) is also what closing the Windows Sandbox window looks like, so it gets a report but no restart.
 */
const RESTARTABLE: readonly StopCause['kind'][] = ['sandboxCrash', 'memory', 'gpu', 'hyperv'];

/**
 * The background watcher of one data folder: while the sandbox runs it syncs history back every minute, guards the
 * projects' git folders, keeps filtered workspaces in step, forwards ports, marks downloaded files, records the audit
 * and keeps this PC awake; when the sandbox closes it records how it ended and syncs once more.
 */
export class Watcher {
  private readonly storageRoot: string;
  private readonly life: LifeRecord;
  private readonly ledger: SessionLedger;
  private cause: StopCause | null = null;
  private audit: AuditCollector | null = null;
  private auditTimer: NodeJS.Timeout | null = null;
  private awake: KeepAwake | null = null;
  private views: ViewOptions[] = [];
  private stops: (() => void)[] = [];
  private watchdogTimer: NodeJS.Timeout | null = null;
  /** This PC's memory, read by one long-running HostTools instead of a program per sample. */
  private memoryStream: HostMemoryStream | null = null;
  private clipboard: HostClipboardBridge | null = null;
  private watchdog: WatchdogState = WATCHDOG_START;
  private watchdogBusy = false;
  private lastCpu: os.CpuInfo[] = os.cpus();
  private lastHostLog = 0;
  /** Cursors of the incremental history sync (in memory: a new watcher starts with full copies). */
  private readonly history = new HistoryOut();
  private readonly hostLog: HostLog;
  /** The sandbox's flight recorder as seen from here, and this helper's slow rounds (host/life/flight-watch.ts). */
  private readonly flight: FlightWatch;

  constructor(
    private readonly dataPath: string,
    private readonly resume: WatcherResume = { restartAfterCrash: false },
  ) {
    this.storageRoot = storageOf(dataPath);
    this.life = new LifeRecord(this.storageRoot, dataPath);
    this.ledger = new SessionLedger(this.storageRoot, dataPath);
    this.hostLog = new HostLog(watcherLog(dataPath));
    this.flight = new FlightWatch({
      dataPath,
      storageRoot: this.storageRoot,
      vm: () => this.memoryStream?.latest()?.vm,
    });
  }

  /** Runs until the sandbox has closed and the final sync is done (or the end deadline passed). */
  async run(): Promise<void> {
    refuseInSelfTest('start the background sync');
    if (watcherRunning(this.dataPath)) return;
    fs.mkdirSync(hostRunDir(this.dataPath), { recursive: true });
    fs.mkdirSync(path.dirname(watcherLog(this.dataPath)), { recursive: true });
    writeFileAtomic(
      watcherPidFile(this.dataPath),
      JSON.stringify({ pid: process.pid, start: processStartTicks(process.pid, this.storageRoot) }),
    );
    this.start();
    this.holdContained();
    try {
      await sleep(FIRST_SYNC_MS);
      // Unknown (tasklist failed) is not "closed": keep going until Windows says it is gone.
      while ((await sandboxStateAsync()) !== 'stopped') {
        this.life.beat();
        this.noteSessions();
        await this.syncAsync(false);
        await sleep(WATCH_INTERVAL_MS);
      }
      this.recordEnd();
      await sleep(SETTLE_MS);
      // The sandbox is gone: this process ends within minutes whatever happens below (it must never outlive the
      // sandbox).
      setTimeout(() => {
        this.note('final work took too long; stopped.');
        fs.rmSync(watcherPidFile(this.dataPath), { force: true });
        process.exit(0);
      }, END_DEADLINE_MS).unref();
      await this.syncAsync(true);
    } finally {
      await this.stop();
      await this.releaseContained();
    }
    // After stop(): its pid file is gone, so the sandbox started again gets a watcher of its own.
    this.restartAfterCrash();
  }

  /** Contained storage of this data set (only when a mounted image is on record), else null. */
  private contained(): ContainedStorage | null {
    try {
      const storage = new ContainedStorage(
        realContainedDeps(this.storageRoot, 64, Boolean(this.resume.config)),
        setNameOf(this.dataPath),
      );
      return storage.isRecorded() ? storage : null;
    } catch {
      // Not a name contained storage can use: there is none.
      return null;
    }
  }

  /** The mounted image stays mounted until the sandbox is gone: this watcher holds it. */
  private holdContained(): void {
    try {
      this.contained()?.hold({ id: 'watcher', pid: process.pid });
    } catch (e) {
      this.note('contained storage: could not record the watcher: ' + errMsg(e));
    }
  }

  /** The sandbox is gone and the last sync done: let go of the image, which dismounts it when nothing else holds it. */
  private async releaseContained(): Promise<void> {
    try {
      const result = await this.contained()?.release('watcher');
      if (result)
        this.note(
          result.dismounted
            ? 'contained storage dismounted'
            : 'contained storage stays mounted: ' + (result.note ?? ''),
        );
    } catch (e) {
      this.note('contained storage: ' + errMsg(e));
    }
  }

  private note(message: string): void {
    this.hostLog.line(message);
  }

  /** Everything that runs alongside the sandbox, in this order. */
  private start(): void {
    const { dataPath, storageRoot } = this;
    // audit.enabled: programs, files, sessions and guard findings into the host-only audit log.
    const auditSettings = readAuditSettings(storageRoot, dataPath);
    const audit = auditSettings?.enabled ? new AuditCollector(dataPath, storageRoot, auditSettings) : null;
    this.audit = audit;
    audit?.start();
    this.flight.start();
    // Off now, but kept before: its old days still go.
    if (auditSettings && !audit)
      try {
        new AuditLog(AuditLog.dirFor(storageRoot, dataPath), auditSettings).maintain();
      } catch (e) {
        this.note('audit: ' + errMsg(e));
      }
    this.auditTimer = audit
      ? setInterval(() => {
          try {
            void this.flight.round('audit', () => audit.flush()).catch((e) => this.note('audit: ' + errMsg(e)));
          } catch (e) {
            this.note('audit: ' + errMsg(e));
          }
        }, AUDIT_FLUSH_MS)
      : null;
    // storage.markSandboxFiles: programs and scripts that appear in the projects get the "from the internet" mark.
    const stopMarking = watchAndMark(
      readMarkedProjects(storageRoot, dataPath),
      (m) => this.note(m),
      (work) => void this.flight.round('marking files', work),
    );
    // network.forwardPorts: localhost on this PC reaches servers in the sandbox while it runs.
    const stopForwards = startPortForwards(
      readForwards(storageRoot, dataPath),
      () => sandboxAddress(dataPath),
      (m) => this.note('port forward: ' + m),
    );
    // workspaceFilter: each filtered project is kept in step with its view from now until the sandbox closes.
    this.views = readActiveViews(storageRoot, dataPath);
    const viewStops = this.views.flatMap((v) => {
      try {
        return [new WorkspaceView({ ...v, note: (m) => this.note('workspace ' + v.host + ': ' + m) }).watch()];
      } catch (e) {
        this.note('workspace ' + v.host + ': could not watch: ' + errMsg(e));
        return [];
      }
    });
    this.stops = [...viewStops, stopForwards, stopMarking];
    // sandbox.clipboard "text": copies between this PC and the sandbox, only while its window is in front
    // (host/clipboard).
    const clip = readClipboardSettings(storageRoot, dataPath);
    this.clipboard = clip?.bridge
      ? new HostClipboardBridge({
          dataPath,
          settings: clip,
          open: () => openHostClipboard(storageRoot),
          note: (m) => this.note('clipboard: ' + m),
        })
      : null;
    this.clipboard?.start();
    // Memory and CPU of this PC: when low, the sandbox is asked to slow its builds down (host/life/watchdog.ts).
    this.memoryStream = new HostMemoryStream(storageRoot, WATCHDOG_MS / 1000);
    this.memoryStream.start();
    this.watchdogTimer = setInterval(() => void this.watchHost(), WATCHDOG_MS);
    this.watchdogTimer.unref();
    // sandbox.keepAwake, and the life record that tells the next launch how this run ended (host/life).
    this.awake = this.life.read()?.keepAwake ? KeepAwake.start(process.pid, storageRoot) : null;
  }

  /** One watchdog sample: this PC's memory and CPU; asks the sandbox to slow down while the PC is low. Never throws. */
  private async watchHost(): Promise<void> {
    if (this.watchdogBusy) return;
    this.watchdogBusy = true;
    try {
      const settings = readLoadSettings(this.storageRoot, this.dataPath);
      const memory = this.memoryStream?.latest() ?? (await readHostMemoryAsync(this.storageRoot));
      const cpus = os.cpus();
      const cpuPercent = cpuPercentBetween(this.lastCpu, cpus);
      this.lastCpu = cpus;
      const nowMs = Date.now();
      const step = watchdogStep(this.watchdog, {
        memory,
        cpuPercent,
        intervalSeconds: WATCHDOG_MS / 1000,
        nowMs,
        reserveHostMb: settings.reserveHostMb,
      });
      this.watchdog = step.state;
      if (memory && (step.state.low || nowMs - this.lastHostLog >= HOST_LOG_EVERY_MS)) {
        this.lastHostLog = nowMs;
        appendHostMemory(
          path.join(this.storageRoot, 'logs', 'host-memory-' + path.basename(this.dataPath) + '.log'),
          memory,
          cpuPercent,
        );
      }
      // The moment this PC gets low: which programs hold the memory (one line, once per low period).
      if (memory && step.changed && step.state.low) {
        const logFile = path.join(this.storageRoot, 'logs', 'host-memory-' + path.basename(this.dataPath) + '.log');
        void readLaunchMemoryAsync({ top: 5, noCim: true }).then((reading) =>
          appendHostLine(logFile, launchMemoryLine('this PC is low', null, reading, memory.availableMb)),
        );
      }
      if (step.changed)
        this.note(
          !settings.pressureResponse
            ? step.state.low
              ? 'this PC is low (' + step.reason + '): sandbox pressure response is off'
              : 'this PC has recovered; sandbox pressure response is off'
            : step.state.low
              ? 'this PC is low (' + step.reason + '): asking the sandbox to slow its builds down'
              : 'this PC has recovered: no longer asking the sandbox to slow down',
        );
      if (step.send && settings.pressureResponse)
        new SandboxChannel(this.dataPath).pressure(
          step.reason,
          REQUEST_SECONDS,
          step.severe ? 'severe' : 'slow',
          memory?.diskQueue,
        );
    } catch (e) {
      this.note('host watchdog: ' + errMsg(e));
    } finally {
      this.watchdogBusy = false;
    }
  }

  /** The repo guard, then history and (at the end) claude-mem back to this PC. */
  private async syncAsync(final: boolean): Promise<void> {
    try {
      const findings = await this.flight.round('repo guard', () => new RepoGuardStore(this.dataPath).check());
      for (const finding of findings) {
        this.note('SECURITY: neutralised a git ' + finding.kind + ' added inside the sandbox: ' + finding.detail);
        this.audit?.guard(finding.kind + ': ' + finding.detail);
      }
    } catch (e) {
      this.note('repo guard failed: ' + errMsg(e));
    }
    recordLastVpn(this.storageRoot, this.dataPath);
    try {
      const s = await this.flight.round('history copy', () => syncBackAsync(this.dataPath, final, this.history));
      if (s.history || final)
        this.note(
          (final ? 'sandbox closed; final sync: ' : '') + 'history ' + s.history + ', claude-mem ' + s.claudeMem,
        );
    } catch (e) {
      this.note('sync failed: ' + errMsg(e));
    }
  }

  /** The running sessions and their conversations, for the next launch (resume.sessions). */
  private noteSessions(): void {
    try {
      this.ledger.recordSessions(
        new SandboxChannel(this.dataPath).currentSessions(),
        new ProjectRegistry(this.storageRoot).read(),
      );
    } catch (e) {
      this.note('could not note the running sessions: ' + errMsg(e));
    }
  }

  /** resume.restartAfterCrash: it crashed or ran out of memory: start it again (3 times in 6 hours at most). */
  private restartAfterCrash(): void {
    try {
      const { entry, config, restartAfterCrash } = this.resume;
      if (!restartAfterCrash || !entry || !this.cause || !RESTARTABLE.includes(this.cause.kind)) return;
      const now = new Date();
      if (!autoRestartAllowed(this.ledger.read()?.autoRestarts ?? [], now)) {
        this.ledger.giveUp(now);
        this.note('not starting the sandbox again: it ended unexpectedly 3 times in 6 hours.');
        return;
      }
      this.ledger.recordAutoRestart(now);
      this.note('starting the sandbox again (resume.restartAfterCrash).');
      spawnDetached(entry, ['resume', '--auto', ...(config ? ['--config', path.resolve(config)] : [])]);
    } catch (e) {
      this.note('could not start the sandbox again: ' + errMsg(e));
    }
  }

  /** How the sandbox ended (and a crash report when it crashed), for the next launch. */
  private recordEnd(): void {
    try {
      const last = this.life.read();
      const endedAt = new Date();
      const heartbeat = readHeartbeat(this.dataPath);
      // Only a heartbeat written during this run says anything about how it ended.
      const mine = last && heartbeat && Date.parse(heartbeat.at) >= Date.parse(last.started) - 60000 ? heartbeat : null;
      const heartbeatAgeS = mine ? Math.max(0, Math.round((endedAt.getTime() - Date.parse(mine.at)) / 1000)) : null;
      const orderly = this.ledger.read()?.closedOnPurpose === true || mine?.phase === 'ending';
      // Windows' own log first, then how long ago the sandbox last answered; a sandbox that was busy and left no word
      // of leaving (a heartbeat 30-60 s old) "vanished".
      const explained = last
        ? explainEnd({
            events: readStopEvents(new Date(Date.parse(last.lastSeen) - 2 * 60 * 1000), this.storageRoot),
            heartbeatAgeS,
            pcBootAt: null, // this watcher kept running: this PC did not restart
            lastBeatAt: last.lastSeen,
            endAt: endedAt.toISOString(),
            orderly,
          })
        : null;
      const cause =
        explained && explained.kind !== 'closed'
          ? explained
          : explained
            ? null
            : last
              ? vanishedCause(mine, last.started, orderly, endedAt.getTime())
              : null;
      const saved =
        last && cause
          ? saveCrashReportFull(this.storageRoot, this.dataPath, last.lastSeen, cause, last.launchId)
          : null;
      const closed =
        explained?.kind === 'closed'
          ? orderly
            ? 'stopped in order (not a crash)'
            : 'closed on this PC (not a crash)'
          : null;
      this.life.end(cause, endedAt, saved?.file ?? null, {
        ...(heartbeatAgeS !== null ? { heartbeatAgeS } : {}),
        ...(closed ? { closed } : {}),
        ...(saved?.dump ? { dump: saved.dump } : {}),
      });
      this.cause = cause;
      // Ended with nothing wrong (its window closed, or it shut itself down idle): on purpose.
      if (!cause) this.ledger.markClosedOnPurpose();
      if (cause) this.note('sandbox ended: ' + cause.text + (saved ? '; crash report: ' + saved.file : ''));
      else if (closed) this.note('sandbox ended: ' + closed);
    } catch (e) {
      this.note('could not record how the sandbox ended: ' + errMsg(e));
    }
  }

  /** Stops what start() started, syncs the filtered workspaces a last time and records the data folder's size. */
  private async stop(): Promise<void> {
    this.clipboard?.stop();
    this.awake?.stop();
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.memoryStream?.stop();
    this.flight.stop();
    this.hostLog.flush();
    this.stops.forEach((stop) => stop());
    if (this.auditTimer) clearInterval(this.auditTimer);
    try {
      this.audit?.stop();
    } catch (e) {
      this.note('audit: ' + errMsg(e));
    }
    for (const v of this.views) {
      try {
        const s = new WorkspaceView(v).syncAll();
        this.note('workspace ' + v.host + ': final sync ' + s.toHost + ' out, ' + s.toView + ' in');
      } catch (e) {
        this.note('workspace ' + v.host + ': final sync failed: ' + errMsg(e));
      }
    }
    // For the next launch's storage.warnDataGb, only when it can be measured quickly (a big data folder takes minutes).
    try {
      const bytes = sizeWithin(this.dataPath, SIZE_BUDGET_MS);
      if (bytes !== null) saveDataSize(this.storageRoot, this.dataPath, bytes);
    } catch {
      /* best effort */
    }
    // Asked once for both checks below: a new sandbox that already started has files of its own there.
    const state = await sandboxStateAsync();
    // One-shot secrets the sandbox never read (it stopped early) and any login copy left in a launch folder.
    try {
      if (state === 'stopped') {
        clearSecrets(this.storageRoot, this.dataPath);
        clearClipboardFiles(this.dataPath);
      }
    } catch (e) {
      this.note('could not remove the one-shot secrets: ' + errMsg(e));
    }
    // Live folders (HCS): their shares ended with the sandbox, so their record and key go too.
    try {
      if (state === 'stopped' && clearLiveRecord(this.storageRoot, this.dataPath))
        this.note('live folders: record cleared');
    } catch (e) {
      this.note('could not clear the live-folder record: ' + errMsg(e));
    }
    // An all-users install: the record of whose sandbox this was goes, and the group loses access to the folders.
    const sharing = sharingDeps(PACKAGE_ROOT);
    if (sharing) endSharing(sharing, this.dataPath);
    fs.rmSync(watcherPidFile(this.dataPath), { force: true });
  }
}

/** Body of the detached watcher process (`agent-sandbox _watch`). */
export function watch(dataPath: string, resume?: WatcherResume): Promise<void> {
  return new Watcher(dataPath, resume).run();
}
