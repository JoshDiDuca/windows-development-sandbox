// Installs a newer release next to the active one, checks that it starts (directly and through the shim), and only then
// moves the pointers to it. Any failure puts the previous version back (pointers and shims) and deletes what was made.
// A fault of the release itself (BadRelease) records the version as failed: it is not tried again until a newer one
// exists. A failed install also turns automatic updates off (`turnAutoUpdateOff`). A rollback moves the pointers back.
// `installVersion` puts any release in place, also an older one: that is a hold (hold.json, automatic updates off)
// until the newest release is installed again. A version that is already installed and starts needs no download.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { errMsg, fail } from '../../core/util/index.js';
import { Downloader, extractArchive, moveIntoPlace } from '../../shared/download/index.js';
import { SYSTEM } from '../../shared/system.js';
import { safeRemove } from '../../shared/io/index.js';
import { testWriteRefusal } from '../../shared/test-guard.js';
import { refuseInSelfTest } from '../test-guard.js';
import type { InstallLayout } from '../install/layout.js';
import { InstallRecordFile } from '../install/install-record.js';
import { compareVersions } from '../install/layout.js';
import { installRescue } from '../install/rescue.js';
import {
  applySettingsOffer,
  probeSettings,
  restoreAsideSettings,
  markRestorePending,
  completePendingRestores,
  isInside,
  saveSettingsSnapshot,
  settingsProblem,
  type SettingsProblem,
} from '../install/settings-snapshot.js';
import { readBins, writeShims } from '../install/shims.js';
import { decideUpdate, type SkipReason } from './decision.js';
import { runsAsConsoleUser } from './console-owner.js';
import { HoldFile, type Hold } from './hold.js';
import { GithubReleases, type ReleaseInfo, type ReleaseSource } from './release-source.js';
import { UpdateStateFile } from './update-state.js';

/** The program every version must start, relative to its package folder. */
const ENTRY = 'dist/bin/sandbox.js';
const PACKAGE_NAME = 'windows-development-sandbox';
const CHECK_MS = 60 * 1000;
/** The download's message when the bytes do not match the published sha256 (the only download failure that blocks). */
const CHECKSUM_FAILURE = /^Checksum mismatch/;

const PackageSchema = z.object({ name: z.string(), version: z.string() });

export interface UpdaterOptions {
  now?: () => Date;
  /** How long to wait between two looks at GitHub (not for `force`). */
  minHoursBetweenChecks?: number;
  downloader?: Downloader;
  /** The scheduled task of an all-users install: removed when a failed install or a hold turns updates off. */
  task?: { remove(): void; register(): void } | null;
  /**
   * The user folder (config.json, migrations.json): copied before every switch and checked after a switch to an older
   * version. Without it settings are left alone.
   */
  userDir?: string;
  /** Whether this window runs as the user signed in at the console (default: asks Windows). Tests pass their own. */
  ownsSettings?: () => Promise<boolean>;
}

export interface RunOptions {
  /** A sandbox runs on this PC: its files are in use, so nothing is installed. */
  sandboxRunning: boolean;
  /** Ignores the time gate between checks. */
  force?: boolean;
  /** A person asked for this (typed `sandbox update`): that ends a hold. The schedule and the CLI start never do. */
  explicit?: boolean;
}

/** Why a version is put in place that is not simply the newest one. */
export type SwitchReason = 'downgrade' | 'rollback';

export type UpdateResult =
  | { kind: 'skipped'; reason: SkipReason; current: string }
  | {
      kind: 'installed';
      version: string;
      previous: string | null;
      /** The install is now held at this older version: automatic updates are off until an update by hand. */
      held?: true;
      /** This ended a hold: automatic updates are back on, as they were before it. */
      endedHold?: true;
      /** The older version refuses your settings: `fixSettings` can use the ones you had with it, or set them aside. */
      settings?: SettingsProblem;
      /** Settings from before a downgrade were not put back over ones you changed: where they are. */
      settingsKeptAt?: string;
    }
  /** blocked: the version is recorded as failed and not tried again until a newer one exists. */
  | {
      kind: 'failed';
      version: string;
      reason: string;
      blocked: boolean;
      /** The previous version is active again (pointers and shims), or was never left. */
      rolledBack: boolean;
      /** This failure switched automatic updates off (they were on). */
      autoUpdateOff: boolean;
    };

