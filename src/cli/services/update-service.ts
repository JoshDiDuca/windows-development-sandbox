// Keeping the program itself up to date: the logic behind `sandbox update`, the automatic update at the start of a
// command and the Maintenance row. Only an install made by the installer (versions side by side) can update itself;
// an npm install is updated with npm. Returns data, never prints.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { errMsg, fail } from '../../core/util/index.js';
import { packageVersion } from '../../core/package-info.js';
import {
  InstallLayout,
  InstallRecordFile,
  UpdateTask,
  compareVersions,
  hasRescue,
  type SettingsProblem,
} from '../../host/install/index.js';
import { isSandboxRunning } from '../../host/sandbox/index.js';
import {
  FolderFeed,
  GithubReleases,
  HoldFile,
  OLDEST_INSTALLABLE,
  type Hold,
  UpdateLock,
  Updater,
  UpdateStateFile,
  autoOffText,
  decideUpdate,
  isTooSoon,
  updateNotice,
  type ReleaseInfo,
  type ReleaseSource,
  type UpdateNotice,
  type UpdateResult,
  type UpdateState,
} from '../../host/update/index.js';
import { JsonFile } from '../../shared/io/index.js';

/** The command for an install that is not managed (npm). */
export const NPM_UPDATE_COMMAND = 'npm install -g windows-development-sandbox';
/** How long a CLI start waits after the last look at GitHub before it looks again (current-user installs). */
const AUTO_CHECK_HOURS = 24;

export interface UpdateStatus {
  /** Installed by the installer: it can update itself. */
  readonly managed: boolean;
  readonly version: string;
  readonly scope: 'user' | 'machine' | null;
  readonly autoUpdate: boolean;
  readonly state: UpdateState;
  /** Set when a failed update was undone and switched automatic updates off: the sentence to show (menu, CLI). */
  readonly autoOffText?: string | null;
  /** The install was put on an older version on purpose (hold.json): automatic updates stay off until an update. */
  readonly held?: Hold | null;
  /** The rescue copy (<root>\rescue) exists. */
  readonly rescue?: boolean;
  /** The version a rollback goes back to: the recorded one, or else the newest installed one below the current. */
  readonly rollbackTo?: string | null;
}

/** One line of `sandbox versions`. */
export interface VersionRow {
  readonly version: string;
  readonly date: string | null;
  /** The version running now (the one the pointers name). */
  readonly current: boolean;
  readonly installed: boolean;
  /** The one a rollback goes back to. */
  readonly previous: boolean;
  readonly newest: boolean;
}

export interface VersionList {
  readonly rows: VersionRow[];
  readonly held: string | null;
  readonly offline: boolean;
  readonly error: string | null;
}

export interface CheckResult {
  readonly current: string;
  readonly latest: ReleaseInfo | null;
  /** A newer version exists and has not failed before. */
  readonly available: boolean;
  /** A newer version exists but failed to install; only a still newer one is tried. */
  readonly blocked: boolean;
}

/** The scheduled task, as the service needs it (a fake in tests). */
export interface UpdateTaskPort {
  register(): void;
  remove(): void;
}

export interface UpdateServiceOptions {
  readonly source?: ReleaseSource;
  readonly sandboxRunning?: () => boolean;
  readonly task?: UpdateTaskPort;
  readonly version?: string;
  /** Where this user's "already told you" marker lives. */
  readonly userDir?: string;
  /** Tests: whether this window runs as the signed-in user (default asks Windows when a switch goes back). */
  readonly ownsSettings?: () => Promise<boolean>;
  readonly now?: () => Date;
}

const SeenSchema = z.object({ seen: z.string() });
const FoundSchema = z.object({ version: z.string(), at: z.string() });

/** The Windows service account the scheduled task runs as: it may not use a folder feed. */
export function runsAsSystem(env: NodeJS.ProcessEnv = process.env, username: string = os.userInfo().username): boolean {
  return username.toUpperCase() === 'SYSTEM' || (env.USERNAME ?? '').endsWith('$');
}

export class UpdateService {
  private readonly source: ReleaseSource;
  private readonly sandboxRunning: () => boolean;
  private readonly version: string;
  private readonly now: () => Date;
  private readonly task: UpdateTaskPort | null;
  /** The updater of the last install or rollback: its settings offer is answered through the same instance. */
  private updater: Updater | null = null;

