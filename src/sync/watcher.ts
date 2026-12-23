// When history and claude-mem move: in before every launch, out every minute while the sandbox runs (history) and
// once more when it closes (history + claude-mem). The watcher runs detached on the host for the sandbox's lifetime;
// which one serves which launch, and when it ends, is ownership.ts. Its record and log live in host-only storage, never
// in the data folder the sandbox can write.
import path from 'node:path';
import { refuseInSelfTest } from '../host/test-guard.js';
import { cpuPercentBetween } from '../shared/cpu.js';
import { errMsg, sleep } from '../core/util/index.js';
import { clearStaleLocks, RepoGuardStore } from '../host/guard/index.js';
import { realContainedDeps, spawnDetached } from '../host/sandbox/index.js';
import { readActiveViews, WorkspaceView, type ViewOptions } from '../host/workspace-view/index.js';
import { readForwards, sandboxAddress, startPortForwards } from '../host/network/index.js';
import { AuditCollector, AuditLog, readAuditSettings } from '../host/audit/index.js';
import { readMarkedProjects, saveDataSize, watchAndMark, type Marking } from '../host/guard/index.js';
import { sizeWithin } from '../core/disk.js';
import {
  autoRestartAllowed,
  explainEnd,
  readHeartbeat,
  readStopEvents,
  vanishedCause,
  appendHostMemory,
  KeepAwake,
  LifeRecord,
  FlightWatch,
  GuestDumpWatch,
  HostLog,
  appendHostLine,
  HostMemoryStream,
  readHostMemoryAsync,
  readLoadSettings,
  REQUEST_SECONDS,
  WATCHDOG_START,
  watchdogStep,
  type WatchdogState,
  readGuestDrivers,
  saveCrashReportFull,
  LastStartRecord,
  type Life,
  type SavedReport,
  SessionLedger,
  type SeenVm,
  type StopCause,
} from '../host/life/index.js';
import { launchMemoryLine, readLaunchMemoryAsync } from '../host/launch/index.js';
import { recordLastVpn } from '../host/vpn/index.js';
import { SandboxChannel } from '../host/channel/index.js';
import { ProjectRegistry } from '../host/projects/registry.js';
import { ContainedStorage, setNameOf, storageOf } from '../host/storage/index.js';
import { clearSecrets } from '../host/secrets/index.js';
import { HostClipboardBridge, openHostClipboard, readClipboardSettings } from '../host/clipboard/index.js';
import { clearLiveRecord } from '../host/engines/index.js';
import { endSharing, sharingDeps } from '../host/sharing/index.js';
import { PACKAGE_ROOT } from '../core/package-info.js';
import { HistoryOut } from './history.js';
import { realTenureWorld, Tenure, watcherLog, type Gone } from './ownership.js';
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
/** Measuring the data folder for storage.warnDataGb may take this long at most. */
const SIZE_BUDGET_MS = 20000;