/** The release itself is broken: wrong bytes, an unreadable archive, the wrong package, or it does not start. */
class BadRelease extends Error {}

/** The line of Node's crash output that says what went wrong ("Error: ..."), not the stack around it. */
const errorLine = (stderr: string): string =>
  (/^\w*Error\b.*$/m.exec(stderr)?.[0] ?? stderr.trim().split(/\r?\n/)[0] ?? '').slice(0, 200);

const sha256Of = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export class Updater {
  private readonly state: UpdateStateFile;
  private readonly now: () => Date;
  private readonly minHours: number;
  private readonly downloader: Downloader;
  private readonly task: { remove(): void; register(): void } | null;
  private readonly hold: HoldFile;
  private userDir: string | null;
  private readonly ownsSettings: () => Promise<boolean>;
  private otherAccount = false;
  private newSnapshot: string | null = null;
  private problem: SettingsProblem | null = null;

  constructor(
    private readonly layout: InstallLayout,
    private readonly source: ReleaseSource = new GithubReleases(),
    options: UpdaterOptions = {},
  ) {
    this.state = new UpdateStateFile(layout.root);
    this.hold = new HoldFile(layout.root);
    this.now = options.now ?? (() => new Date());
    this.minHours = options.minHoursBetweenChecks ?? 24;
    this.downloader = options.downloader ?? new Downloader();
    this.task = options.task ?? null;
    this.userDir = options.userDir ?? null;
    this.ownsSettings = options.ownsSettings ?? runsAsConsoleUser;
  }

  /** Looks for a newer release (unless the time gate says not yet) and installs it if it is verified. */
  async run(options: RunOptions): Promise<UpdateResult> {
    this.refuseOutsideTemp();
    const current = this.layout.activeVersion();
    const node = this.layout.activeNode();
    if (!current || !node) fail('Nothing is installed in ' + this.layout.root + ' yet.', 'Run the installer first.');
    const held = this.hold.read()?.version ?? null;
    const base = {
      current,
      state: this.state.read(),
      now: this.now(),
      minHoursBetweenChecks: this.minHours,
      held,
      explicit: options.explicit ?? false,
    };
    const force = options.force ?? false;
    // The gates that need no network run first, so a skipped check costs nothing.
    const early = decideUpdate({ ...base, latest: null, sandboxRunning: options.sandboxRunning, force });
    if (early.kind === 'skip' && (early.reason === 'too-soon' || early.reason === 'held'))
      return { kind: 'skipped', reason: early.reason, current };

    const latest = await this.source.latest();
    this.state.update((s) => ({ ...s, lastCheck: this.now().toISOString() }));
    const decision = decideUpdate({ ...base, latest, sandboxRunning: options.sandboxRunning, force });
    if (decision.kind === 'skip') return { kind: 'skipped', reason: decision.reason, current };
    // The release being installed is the newest one: it ends a hold.
    return this.install(decision.release, current, node, options.sandboxRunning, decision.release.version, 'downgrade');
  }

  /**
   * Puts this exact release in place, also one older than the current version. Older than the newest release (`newest`;
   * null: not known, then older than the current one) means a hold: automatic updates stay off until the newest is
   * installed again. A version that is already installed and starts needs no download.
   */
  async installVersion(
    release: ReleaseInfo,
    sandboxRunning: boolean,
    newest: string | null,
    force = false,
  ): Promise<UpdateResult> {
    this.refuseOutsideTemp();
    const current = this.layout.activeVersion();
    const node = this.layout.activeNode();
    if (!current || !node) fail('Nothing is installed in ' + this.layout.root + ' yet.', 'Run the installer first.');
    if (release.version === current) return { kind: 'skipped', reason: 'up-to-date', current };
    if (compareVersions(release.version, current) < 0) this.refuseWhileRunning(release.version, sandboxRunning, force);
    return this.install(release, current, node, sandboxRunning, newest, 'downgrade');
  }

  /**
   * An older version reads the files a running sandbox's newer version wrote (run, launch, sessions) with strict
   * checks, and can take it for a stranger. Upgrades were built for a running sandbox; going back was not.
   */
  private refuseWhileRunning(version: string, sandboxRunning: boolean, force: boolean): void {
    if (!sandboxRunning || force) return;
    fail(
      'A sandbox is running, so ' +
        version +
        ' is not installed: an older version may not read what the running one wrote.',
      'Close the running sandbox first (its window, or sandbox stop), then try again. --force goes on anyway.',
    );
  }

  /**
   * Goes back one version: the one the last update replaced, or else the newest installed one below the current
   * version. It must start, and run through the shim, before it stays. Returns it. `newest` (when known) decides
   * whether this is a hold.
   */
  async rollback(newest: string | null = null, sandboxRunning = false, force = false): Promise<string> {
    this.refuseOutsideTemp();
    const current = this.layout.activeVersion();
    const node = this.layout.activeNode();
    if (!current || !node) fail('Nothing is installed in ' + this.layout.root + ' yet.');
    const target = this.rollbackTarget(current);
    if (!target)
      fail(
        'There is no earlier version to go back to.',
        'sandbox versions lists the ones you can install; sandbox-rescue works even when nothing starts.',
      );
    try {
      this.checkEntry(target, node);
    } catch {
      fail(
        target + ' in ' + this.layout.versionsDir + ' is damaged.',
        'sandbox-rescue -Version ' + target + ' -Reinstall downloads it again.',
      );
    }
    this.refuseWhileRunning(target, sandboxRunning, force);
    await this.claimSettings();
    const previousBins = this.binsOf(current);
    const bins = this.binsOf(target);
    let moved = false;
    let undoHold: (() => void) | null = null;
    try {
      // The hold first: if power is lost half-way, the install is held, not one an old version updates back.
      undoHold = this.holdBefore(target, current, newest, 'rollback');
      this.snapshot(current, target);
      // The shims of the target first (it may have other commands), then the pointers.
      if (bins) writeShims(this.layout, bins);
      this.layout.setActive(target, node);
      moved = true;
      this.checkShim(target);
    } catch (e) {
      this.restore(current, node, previousBins, bins ?? {}, moved);
      undoHold?.();
      if (e instanceof BadRelease) fail(e.message, 'Nothing was changed: you are still on ' + current + '.');
      throw e;
    }
    // The version we leave is now the one a second rollback returns to.
    this.state.update((s) => ({ ...s, previous: current }));
    await this.afterSwitch(target, current, newest);
    return target;
  }

  /** What a rollback goes back to: the recorded previous version if it is installed, else the newest one below. */
  rollbackTarget(current: string): string | null {
    const installed = this.layout.installedVersions();
    const recorded = this.state.read().previous;
    if (recorded && recorded !== current && installed.includes(recorded)) return recorded;
    const below = installed.filter((v) => compareVersions(v, current) < 0);
    return below.length ? below[below.length - 1] : null;
  }

  private async install(
    release: ReleaseInfo,
    current: string,
    node: string,
    sandboxRunning: boolean,
    newest: string | null,
    why: SwitchReason,
  ): Promise<UpdateResult> {
    const version = release.version;
    if (compareVersions(version, current) < 0) await this.claimSettings();
    const archive = path.join(this.layout.root, 'staging', version + '.tgz');
    const work = this.layout.versionDir(version) + '.staging';
    const previousBins = this.binsOf(current);
    const previousBefore = this.state.read().previous ?? null;
    // Already here and starting: switched to as it is (no download, so it works offline). A copy that does not start
    // is replaced, unless it is the version we are leaving or the one a rollback returns to: those are never deleted.
    const present = this.startsAlready(version, node);
    if (!present && fs.existsSync(this.layout.versionDir(version)) && [current, previousBefore].includes(version))
      fail(
        version + ' in ' + this.layout.versionsDir + ' is damaged.',
        'sandbox-rescue -Version ' + version + ' -Reinstall downloads it again.',
      );
    let downloaded = false;
    let created = false;
    let shimsWritten = false;
    let pointersMoved = false;
    let undoHold: (() => void) | null = null;
    let newBins: Record<string, string> = {};
    try {
      if (present) {
        newBins = this.binsOf(version) ?? {};
      } else {
        await this.download(release, archive);
        downloaded = true;
        safeRemove(work, this.layout.versionsDir);
        await extractArchive(archive, work).catch((e: unknown) => {
          throw new BadRelease('The release archive could not be unpacked: ' + errMsg(e));
        });
        newBins = this.checkPackage(work, version);
        safeRemove(this.layout.versionDir(version), this.layout.versionsDir);
        moveIntoPlace(work, this.layout.versionDir(version));
        created = true;
      }
      // A switch below the newest release is held BEFORE anything moves (see rollback).
      undoHold = this.holdBefore(version, current, newest, why);
      this.snapshot(current, version);
      shimsWritten = true;
      writeShims(this.layout, newBins);
      this.checkEntry(version, node);
      pointersMoved = true;
      this.layout.setActive(version, node);
      this.checkShim(version);
    } catch (e) {
      const reason = errMsg(e);
      const changed = pointersMoved || shimsWritten;
      const rolledBack = changed ? this.restore(current, node, previousBins, newBins, pointersMoved) : true;
      undoHold?.();
      this.discard(work, created ? version : null);
      const blocked = e instanceof BadRelease;
      if (blocked) this.recordFailure(version, reason);
      else this.recordAttempt(version, false);
      // A plain network error before anything arrived changed nothing and says nothing about this release: the next
      // check tries again. Every other failure is a failure of the install itself, so the machine must stop trying
      // by itself until the user turns updates back on.
      const autoUpdateOff = blocked || downloaded ? this.turnAutoUpdateOff(version, current, reason) : false;
      return { kind: 'failed', version, reason, blocked, rolledBack, autoUpdateOff };
    } finally {
      try {
        safeRemove(archive, path.join(this.layout.root, 'staging'));
      } catch {
        // A leftover download is replaced by the next one.
      }
    }
    this.finish(version, current, sandboxRunning, previousBefore);
    const outcome = await this.afterSwitch(version, current, newest);
    return { kind: 'installed', version, previous: current, ...outcome };
  }

  /** Is this version installed and does it start? Then it needs no download. */
  private startsAlready(version: string, node: string): boolean {
    if (!fs.existsSync(path.join(this.layout.packageDir(version), 'package.json'))) return false;
    try {
      this.checkEntry(version, node);
      return true;
    } catch {
      return false;
    }
  }

  /** config.json and migrations.json, copied before the pointers move (best effort: a switch goes on without). */
  private snapshot(from: string, to: string): void {
    if (this.userDir) this.newSnapshot = saveSettingsSnapshot(this.userDir, from, to, this.now());
  }

  /**
   * After the pointers moved: a version below the newest release is a hold (automatic updates off, in install.json and
   * for the scheduled task, remembered in hold.json); the newest ends it and puts automatic updates back as they were,
   * and the settings put aside come back. The newest release not being known (`null`) counts a version below the one
   * left as a hold, and anything else leaves the hold as it is. A version older than the one left is asked whether it
   * accepts your settings. The rescue copy is brought up to date too. None of this fails the switch.
   */
  private async afterSwitch(
    version: string,
    left: string,
    newest: string | null,
  ): Promise<Pick<Extract<UpdateResult, { kind: 'installed' }>, 'held' | 'endedHold' | 'settings' | 'settingsKeptAt'>> {
    const existing = this.hold.read();
    const outcome: Pick<
      Extract<UpdateResult, { kind: 'installed' }>,
      'held' | 'endedHold' | 'settings' | 'settingsKeptAt'
    > = {};
    this.problem = null;
    try {
      const below = newest ? compareVersions(version, newest) < 0 : compareVersions(version, left) < 0;
      // A hold is written before the pointers move (holdBefore); here it is only reported, or ended.
      if (below) outcome.held = true;
      else if (newest && existing) {
        const ended = this.endHold(existing);
        if (ended.settingsKeptAt) outcome.settingsKeptAt = ended.settingsKeptAt;
        if (ended.autoBack) outcome.endedHold = true;
      }
    } catch {
      // The version is in place and works; a hold that could not be ended stays and is ended by the next start.
    }
    if (this.userDir && compareVersions(version, left) < 0) {
      try {
        const probe = await probeSettings(
          this.layout.nodeExe(this.layout.activeNode() ?? ''),
          this.entryOf(version),
          this.userDir,
        );
        if (probe.refused) {
          this.problem = settingsProblem(this.userDir, version, probe);
          outcome.settings = this.problem;
        }
      } catch {
        // No answer from the older version about your settings: nothing is changed.
      }
    }
    try {
      installRescue(this.layout, version);
    } catch {
      // The rescue copy is only a help: the next switch makes it again.
    }
    return outcome;
  }

  /**
   * Before anything moves: a switch to a version below the newest release writes hold.json, turns automatic updates
   * off and removes the scheduled task FIRST. If power is lost half-way the install is held, not one that an old
   * version (which honours install.json) updates straight back at the next check. Returns what undoes it when the
   * switch then fails, or null when this switch is no hold. Throws when the hold cannot be written: a downgrade nothing
   * holds would not stay.
   */
  private holdBefore(version: string, left: string, newest: string | null, why: SwitchReason): (() => void) | null {
    const below = newest ? compareVersions(version, newest) < 0 : compareVersions(version, left) < 0;
    if (!below) return null;
    const record = new InstallRecordFile(this.layout.root);
    const existing = this.hold.read();
    const wasOn = record.read()?.autoUpdate ?? false;
    this.hold.set({
      version,
      autoUpdateBefore: existing ? existing.autoUpdateBefore : wasOn,
      at: this.now().toISOString(),
      reason: why,
      settingsAside: existing?.settingsAside ?? null,
      settingsPutHash: existing?.settingsPutHash ?? null,
    });
    record.setAutoUpdate(false);
    this.removeTask();
    return () => {
      try {
        if (existing) this.hold.set(existing);
        else this.hold.clear();
        record.setAutoUpdate(wasOn);
        if (wasOn) this.registerTask();
      } catch {
        // The switch failed and the hold could not be put back: the next start sees a hold that matches the version.
      }
    };
  }

  /** Ends a hold: the settings put aside come back (unless changed since), automatic updates are as they were. */
  private endHold(existing: Hold): { settingsKeptAt: string | null; autoBack: boolean } {
    let settingsKeptAt: string | null = null;
    if (existing.settingsAside) {
      // Only the owner of the settings puts them back. Another account (the 03:00 task as SYSTEM, another user) leaves
      // a record that the owner's next start completes: it never decides about a user's settings.
      if (this.userDir && isInside(this.userDir, existing.settingsAside)) {
        settingsKeptAt = restoreAsideSettings(this.userDir, existing).keptAt;
      } else {
        markRestorePending(existing);
      }
    }
    this.hold.clear();
    new InstallRecordFile(this.layout.root).setAutoUpdate(existing.autoUpdateBefore);
    if (existing.autoUpdateBefore) this.registerTask();
    return { settingsKeptAt, autoBack: existing.autoUpdateBefore };
  }

  /**
   * A hold that is over without us: something else moved the active version above it (the older version's own update
   * or rollback, an installer of another release), and that version does not know hold.json. The settings put aside
   * come back and automatic updates are as they were. One read of hold.json; true when a hold ended.
   */
  settleStaleHold(): boolean {
    // Restores another account left for this user come first (a cheap look at this user's own backups).
    if (this.userDir) completePendingRestores(this.userDir);
    const existing = this.hold.read();
    const active = this.layout.activeVersion();
    if (!existing || !active || active === existing.version || compareVersions(active, existing.version) < 0)
      return false;
    try {
      this.endHold(existing);
      return true;
    } catch {
      // Unwritable: it is tried again at the next start.
      return false;
    }
  }

  /** An elevated window of another account than the signed-in user: the settings step was skipped. */
  settingsSkipped(): boolean {
    return this.otherAccount;
  }

  /**
   * Before a switch to an older version: an elevated window of ANOTHER account would copy and check the admin's
   * settings, not the signed-in user's. Then the settings step is skipped (the user runs sandbox-rescue -Settings).
   */
  private async claimSettings(): Promise<void> {
    if (!this.userDir || this.otherAccount) return;
    let mine = true;
    try {
      mine = await this.ownsSettings();
    } catch {
      // Cannot tell: as before, the settings are this account's.
    }
    if (!mine) {
      this.otherAccount = true;
      this.userDir = null;
    }
  }

  /** The settings the last switch left refused by the older version, or null. */
  settingsProblem(): SettingsProblem | null {
    return this.problem;
  }

  /**
   * Does what `settings` offers: only the settings that version refuses are taken out of config.json (yours are saved
   * whole beside it), or the settings you had with that version are put in place. `defaults` moves config.json away so
   * that version runs on its built-in defaults: every protection falls back, so ask for it outright. The older version
   * must accept the result, else everything goes back. True when it worked.
   */
  async fixSettings(problem: SettingsProblem, defaults = false): Promise<boolean> {
    const userDir = this.userDir;
    const node = this.layout.activeNode();
    if (!userDir || !node || this.layout.activeVersion() !== problem.version) return false;
    const entry = this.entryOf(problem.version);
    const hold = this.hold.read();
    const aside = await applySettingsOffer(
      userDir,
      problem,
      this.newSnapshot,
      () => probeSettings(this.layout.nodeExe(node), entry, userDir),
      hold,
      defaults,
    );
    if (!aside) return false;
    if (hold) this.hold.set({ ...hold, ...aside });
    this.problem = null;
    return true;
  }

  private entryOf(version: string): string {
    return path.join(this.layout.packageDir(version), ENTRY);
  }

  private removeTask(): void {
    try {
      this.task?.remove();
    } catch {
      // Needs admin: the task runs, sees autoUpdate false in install.json and does nothing.
    }
  }

  private registerTask(): void {
    try {
      this.task?.register();
    } catch {
      // Needs admin: automatic updates are on in install.json; the task is made by the next admin run.
    }
  }

  /** The commands a version's package.json declares, or null when it cannot be read. */
  private binsOf(version: string): Record<string, string> | null {
    try {
      return readBins(JSON.parse(fs.readFileSync(path.join(this.layout.packageDir(version), 'package.json'), 'utf8')));
    } catch {
      return null;
    }
  }

  /** Puts the previous version's pointers and shims back and drops shims only the new one had. False: it failed. */
  private restore(
    current: string,
    node: string,
    previousBins: Record<string, string> | null,
    newBins: Record<string, string>,
    pointersMoved: boolean,
  ): boolean {
    let ok = true;
    try {
      if (pointersMoved) this.layout.setActive(current, node);
    } catch {
      ok = false;
    }
    try {
      if (previousBins) {
        writeShims(this.layout, previousBins);
        for (const name of Object.keys(newBins))
          if (!(name in previousBins))
            for (const file of [name + '.cmd', name]) fs.rmSync(path.join(this.layout.binDir, file), { force: true });
      }
    } catch {
      ok = false;
    }
    return ok;
  }

  /**
   * Switches automatic updates off in install.json (the scheduled task of an all-users install does nothing without
   * it) and removes that task when this process may; a failure to remove it is not an error. Remembers why, for the
   * notice. True when automatic updates were on.
   */
  private turnAutoUpdateOff(version: string, current: string, reason: string): boolean {
    const record = new InstallRecordFile(this.layout.root);
    const wasOn = record.read()?.autoUpdate === true;
    try {
      record.setAutoUpdate(false);
    } catch {
      // The record is unwritable: a blocked version is still not retried, so the failure does not repeat.
    }
    try {
      this.task?.remove();
    } catch {
      // Needs admin: the task runs, sees autoUpdate false in install.json and does nothing.
    }
    if (wasOn) {
      const at = this.now().toISOString();
      this.state.update((s) => ({ ...s, autoOff: { version, current, reason, at } }));
    }
    return wasOn;
  }

  /** A release tarball: a local feed file is copied, GitHub is downloaded; either way the sha256 must match. */
  private async download(release: ReleaseInfo, archive: string): Promise<void> {
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    const url = release.tarball.url;
    if (!url.startsWith('file:')) {
      await this.downloader.file(url, archive, release.tarball.sha256).catch((e: unknown) => {
        throw CHECKSUM_FAILURE.test(errMsg(e)) ? new BadRelease(errMsg(e)) : e;
      });
      return;
    }
    const from = fileURLToPath(url);
    fs.rmSync(archive, { force: true });
    fs.copyFileSync(from, archive);
    if (sha256Of(archive) !== release.tarball.sha256.toLowerCase()) {
      fs.rmSync(archive, { force: true });
      throw new BadRelease('Checksum mismatch for ' + from);
    }
  }

  /** The extracted package must be this package, at this version. Returns its commands. */
  private checkPackage(work: string, version: string): Record<string, string> {
    const file = path.join(work, 'package', 'package.json');
    if (!fs.existsSync(file)) throw new BadRelease('The release has no package/package.json.');
    let json: unknown;
    try {
      json = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new BadRelease('The release has a damaged package.json.');
    }
    const meta = PackageSchema.safeParse(json);
    if (!meta.success || meta.data.name !== PACKAGE_NAME)
      throw new BadRelease('The release is not ' + PACKAGE_NAME + '.');
    if (meta.data.version !== version)
      throw new BadRelease('The release says version ' + meta.data.version + ', but its tag is ' + version + '.');
    try {
      return readBins(json);
    } catch (e) {
      throw new BadRelease(errMsg(e));
    }
  }

  /** The version starts with the private Node and prints its own version number. */
  private checkEntry(version: string, node: string): void {
    const entry = path.join(this.layout.packageDir(version), ENTRY);
    const run = spawnSync(this.layout.nodeExe(node), [entry, '--version', '--short'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: CHECK_MS,
    });
    if (run.error || run.status !== 0 || run.stdout.trim() !== version)
      throw new BadRelease(
        'Version ' +
          version +
          ' did not start' +
          (run.status !== null ? ' (exit ' + run.status + ')' : '') +
          ': ' +
          (errorLine(run.stderr || run.error?.message || '') || 'no output'),
      );
  }

  /** Through the shim, as a user runs it: the pointers now name this version. */
  private checkShim(version: string): void {
    const shim = path.join(this.layout.binDir, 'sandbox.cmd');
    // /s takes off the outer quotes, so the quoted path (Program Files has a space) needs a pair around the whole line.
    const run = spawnSync(SYSTEM.cmd(), ['/d', '/s', '/c', '""' + shim + '" --version --short"'], {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: CHECK_MS,
    });
    if (run.error || run.status !== 0 || run.stdout.trim() !== version)
      throw new BadRelease(
        'The shim did not run version ' +
          version +
          ' (exit ' +
          run.status +
          '): ' +
          (errorLine(run.stderr || run.stdout || run.error?.message || '') || 'no output'),
      );
  }

  /**
   * Records the update, keeps the replaced version for a rollback and removes the rest, but only when no sandbox runs:
   * its helpers on this PC may still run an older version from its folder.
   */
  private finish(version: string, previous: string, sandboxRunning: boolean, previousBefore: string | null): void {
    const at = this.now().toISOString();
    this.state.update((s) => ({ ...s, previous, lastResult: { version, ok: true, at } }));
    if (sandboxRunning) return;
    // Kept: the new version, the one left, and the one a rollback went to before this run.
    for (const old of this.layout.installedVersions())
      if (old !== version && old !== previous && old !== previousBefore) {
        try {
          safeRemove(this.layout.versionDir(old), this.layout.versionsDir);
        } catch {
          // In use or locked: it stays until a later update.
        }
      }
  }

  /** Deletes the half-made folders; `version` only when this run made it (an installed one is never deleted). */
  private discard(work: string, version: string | null): void {
    for (const dir of version ? [work, this.layout.versionDir(version)] : [work])
      try {
        safeRemove(dir, this.layout.versionsDir);
      } catch {
        // Nothing else to do: the next run starts again from the same pointers.
      }
  }

  private recordFailure(version: string, reason: string): void {
    const at = this.now().toISOString();
    this.state.update((s) => ({ ...s, failed: { version, at, reason }, lastResult: { version, ok: false, at } }));
  }

  /** A failed attempt that does not block the version: only the last result changes. */
  private recordAttempt(version: string, ok: boolean): void {
    const at = this.now().toISOString();
    this.state.update((s) => ({ ...s, lastResult: { version, ok, at } }));
  }

  /** The updater changes the install folder: during the self-test only a temp folder is allowed. */
  private refuseOutsideTemp(): void {
    if (testWriteRefusal(this.layout.root)) refuseInSelfTest('update the install in ' + this.layout.root);
  }
}