  constructor(
    private readonly layout: InstallLayout | null,
    private readonly options: UpdateServiceOptions = {},
  ) {
    this.source = options.source ?? new GithubReleases();
    this.sandboxRunning = options.sandboxRunning ?? isSandboxRunning;
    this.version = options.version ?? packageVersion();
    this.now = options.now ?? (() => new Date());
    // Only an all-users install has the scheduled task; a current-user install checks from the CLI start instead.
    this.task = layout?.scope === 'machine' ? (options.task ?? new UpdateTask(layout)) : null;
  }

  /** The service for the install this package runs from; `feed` is a folder with feed.json (tests, offline). */
  static forPackage(packageRoot: string, feed?: string, options: UpdateServiceOptions = {}): UpdateService {
    if (feed && runsAsSystem())
      fail('A feed folder cannot be used by the SYSTEM account.', 'Run sandbox update --feed in your own terminal.');
    return new UpdateService(InstallLayout.detect(packageRoot), {
      ...options,
      source: options.source ?? (feed ? new FolderFeed(feed) : undefined),
    });
  }

  get managed(): boolean {
    return this.layout !== null;
  }

  status(): UpdateStatus {
    const layout = this.layout;
    if (!layout)
      return { managed: false, version: this.version, scope: null, autoUpdate: false, state: {}, autoOffText: null };
    // A hold the active version has outgrown (an older version updated itself, or its own installer ran) is over.
    this.updaterFor(layout).settleStaleHold();
    const version = layout.activeVersion() ?? this.version;
    const autoUpdate = new InstallRecordFile(layout.root).read()?.autoUpdate ?? false;
    const state = new UpdateStateFile(layout.root).read();
    return {
      managed: true,
      version,
      scope: layout.scope,
      autoUpdate,
      state,
      held: new HoldFile(layout.root).read(),
      rescue: hasRescue(layout),
      rollbackTo: this.updaterFor(layout).rollbackTarget(version),
      autoOffText: !autoUpdate && state.autoOff ? autoOffText(state.autoOff.version, version) : null,
    };
  }

  /** The CLI entry of the version the pointers name now (what a new terminal runs), or null when not managed. */
  activeEntry(): string | null {
    const version = this.layout?.activeVersion();
    return this.layout && version ? path.join(this.layout.packageDir(version), 'dist', 'bin', 'sandbox.js') : null;
  }

  /** The Node of the active version: what its own programs run with. */
  activeNodeExe(): string | null {
    const node = this.layout?.activeNode();
    return this.layout && node ? this.layout.nodeExe(node) : null;
  }

  /** Asks the source what is newest and remembers a newer version for the Updates page (nothing else changes). */
  async check(): Promise<CheckResult> {
    const layout = this.managedLayout();
    const current = layout.activeVersion() ?? this.version;
    const latest = await this.source.latest();
    const state = new UpdateStateFile(layout.root).read();
    const decision = decideUpdate({
      current,
      latest,
      state,
      now: this.now(),
      sandboxRunning: false,
      minHoursBetweenChecks: 0,
      force: true,
    });
    const available = decision.kind === 'install';
    this.remember(available && latest ? latest.version : null);
    return {
      current,
      latest,
      available,
      blocked: !!latest && compareVersions(latest.version, current) > 0 && decision.kind === 'skip',
    };
  }

  /** The newer version the last check found, while it is still newer than the one installed; else null. */
  lastFound(): string | null {
    try {
      const found = this.foundFile()?.read()?.version;
      if (!found) return null;
      const current = this.layout?.activeVersion() ?? this.version;
      return compareVersions(found, current) > 0 ? found : null;
    } catch {
      // An unreadable remark is no newer version.
      return null;
    }
  }

  /**
   * Installs the newest version if there is one (a running sandbox keeps its version). null: another update runs.
   * `unattended` (the schedule, the CLI start): a hold is respected; typed by a person it ends the hold.
   */
  async run(unattended = false): Promise<UpdateResult | null> {
    const layout = this.managedLayout();
    this.assertCanWrite(layout);
    const release = new UpdateLock(layout.root, this.now).acquire();
    if (!release) return null;
    try {
      const updater = this.updaterFor(layout);
      this.updater = updater;
      return await updater.run({ sandboxRunning: this.sandboxRunning(), force: true, explicit: !unattended });
    } finally {
      release();
    }
  }