/** What the watcher may do about a crash: start the sandbox again (resume.restartAfterCrash), with this CLI. */
export interface WatcherResume {
  readonly restartAfterCrash: boolean;
  readonly entry?: string;
  readonly config?: string;
  /** The launch to serve; none (started by hand): the one on record. */
  readonly launchId?: string;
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
  private stops: ((abandon?: boolean) => void)[] = [];
  private marking: Marking | null = null;
  /** The last search for programs to mark, once stop() began it. */
  private marked: Promise<void> = Promise.resolve();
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
  /** Reads the dump of a blue screen in the sandbox before Windows deletes it. */
  private readonly guestDumps: GuestDumpWatch;
  /** This launch's record as last read: a newer launch writes its own over it. */
  private lastLife: Life | null = null;
  private report: SavedReport | null = null;
  /** The findings of the dump on their way into the report. */
  private dumpAdded: Promise<void> = Promise.resolve();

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
    this.guestDumps = new GuestDumpWatch({
      launch: () => {
        const life = this.lastLife ?? this.life.read();
        const asked = new LastStartRecord(this.storageRoot).read();
        return life?.launchId && asked?.launchId === life.launchId && this.serves(life)
          ? { beganMs: Date.parse(life.started), askedMs: asked.at }
          : null;
      },
      processes: () => this.memoryStream?.latest(),
      proven: (vmId) => this.life.vm(vmId, this.lastLife?.launchId ?? this.life.read()?.launchId),
      drivers: () =>
        readGuestDrivers(this.storageRoot, dataPath, this.lastLife?.launchId ?? this.life.read()?.launchId),
      note: (m) => this.note(m),
    });
  }

  /**
   * Runs until its sandbox is gone and the final sync is done (or the end deadline passed). Does nothing when another
   * watcher serves this launch.
   */
  async run(): Promise<void> {
    refuseInSelfTest('start the background sync');
    const tenure = await Tenure.take(realTenureWorld(this.dataPath, this.resume.launchId));
    if (!tenure) return;
    try {
      this.start();
    } catch (e) {
      // What did start keeps running: history and the guards are worth more than none of it.
      this.note('could not start everything: ' + errMsg(e));
    }
    this.keepLife();
    this.holdContained();
    await tenure.pause(FIRST_SYNC_MS);
    while (!(await tenure.look())) {
      if (tenure.running) this.flight.running();
      await this.round(tenure);
      await tenure.pause(WATCH_INTERVAL_MS);
    }
    await this.finish(tenure, tenure.gone);
    // The sandbox started again gets a watcher of its own: this one only holds its own launch.
    this.restartAfterCrash();
    // Last, so a long search holds up nothing above. The end deadline may cut it off.
    await Promise.all([this.marked, this.dumpAdded]);
  }

  /** Whether this record is of the launch that this watcher serves. */
  private serves(life: Life | null): boolean {
    return !this.resume.launchId || life?.launchId === this.resume.launchId;
  }

  private keepLife(): void {
    const life = this.life.read();
    if (this.serves(life)) this.lastLife = life;
  }

  /** One minute's work. A failure is noted: it never ends the watcher while the sandbox runs. */
  private async round(tenure: Tenure): Promise<void> {
    try {
      if (tenure.replaced()) return;
      this.life.beat(new Date(), tenure.launchId || undefined);
      this.keepLife();
      this.noteSessions();
      await this.syncAsync(false);
    } catch (e) {
      this.note('this round failed: ' + errMsg(e));
    }
  }

  /**
   * The sandbox is gone. What ran alongside it stops first (a next sandbox's watcher needs the ports and the
   * clipboard), then the last work, each part only while no newer launch has the data folder.
   */
  private async finish(tenure: Tenure, gone: Gone | null): Promise<void> {
    try {
      this.stop(tenure.replaced());
      const vm = await this.guestDumps.finish();
      let ours = await tenure.whileOurs(() => this.recordEnd(tenure.launchId || undefined, vm));
      if (!ours && vm.vmId) this.reportReplaced(vm);
      if (vm.writing) this.dumpAdded = this.addDump(tenure);
      if (ours) {
        if (gone?.kind === 'closed') await sleep(SETTLE_MS);
        await this.syncAsync(true, tenure);
        ours = await tenure.whileOurs(() => this.cleanUp());
      }
      if (ours) this.saveSize();
      else this.audit?.release();
    } catch (e) {
      this.note('the last work failed: ' + errMsg(e));
    }
    await this.releaseContained();
  }

  /** A newer launch took the record before this one's end was in it: a proven blue screen still gets a report. */
  private reportReplaced(vm: SeenVm): void {
    const life = this.lastLife;
    if (!life || !(vm.dump || vm.writing)) return;
    try {
      const { storageRoot, dataPath } = this;
      this.report = saveCrashReportFull(storageRoot, dataPath, life.lastSeen, null, life.launchId, vm, true);
      if (this.report) this.note('crash report: ' + this.report.file);
    } catch (e) {
      this.note('could not write the crash report: ' + errMsg(e));
    }
  }

  /** Windows still wrote the dump when the report was made: its findings are added when it is complete. */
  private async addDump(tenure: Tenure): Promise<void> {
    try {
      const dump = await this.guestDumps.written();
      const { report } = this;
      if (!dump || !report) return;
      report.addDump(dump, 'pc');
      this.note('the findings of the dump are in the crash report: ' + report.file);
      await tenure.whileOurs(() => report.addDump(dump, 'data'));
    } catch (e) {
      this.note("could not add the dump's findings to the crash report: " + errMsg(e));
    }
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
      const result = await this.contained()?.release('watcher', process.pid);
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
    this.guestDumps.start();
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
    this.marking = watchAndMark(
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
    this.stops = [...viewStops, stopForwards];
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
  private async syncAsync(final: boolean, tenure?: Tenure): Promise<void> {
    if (tenure?.replaced()) return;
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
      const s = await this.flight.round('history copy', () =>
        syncBackAsync(this.dataPath, final, this.history, tenure && ((work) => tenure.whileOurs(work))),
      );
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
  private recordEnd(launchId: string | undefined, vm: SeenVm): void {
    try {
      const last = this.life.read();
      const endedAt = new Date();
      const sinceAnswerMs = this.flight.sinceAnswerMs();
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
            ...(vm.vmId ? { vmId: vm.vmId } : {}),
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
      // This looks once a minute, so a closed window can be found late: its age when the sandbox last answered counts.
      const beatAgeMs = heartbeatAgeS !== null && sinceAnswerMs !== null ? heartbeatAgeS * 1000 - sinceAnswerMs : null;
      this.flight.ended({ cause, orderly, beatAgeMs });
      const saved =
        last && cause
          ? saveCrashReportFull(this.storageRoot, this.dataPath, last.lastSeen, cause, last.launchId, vm)
          : null;
      this.report = saved;
      const closed =
        explained?.kind === 'closed'
          ? orderly
            ? 'stopped in order (not a crash)'
            : 'closed on this PC (not a crash)'
          : null;
      const extra = {
        ...(heartbeatAgeS !== null ? { heartbeatAgeS } : {}),
        ...(closed ? { closed } : {}),
        ...(saved?.dump ? { dump: saved.dump } : {}),
      };
      this.life.end(cause, endedAt, saved?.file ?? null, extra, launchId);
      this.cause = cause;
      // It did not stop cleanly: a git that died with it may have left its lock.
      if (last && !orderly)
        clearStaleLocks(
          new RepoGuardStore(this.dataPath).writable(),
          { from: Date.parse(last.started), to: endedAt.getTime() },
          (line) => this.note(line),
        );
      // Ended with nothing wrong (its window closed, or it shut itself down idle): on purpose.
      if (!cause) this.ledger.markClosedOnPurpose();
      if (cause) this.note('sandbox ended: ' + cause.text + (saved ? '; crash report: ' + saved.file : ''));
      else if (closed) this.note('sandbox ended: ' + closed);
    } catch (e) {
      this.note('could not record how the sandbox ended: ' + errMsg(e));
    }
  }

  /** Stops what start() started. `abandon`: a newer launch has the views, so what they still held back is dropped. */
  private stop(abandon: boolean): void {
    this.clipboard?.stop();
    this.awake?.stop();
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.memoryStream?.stop();
    this.flight.stop();
    this.hostLog.flush();
    this.stops.forEach((stop) => stop(abandon));
    // Also when a newer launch began: its own watch knows nothing of what this one missed.
    const { marking } = this;
    if (marking) {
      process.once('exit', () => {
        if (marking.owed())
          this.note('the search for programs to mark was cut off or did not see everything: some may be unmarked');
      });
      this.marked = marking.stop().catch((e: unknown) => this.note('marking files: ' + errMsg(e)));
    }
    if (this.auditTimer) clearInterval(this.auditTimer);
  }

  /** The last work in the data folder: no launch of it is under way or has begun since (Tenure.whileOurs). */
  private cleanUp(): void {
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
    // One-shot secrets the sandbox never read (it stopped early) and any login copy left in a launch folder.
    try {
      clearSecrets(this.storageRoot, this.dataPath);
    } catch (e) {
      this.note('could not remove the one-shot secrets: ' + errMsg(e));
    }
    // Live folders (HCS): their shares ended with the sandbox, so their record and key go too.
    try {
      if (clearLiveRecord(this.storageRoot, this.dataPath)) this.note('live folders: record cleared');
    } catch (e) {
      this.note('could not clear the live-folder record: ' + errMsg(e));
    }
    // An all-users install: the record of whose sandbox this was goes, and the group loses access to the folders.
    const sharing = sharingDeps(PACKAGE_ROOT);
    if (sharing) endSharing(sharing, this.dataPath);
  }

  /** For the next launch's storage.warnDataGb, only when it can be measured quickly (a big folder takes minutes). */
  private saveSize(): void {
    try {
      const bytes = sizeWithin(this.dataPath, SIZE_BUDGET_MS);
      if (bytes !== null) saveDataSize(this.storageRoot, this.dataPath, bytes);
    } catch {
      /* best effort */
    }
  }
}

/** Body of the detached watcher process (`agent-sandbox _watch`). */
export function watch(dataPath: string, resume?: WatcherResume): Promise<void> {
  return new Watcher(dataPath, resume).run();
}