  /**
   * Puts this exact version in place, also an older one. Older than the newest release means a hold. Returns what
   * happened; `settings` may then offer to fix settings the older version refuses (`fixSettings`).
   */
  async install(version: string, force = false): Promise<UpdateResult> {
    const layout = this.managedLayout();
    this.assertCanWrite(layout);
    if (compareVersions(version, OLDEST_INSTALLABLE) < 0)
      fail(version + ' is too old to install this way (' + OLDEST_INSTALLABLE + ' or newer).');
    const release = new UpdateLock(layout.root, this.now).acquire();
    if (!release) fail('An update is running right now.', 'Try again in a minute.');
    try {
      const installed = layout.installedVersions().includes(version);
      let found: ReleaseInfo | null = null;
      try {
        found = await this.source.byVersion(version);
      } catch (e) {
        // Offline is fine for a version that is already here (it needs no download); anything else cannot go on.
        if (!installed) throw e;
      }
      if (!found && !installed) fail(version + ' was never released.', 'sandbox versions lists the ones there are.');
      const info: ReleaseInfo = found ?? { version, tarball: { url: 'file:', sha256: '0'.repeat(64) } };
      const updater = this.updaterFor(layout);
      this.updater = updater;
      return await updater.installVersion(info, this.sandboxRunning(), await this.newestVersion(), force);
    } finally {
      release();
    }
  }

  /** Goes back to the version the last update replaced (or the newest one installed below this one). Returns it. */
  async rollback(force = false): Promise<string> {
    const layout = this.managedLayout();
    this.assertCanWrite(layout);
    const release = new UpdateLock(layout.root, this.now).acquire();
    if (!release) fail('An update is running right now.', 'Try again in a minute.');
    try {
      const updater = this.updaterFor(layout);
      this.updater = updater;
      return await updater.rollback(await this.newestVersion(), this.sandboxRunning(), force);
    } finally {
      release();
    }
  }

  /** The last downgrade or rollback ran in an elevated window of another account: your settings were not checked. */
  settingsSkipped(): boolean {
    return this.updater?.settingsSkipped() ?? false;
  }

  /** The settings the last install or rollback left refused by the older version, or null. */
  settingsProblem(): SettingsProblem | null {
    return this.updater?.settingsProblem() ?? null;
  }

  /**
   * Does what the settings offer says: take out only the refused settings, or use the settings you had with that
   * version. `defaults`: move config.json away so that version runs on its built-in defaults (protections fall back).
   */
  async fixSettings(problem: SettingsProblem, defaults = false): Promise<boolean> {
    return (await this.updater?.fixSettings(problem, defaults)) ?? false;
  }

  /** Every release that can be installed, merged with the versions installed here. Offline: installed ones only. */
  async versions(): Promise<VersionList> {
    const layout = this.managedLayout();
    const installed = layout.installedVersions();
    const current = layout.activeVersion() ?? this.version;
    let entries: { version: string; date: string | null }[] = [];
    let offline = false;
    let error: string | null = null;
    try {
      entries = await this.source.list();
    } catch (e) {
      offline = true;
      error = errMsg(e);
    }
    const dates = new Map(entries.map((e) => [e.version, e.date]));
    const all = [...new Set([...entries.map((e) => e.version), ...installed])].sort((a, b) => compareVersions(b, a));
    const newest = entries.length ? entries[0].version : null;
    const previous = this.updaterFor(layout).rollbackTarget(current);
    return {
      rows: all.map((version) => ({
        version,
        date: dates.get(version) ?? null,
        current: version === current,
        installed: installed.includes(version),
        previous: version === previous,
        newest: version === newest,
      })),
      held: new HoldFile(layout.root).read()?.version ?? null,
      offline,
      error,
    };
  }

  private async newestVersion(): Promise<string | null> {
    try {
      return (await this.source.latest())?.version ?? null;
    } catch {
      // Offline: not known, so a version below the current one still counts as a hold.
      return null;
    }
  }

  private updaterFor(layout: InstallLayout): Updater {
    // The service account (the scheduled task) has no settings of its own to copy or check, and never decides about
    // a user's: each user runs `sandbox-rescue -Settings`, and a hold it ends leaves a restore for the owner.
    const userDir = runsAsSystem() ? undefined : this.options.userDir;
    return new Updater(layout, this.source, {
      now: this.now,
      task: this.task,
      userDir,
      ownsSettings: this.options.ownsSettings,
    });
  }

  /**
   * Automatic updates on or off. For an all-users install this also creates or removes the scheduled task (admin
   * needed); the setting is changed only when that worked.
   */
  setAuto(on: boolean): void {
    const layout = this.managedLayout();
    this.assertCanWrite(layout);
    // Held at an older version: turning updates on would leave them skipped (the hold wins) while the page said "on".
    // Ending the hold here would put settings back while the older version runs, which may refuse them.
    this.updaterFor(layout).settleStaleHold();
    const held = on ? new HoldFile(layout.root).read() : null;
    if (held)
      fail(
        'Automatic updates are held at ' + held.version + ': they stay off until you update.',
        'sandbox update installs the newest version, ends the hold and turns them back on.',
      );
    if (this.task) {
      if (on) this.task.register();
      else this.task.remove();
    }
    const record = new InstallRecordFile(layout.root);
    if (!record.setAutoUpdate(on))
      fail('This install has no install.json.', 'Run the installer again: it writes the file.');
    // Turned back on by the user: the "turned off by a failed update" remark is history.
    if (on) new UpdateStateFile(layout.root).update(({ autoOff: _gone, ...rest }) => rest);
  }

  /**
   * Should this CLI start update by itself? Only current-user installs (an all-users install has its scheduled task),
   * with automatic updates on, the last look at the source over a day ago, and no sandbox running.
   */
  autoUpdateDue(): boolean {
    const layout = this.layout;
    if (!layout || layout.scope !== 'user') return false;
    const status = this.status();
    return (
      status.autoUpdate &&
      !status.held &&
      !isTooSoon(status.state, this.now(), AUTO_CHECK_HOURS) &&
      !this.sandboxRunning()
    );
  }

  /** What this user has not been told yet about an update that ran without them, or null. */
  notice(): UpdateNotice | null {
    const layout = this.layout;
    if (!layout) return null;
    const seen = this.seenFile()?.read()?.seen;
    return updateNotice(new UpdateStateFile(layout.root).read(), layout.activeVersion() ?? this.version, seen);
  }

  /** Remembers that this user has been told (best effort: a failure only means the notice shows again). */
  markNoticeSeen(notice: UpdateNotice): void {
    try {
      this.seenFile()?.write({ seen: notice.key });
    } catch {
      // Nothing to do: the notice is shown once more.
    }
  }

  private seenFile(): JsonFile<z.infer<typeof SeenSchema>> | null {
    return this.options.userDir
      ? new JsonFile(SeenSchema, path.join(this.options.userDir, 'update-notice.json'))
      : null;
  }

  /** Writes the version a check found, or forgets it (best effort: the page then just says "not looked yet"). */
  private remember(version: string | null): void {
    try {
      const file = this.foundFile();
      if (!file) return;
      if (version) file.write({ version, at: this.now().toISOString() });
      else fs.rmSync(file.file, { force: true });
    } catch {
      // Nothing to do: the Updates page does not show the version.
    }
  }

  private foundFile(): JsonFile<z.infer<typeof FoundSchema>> | null {
    return this.options.userDir
      ? new JsonFile(FoundSchema, path.join(this.options.userDir, 'update-check.json'))
      : null;
  }

  private managedLayout(): InstallLayout {
    return (
      this.layout ??
      fail('This copy was installed with npm, so it cannot update itself.', 'Update it with: ' + NPM_UPDATE_COMMAND)
    );
  }

  /** An all-users install lives where only administrators write: say so before anything is downloaded. */
  private assertCanWrite(layout: InstallLayout): void {
    const probe = path.join(layout.root, '.write-test-' + process.pid);
    try {
      fs.writeFileSync(probe, '');
      fs.rmSync(probe, { force: true });
    } catch (e) {
      fail(
        layout.scope === 'machine'
          ? 'This install is for everyone on this PC, so changing it needs admin rights.'
          : 'Cannot write to ' + layout.root + ': ' + errMsg(e),
        layout.scope === 'machine'
          ? 'Run this in an admin PowerShell (right-click Start > Terminal (Admin)).'
          : undefined,
      );
    }
  }
}
