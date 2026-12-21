// The build disk in the sandbox (docs/design/build-disk-2026-12.md): attach and mount the image the PC keeps, remove
// what an unclean end may have left wrong, show each project's build-output folders from the disk in place, keep the
// disk flushed, copy finished Binaries back to the project folder, and close the disk at shutdown. The boot attaches
// and
// binds; the daemon (another process) flushes, re-scans, copies back and releases: everything they share is on the disk
// (state files, binds.json, the ready marker) or in run\build-disk.json. All work is asynchronous and takes pools only
// at the leaf. Order that matters: attach -> recovery -> binds (before the first session builds) -> `ready` marker.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { z } from 'zod';
import { acquireFileLock } from '../../shared/io/file-lock.js';
import { readValid, writeJsonAtomic, writeJsonAtomicAsync } from '../../shared/io/json.js';
import { robocopyFailed } from '../../shared/io/robocopy-result.js';
import { spawnAsync } from '../../shared/download/index.js';
import { SYSTEM } from '../../shared/system.js';
import { errMsg } from '../../core/util/errors.js';
import { dryRun, isWin } from '../runtime/paths.js';
import { log, notice, warn } from '../runtime/log.js';
import { session } from '../runtime/session.js';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { heavy } from '../runtime/pools.js';
import { tool } from '../toolchains/tool-env.js';
import {
  BUILD_DISK,
  buildDiskSettings,
  diskFolder,
  outputFolders,
  realPath,
  type BuildDiskSettings,
  type DiskPaths,
  type DirEntry,
  type OutputFolder,
} from './plan.js';
import {
  attachOutcome,
  chkdskResult,
  effectiveState,
  pickState,
  remakeInstead,
  StateSchema,
  suspects,
  type ChkdskResult,
  type DiskState,
  type FileTimes,
} from './recover.js';
import { buildDiskMounted, readBuildDiskStatus, writeBuildDiskStatus } from './status.js';
import { trackedFolders } from './git-tracked.js';
import { scriptArgs } from '../../shared/scripts.js';
import { buildProcesses, dotnetBuilds, hasDotnet, newestMtimeMs, writtenRecently } from './build-running.js';
import { CopyBackWatcher } from './copy-back-watcher.js';

const GIB = 1024 ** 3;
const HELPER_MS = 60_000;
const ATTACH_MS = 180_000;
const CHKDSK_MS = 5 * 60_000;
const RETRY_PAUSE_MS = 2000;
/** The volume's free space a first copy must leave alone. */
const KEEP_FREE_BYTES = 10 * GIB;
const MAX_WALK = 3_000_000;
const SIZE_WALK = 300_000;
const FLUSH_EVERY_MS = 30_000;
/** A bind lock whose holder is alive is still taken over after this (the holder is stuck). */
const BIND_LOCK_STALE_MS = 30 * 60_000;
const DELETE_BATCH = 64;
/** The PC's drive: below minFreeGb + this the owner is warned; below minFreeGb nothing grows. */
const WARN_EXTRA_GB = 10;

const BindRecordSchema = z.object({ root: z.string(), target: z.string(), back: z.string().optional() });
const BindsSchema = z.object({ binds: z.array(BindRecordSchema).max(2000) });
/** The project folders on the disk (`p\<leaf>-<hash>`) that recovery removed files from. */
const RemovedSchema = z.object({ dirs: z.array(z.string()).max(2000) });
export type BindRecord = z.output<typeof BindRecordSchema>;

/** What a program printed and how it ended (-1: it could not start, or was killed at the time limit). */
interface Captured {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

function capture(file: string, args: readonly string[], timeout: number, env?: NodeJS.ProcessEnv): Promise<Captured> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { windowsHide: true, timeout, maxBuffer: 1024 * 1024, encoding: 'utf8', ...(env ? { env } : {}) },
      (error, stdout, stderr) => {
        const code = error
          ? typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : -1
          : 0;
        resolve({ code, out: String(stdout ?? ''), err: String(stderr ?? '') });
      },
    );
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function exists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false; // not there
  }
}

/** A folder's entries (a link is not a directory here), null when it cannot be read. */
async function listDir(dir: string): Promise<DirEntry[] | null> {
  try {
    return (await fs.promises.readdir(dir, { withFileTypes: true })).map((e) => ({
      name: e.name,
      dir: e.isDirectory(),
    }));
  } catch {
    return null; // missing or unreadable
  }
}

/** Bytes in a folder tree, counting at most SIZE_WALK entries (more: Infinity). */
async function folderBytes(root: string): Promise<number> {
  let total = 0;
  let seen = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // gone while we looked
    }
    for (const e of entries) {
      if (++seen > SIZE_WALK) return Infinity;
      if (e.isDirectory()) stack.push(path.join(dir, e.name));
      else if (e.isFile()) total += (await fs.promises.stat(path.join(dir, e.name)).catch(() => null))?.size ?? 0;
    }
  }
  return total;
}

/** Every file on the disk below `root` (not `.builddisk`), with its times; links are not followed. */
async function walkTimes(root: string): Promise<FileTimes[]> {
  const files: FileTimes[] = [];
  const stack = [root];
  let seen = 0;
  while (stack.length && seen < MAX_WALK) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue; // gone while we looked
    }
    const found = entries.filter((e) => !(dir === root && e.name === '.builddisk'));
    for (const e of found) if (e.isDirectory()) stack.push(path.join(dir, e.name));
    const regular = found.filter((e) => e.isFile());
    seen += found.length;
    for (let i = 0; i < regular.length; i += DELETE_BATCH) {
      const batch = await Promise.all(
        regular.slice(i, i + DELETE_BATCH).map(async (e) => {
          const file = path.join(dir, e.name);
          const st = await fs.promises.lstat(file).catch(() => null);
          return st ? { path: file, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs, ctimeMs: st.ctimeMs } : null;
        }),
      );
      for (const b of batch) if (b) files.push(b);
    }
  }
  return files;
}

/** Deletes files in parallel batches; each batch takes one heavy-pool slot. Returns how many are gone. */
async function removeFiles(files: readonly string[]): Promise<number> {
  let gone = 0;
  for (let i = 0; i < files.length; i += DELETE_BATCH) {
    const batch = files.slice(i, i + DELETE_BATCH);
    await heavy.run(async () => {
      const results = await Promise.all(
        batch.map((f) =>
          fs.promises.rm(f, { force: true }).then(
            () => 1,
            () => 0,
          ),
        ),
      );
      gone += results.reduce<number>((a, b) => a + b, 0);
    });
  }
  return gone;
}

export interface BoundProject {
  readonly name: string;
  readonly workspace: string;
}

export interface BindResult {
  /** Folders bound now. */
  readonly bound: number;
  /** Folders that need a first copy (or wait for room) and were left for later. */
  readonly pending: number;
}

export class BuildDisk {
  private mounted = false;
  private exe = '';
  private remade = false;
  /** The disk is attached but was dirty: the background task runs chkdsk and the recovery before anything binds. */
  private needsRepair = false;
  /** The last sandbox did not close the disk: the walk that removes suspect files runs in the background. */
  private needsRecovery = false;
  /** What recovery judges by (the state of the last sandbox); null when none is needed. */
  private recoveryState: DiskState | null = null;
  /** When this boot attached; files written after it are never suspects. */
  private attachedAt = 0;
  /** This boot's state record exists: only then may a flush write one. */
  private recorded = false;
  private flushing = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private watcher: fs.FSWatcher | null = null;
  /** Something was written to the disk since the last flush began. */
  private dirty = true;
  /** When the last flush that covered new data began: files older than this are on the disk for good. */
  private lastDataFlush = 0;
  /** The `flushedAt` the state files hold now (it trails lastDataFlush until the settling flush). */
  private writtenFlushedAt = 0;
  /** Which state file the next write goes to (they alternate, so a kill tears at most one). */
  private slot = 0;
  /** This process writes the state files (the boot until recovery is done, then the daemon). */
  private ownsState = true;
  /** The watcher on the disk is not working: the flush runs every tick instead of only after a write. */
  private blindFlush = false;
  private paused = false;
  private warned = false;
  private readonly projects = new Map<string, BoundProject>();
  private readonly trackedCache = new Map<string, boolean>();
  private readonly copyBack: CopyBackWatcher;

  constructor(
    private readonly settings: BuildDiskSettings,
    private readonly paths: DiskPaths = BUILD_DISK,
    private readonly substDrives: readonly { letter: string; target: string }[] = [],
  ) {
    this.copyBack = new CopyBackWatcher(
      (line) => log(line),
      (line) => warn(line),
      () => this.paused,
      async () => (await this.buildBusy()).length > 0,
    );
  }

  /** The build disk of this launch, or null when it is off here (setting off, dry run, not Windows). */
  static fromSession(): BuildDisk | null {
    if (!isWin || dryRun) return null;
    const settings = buildDiskSettings((session as { buildDisk?: unknown }).buildDisk);
    return settings ? new BuildDisk(settings, BUILD_DISK, session.substDrives ?? []) : null;
  }

  /** This launch has no build disk (setting off, or the PC did not map it): says so, replacing an older word. */
  static reportOff(): void {
    writeBuildDiskStatus({
      state: 'off',
      message: (session as { buildDisk?: unknown }).buildDisk
        ? 'Not used on this launch'
        : 'Off for this launch (the setting is off, or the PC did not map the disk)',
      sizeGb: 0,
      usedGb: 0,
      bound: 0,
    });
  }

  private get meta(): string {
    return path.join(this.paths.mount, '.builddisk');
  }
  private get stateFiles(): readonly [string, string] {
    return [path.join(this.meta, 'state.json'), path.join(this.meta, 'state.prev.json')];
  }
  private get bindsFile(): string {
    return path.join(this.meta, 'binds.json');
  }
  private get removedFile(): string {
    return path.join(this.meta, 'removed.json');
  }
  private get lockFile(): string {
    return path.join(this.meta, 'bind.lock');
  }
  /** Written when the boot's binds are done: until it exists nobody (the daemon's re-scan) binds, and builds wait. */
  get readyFile(): string {
    return path.join(this.meta, 'ready');
  }

  private async helper(args: readonly string[], timeout = HELPER_MS): Promise<Captured> {
    if (!this.exe) this.exe = await ensureCompiledAsync('builddisk');
    return capture(this.exe, args, timeout);
  }

  // ---- status ----

  private async report(state: 'ready' | 'preparing' | 'failed', message: string): Promise<void> {
    let sizeGb = 0;
    let usedGb = 0;
    try {
      sizeGb = (await fs.promises.stat(this.paths.image)).size / GIB;
      if (this.mounted) {
        const v = await fs.promises.statfs(this.paths.mount);
        usedGb = ((v.blocks - v.bfree) * v.bsize) / GIB;
      }
    } catch {
      /* the numbers are for the owner's information only */
    }
    writeBuildDiskStatus({
      state,
      message,
      sizeGb: Math.round(sizeGb * 10) / 10,
      usedGb: Math.round(usedGb * 10) / 10,
      bound: this.readBinds().length,
      ...(this.paused ? { paused: true } : {}),
    });
  }

  private readBinds(): BindRecord[] {
    return readValid(BindsSchema, this.bindsFile)?.binds ?? [];
  }

  // ---- the PC's drive ----

  /**
   * The PC's free space (the share reports its drive). Under minFreeGb + 10 GB: one notice. Under minFreeGb: nothing
   * grows (first copies, copy back) until there is room again; the status says why.
   */
  async checkSpace(): Promise<void> {
    if (!this.mounted) return;
    let freeGb: number;
    try {
      const v = await fs.promises.statfs(path.dirname(this.paths.image));
      freeGb = (v.bavail * v.bsize) / GIB;
    } catch {
      return; // cannot tell: change nothing
    }
    const min = this.settings.minFreeGb;
    const was = this.paused;
    if (freeGb < min) this.paused = true;
    else if (freeGb >= min + 2) this.paused = false; // a little room above the line, so it does not flap
    if (freeGb < min + WARN_EXTRA_GB && !this.warned) {
      this.warned = true;
      notice(
        "This PC's drive has " +
          Math.floor(freeGb) +
          ' GB free and the build disk file only grows. ' +
          (freeGb < min ? 'Copying to and from the disk is paused. ' : 'Below ' + min + ' GB it stops growing. ') +
          'Free space on the PC, or run "sandbox build-disk reset" after this sandbox.',
      );
    } else if (freeGb >= min + WARN_EXTRA_GB + 2) this.warned = false;
    if (was !== this.paused) {
      if (this.paused)
        warn('Build disk: paused, the PC drive has ' + Math.floor(freeGb) + ' GB free (limit ' + min + ' GB)');
      else log('Build disk: the PC drive has room again; copying goes on');
      const status = readBuildDiskStatus();
      await this.report(
        status?.state === 'failed' ? 'failed' : status?.state === 'preparing' ? 'preparing' : 'ready',
        this.paused
          ? "Paused: this PC's drive has " + Math.floor(freeGb) + ' GB free. Free space, or sandbox build-disk reset.'
          : (status?.message ?? 'Ready'),
      );
    }
  }

  // ---- boot: attach ----

  /**
   * Attaches (making the image when there is none), removes what an unclean end may have left wrong, and marks the disk
   * open. Returns false when the sandbox goes on without the disk (the reason is in the status and the log). A disk
   * that was dirty is attached but not repaired here: chkdsk and the recovery run in the background (`finishBoot`).
   */
  async attach(): Promise<boolean> {
    const { image, mount } = this.paths;
    await this.report('preparing', 'Attaching the build disk');
    for (let attempt = 1; ; attempt++) {
      const r = await this.helper(
        ['attach', image, mount, String(this.settings.maxGb), String(this.settings.minFreeGb)],
        ATTACH_MS,
      );
      const outcome = attachOutcome(r.code, attempt);
      if (outcome === 'ready') {
        const created = r.out.includes('"created":true');
        this.mounted = true;
        await this.beginRecovery(created);
        if (this.needsRecovery) await this.report('preparing', 'Cleaning the build disk after the last sandbox ended');
        log('Build disk: attached at ' + mount + (created ? ' (new)' : ''));
        if (this.remade) notice('The build disk was damaged and was made new; the next builds start from scratch.');
        await this.checkSpace();
        return true;
      }
      if (outcome === 'chkdsk') {
        // Attached and mounted, but dirty: the agent must not wait for chkdsk. It runs in the background first.
        this.mounted = true;
        this.needsRepair = true;
        await this.beginRecovery(false);
        await this.report('preparing', 'Checking the build disk before it is used');
        log('Build disk: it was not closed cleanly; it is checked in the background before anything is bound');
        return true;
      }
      if (outcome === 'retry') {
        // A slow volume (exit 9) is attached already: let go of it before trying again.
        if (r.code === 9) await this.helper(['detach', image, mount]).catch(() => undefined);
        await sleep(RETRY_PAUSE_MS);
        continue;
      }
      if (outcome === 'remake') {
        if (this.remade || !(await this.remakeNow()))
          return this.giveUp('The build disk was damaged and could not be made new: ' + r.out.trim(), 8);
        continue;
      }
      // Exits 2, 6 and 7 never got hold of the image: nothing to let go of.
      const touched = ![2, 6, 7].includes(r.code);
      if (r.code === 7) return this.giveUp('The build disk is in use on this PC; this sandbox runs without it.', 7);
      if (r.code === 9)
        return this.giveUp('The build disk was too slow to appear; it is kept and this sandbox runs without it.', 9);
      if (r.code === 6) return this.giveUp(r.out.trim() || 'Not enough free space on this PC for the build disk.', 6);
      return this.giveUp(
        'The build disk could not be used (' + (r.out.trim().slice(0, 150) || 'exit ' + r.code) + ').',
        touched ? r.code : 2,
      );
    }
  }

  private async giveUp(message: string, exitCode: number): Promise<boolean> {
    warn(message);
    // Attached but not usable: let go of the image file again (best effort; the file itself is never deleted here).
    // Exits that never touched the disk (2, 6, 7) skip this: it could only confuse the log.
    if (![2, 6, 7].includes(exitCode))
      await this.helper(['detach', this.paths.image, this.paths.mount]).catch(() => undefined);
    this.mounted = false;
    await this.report('failed', message);
    return false;
  }

  /** chkdsk on the mounted volume (5 minutes at most). Only "found errors it could not fix" is proven damage. */
  private async repair(): Promise<ChkdskResult> {
    log('Build disk: it was not closed cleanly; checking it (chkdsk)');
    const r = await capture(SYSTEM.chkdsk(), [this.paths.mount, '/f', '/x'], CHKDSK_MS);
    const result = chkdskResult(r.code);
    if (result !== 'fixed') return result;
    return (await this.helper(['dirty', this.paths.mount])).code === 0 ? 'fixed' : 'unknown';
  }

  /** Deletes the image (only `build.disk` in the mapped folder) after a detach, so the next attach makes a new one. */
  private async remakeNow(): Promise<boolean> {
    this.remade = true;
    this.mounted = false;
    this.needsRepair = false;
    this.needsRecovery = false;
    this.recoveryState = null;
    this.recorded = false;
    this.stopWatching();
    await this.helper(['detach', this.paths.image, this.paths.mount]).catch(() => undefined);
    try {
      if (path.basename(this.paths.image) !== 'build.disk' && process.env.AGENT_BUILD_DISK_TEST !== '1') return false;
      await fs.promises.rm(this.paths.image, { force: true });
      return !(await exists(this.paths.image));
    } catch (e) {
      warn('Build disk: could not delete the damaged image: ' + errMsg(e));
      return false;
    }
  }

  // ---- state and recovery ----

  /** The disk's own folder, with the leftovers of a killed sandbox cleared (a stale lock, the ready marker). */
  private async prepareMeta(): Promise<void> {
    await fs.promises.mkdir(this.meta, { recursive: true });
    // No process of an earlier sandbox is alive: its lock must not hold anyone up, whatever pid it had.
    await fs.promises.rm(this.lockFile, { force: true });
    await fs.promises.rm(this.readyFile, { force: true });
    // The bind records of an earlier sandbox are void: nothing is bound yet.
    writeJsonAtomic(this.bindsFile, { binds: [] });
    this.sweepTrash();
  }

  /** Folders an earlier sandbox put aside to delete: removed in the background, one per heavy-pool slot. */
  private sweepTrash(): void {
    const trash = path.join(this.meta, 'trash');
    void fs.promises.readdir(trash).then(
      (names) => {
        for (const name of names)
          void heavy
            .run(() => fs.promises.rm(path.join(trash, name), { recursive: true, force: true }))
            .catch((e: unknown) => warn('Build disk: could not delete a leftover folder: ' + errMsg(e)));
      },
      () => undefined, // no trash folder
    );
  }

  private async readState(): Promise<{ picked: DiskState | null; slot: number }> {
    const [a, b] = this.stateFiles;
    const first = readValid(StateSchema, a);
    const second = readValid(StateSchema, b);
    const picked = pickState(first, second);
    // The next write goes to the copy that is not the picked one (a torn copy is overwritten first).
    return { picked, slot: picked && picked === first ? 1 : 0 };
  }

  /** Writes a state copy; a failed write is only a warning (the other copy and the margin still protect). */
  private async writeState(state: DiskState): Promise<void> {
    const file = this.stateFiles[this.slot];
    this.slot = 1 - this.slot;
    try {
      await writeJsonAtomicAsync(file, state);
    } catch (e) {
      warn('Build disk: could not write its state: ' + errMsg(e));
    }
  }

  /**
   * What the boot does about an earlier sandbox, without touching the files: reads the state records and decides
   * whether the recovery walk is needed. A clean disk (or a new one) is marked open at once; an unclean one is only
   * marked `needsRecovery`: the walk over every file can take a minute, so it runs in the background (`runRecovery`)
   * and nothing is bound on this disk until it is done. The old record stays as it was until then.
   */
  private async beginRecovery(created: boolean): Promise<void> {
    this.attachedAt = Date.now();
    const metaStat = created ? null : await fs.promises.stat(this.meta).catch(() => null);
    await this.prepareMeta();
    const { picked, slot } = await this.readState();
    this.slot = slot;
    const state = created ? null : effectiveState(picked, metaStat?.mtimeMs ?? null);
    if (!created && !state) log('Build disk: no record of an earlier sandbox was found, so nothing was removed');
    if (state && !state.clean) {
      if (!picked) log('Build disk: its state record was unreadable; judging by when it was last used');
      this.recoveryState = state;
      this.needsRecovery = true;
      return;
    }
    await this.recordOpen();
  }

  /** Starts the new state record (this boot's time) and saves it with a flush. */
  private async recordOpen(): Promise<void> {
    // Everything now on the disk was read (and the rest removed): the new record starts here, and this flush saves it.
    this.lastDataFlush = this.attachedAt;
    this.writtenFlushedAt = this.attachedAt;
    this.recorded = true;
    await this.writeState({ clean: false, flushedAt: this.attachedAt });
    await this.helper(['flush', this.paths.mount]).catch(() => undefined);
  }

  /**
   * Recovery after an unclean end (background): removes the files whose times say they may not have reached the disk,
   * only ones older than this boot. When more than half of a big disk would go, 'remake' says to start a fresh one.
   */
  private async runRecovery(): Promise<'ok' | 'remake'> {
    const state = this.recoveryState;
    if (state) {
      const files = await walkTimes(this.paths.mount);
      const bad = suspects(files, state, this.attachedAt);
      if (remakeInstead(bad.length, files.length)) return 'remake';
      const removed = await removeFiles(bad);
      await this.noteRemoved(bad);
      if (removed)
        notice(
          'The last sandbox ended without closing the build disk; ' +
            removed +
            ' recent build files were removed and will be rebuilt.',
        );
    }
    this.recoveryState = null;
    await this.recordOpen();
    return 'ok';
  }

  /** Remembers which project folders lost files, so the checked-in Binaries among them are put back at the bind. */
  private async noteRemoved(files: readonly string[]): Promise<void> {
    const prefix = path.join(this.paths.mount, 'p') + path.sep;
    const dirs = new Set<string>();
    for (const f of files)
      if (f.toLowerCase().startsWith(prefix.toLowerCase()))
        dirs.add(f.slice(0, f.indexOf(path.sep, prefix.length)).toLowerCase());
    if (dirs.size) writeJsonAtomic(this.removedFile, { dirs: [...dirs] });
  }

  /** Flushes the volume when something was written (or the state record still trails); never two at once. */
  async flush(force = false): Promise<void> {
    if (this.flushing || !this.mounted) return;
    const settle = this.ownsState && this.recorded && this.writtenFlushedAt !== this.lastDataFlush;
    if (!force && !this.dirty && !settle) return;
    this.flushing = true;
    const began = Date.now();
    const hadData = this.dirty || force;
    this.dirty = false;
    try {
      // The record of the previous flush goes in first, so THIS flush saves it: a kill never leaves a record that
      // claims more than the disk holds. It trails by one flush; the settling flush after a burst catches it up.
      if (this.ownsState && this.recorded) await this.writeState({ clean: false, flushedAt: this.lastDataFlush });
      const r = await this.helper(['flush', this.paths.mount]);
      if (r.code === 0) {
        if (this.ownsState && this.recorded) this.writtenFlushedAt = this.lastDataFlush;
        if (hadData) this.lastDataFlush = began;
      } else {
        this.dirty = true;
        warn('Build disk: flush failed (' + r.out.trim().slice(0, 150) + ')');
      }
    } finally {
      this.flushing = false;
    }
  }

  // ---- binding ----

  /** Another process (the boot or the daemon) may be binding: one at a time. */
  private async lock(waitMs: number): Promise<(() => void) | null> {
    const until = Date.now() + waitMs;
    for (;;) {
      const release = acquireFileLock(this.lockFile, { waitMs: 0, staleMs: BIND_LOCK_STALE_MS });
      if (release) return release;
      if (Date.now() >= until) return null;
      await sleep(1000);
    }
  }

  /** Whether the folder holds git-tracked files, or this cannot be told (fail closed). Asked once per folder. */
  private async tracked(root: string, rel: string): Promise<boolean> {
    const folder = path.join(root, rel).toLowerCase();
    if (!this.trackedCache.has(folder)) await this.prefetchTracked(root, [rel]);
    return this.trackedCache.get(folder) ?? true;
  }

  /** One git call per repository answers every folder at once (and the answer is kept while its index is unchanged). */
  private async prefetchTracked(root: string, rels: readonly string[]): Promise<void> {
    const todo = rels.filter((rel) => !this.trackedCache.has(path.join(root, rel).toLowerCase()));
    if (!todo.length) return;
    const git = path.join(tool('git'), 'cmd', 'git.exe');
    const failClosed = !(await exists(git));
    const answers = failClosed
      ? new Map<string, boolean>()
      : await trackedFolders(git, root, todo, path.join(this.meta, 'tracked.json'));
    for (const rel of todo) this.trackedCache.set(path.join(root, rel).toLowerCase(), answers.get(rel) ?? true);
  }

  /** Folders wait for a running build to end: the daemon looks again every tick. */
  private waiting = false;
  private busyAt = 0;
  private busyNow: string[] = [];

  /** The build programs running now (one process list, kept 3 s); an unreadable list counts as a build. */
  async buildBusy(): Promise<string[]> {
    if (Date.now() - this.busyAt < 3000) return this.busyNow;
    const r = await capture(SYSTEM.tasklist(), ['/NH', '/FO', 'CSV'], 20_000);
    // Fail closed: "cannot tell" is "a build may be running" (the next tick looks again).
    const found = r.code === 0 ? buildProcesses(r.out) : ['tasklist unavailable'];
    // A dotnet.exe may be UnrealBuildTool (UE 5.x) or a build, or an idle language server: its command line says. One
    // CIM query, only when a dotnet process exists. A query that fails counts as a build (fail closed).
    if (r.code === 0 && hasDotnet(r.out)) {
      const q = await capture(SYSTEM.powershell(), scriptArgs('get-dotnet-commands.ps1'), 30_000);
      if (q.code !== 0) found.push('dotnet (command line unreadable)');
      else found.push(...new Set(dotnetBuilds(q.out)));
    }
    this.busyNow = found;
    this.busyAt = Date.now();
    return this.busyNow;
  }

  /** Whether the folder or one of its first entries was written in the last 60 s. */
  private async writtenRecently(folder: string, entries: readonly DirEntry[]): Promise<boolean> {
    const names = [folder, ...entries.slice(0, 200).map((e) => path.join(folder, e.name))];
    const stats = await Promise.all(names.map((n) => fs.promises.stat(n).catch(() => null)));
    return writtenRecently(newestMtimeMs(stats.filter((s): s is fs.Stats => s !== null)), Date.now());
  }

  /** Copies a folder of the share to the disk (heavy pool); `onlyMissing` adds what the disk lacks, changes nothing. */
  private async seed(from: string, to: string, mode: 'all' | 'missing' | 'newer'): Promise<boolean> {
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    const args = [from, to, '/E', '/XJ', '/R:1', '/W:1', '/MT:8', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'];
    if (mode === 'missing') args.push('/XC', '/XN', '/XO');
    if (mode === 'newer') args.push('/XO');
    const code = await heavy.run(() => spawnAsync(SYSTEM.robocopy(), args, { lowPriority: true }));
    return !robocopyFailed(code);
  }

  /** A leftover or failed copy folder goes aside at once (a rename) and is deleted in the background. */
  private async trash(folder: string): Promise<void> {
    const st = await fs.promises.lstat(folder).catch(() => null);
    if (!st) return;
    if (!st.isDirectory()) {
      await fs.promises.rm(folder, { force: true });
      return;
    }
    const dumped = path.join(this.meta, 'trash', crypto.randomBytes(6).toString('hex'));
    await fs.promises.mkdir(path.dirname(dumped), { recursive: true });
    await fs.promises.rename(folder, dumped);
    void heavy
      .run(() => fs.promises.rm(dumped, { recursive: true, force: true }))
      .catch((e: unknown) => warn('Build disk: could not delete a leftover folder: ' + errMsg(e)));
  }

  /**
   * Makes one folder show the disk. Returns the record; null when it stays on the share (the reason is logged); 'later'
   * when it needs a first copy and `copy` is false, or the PC's drive is too full to grow the disk.
   */
  private async bindFolder(
    root: string,
    folder: OutputFolder,
    project: string,
    copy: boolean,
  ): Promise<BindRecord | null | 'later'> {
    const share = path.join(root, folder.rel);
    const target = diskFolder(this.paths.mount, root, folder.rel);
    if (await this.tracked(root, folder.rel)) {
      log(
        'Build disk: ' +
          project +
          '\\' +
          folder.rel +
          ' stays on the project folder (git tracks files in it, or git could not say)',
      );
      return null;
    }
    const shareEntries = await listDir(share);
    const hasContent = (shareEntries?.length ?? 0) > 0;
    // A folder written in the last 60 s may have a build between two programs: it waits (one stat per entry, capped).
    if (hasContent && !(await exists(target)) && (await this.writtenRecently(share, shareEntries ?? [])))
      return 'later';
    let copied = false;
    if (!(await exists(target))) {
      if (hasContent) {
        if (!copy || this.paused) return 'later';
        const bytes = await folderBytes(share);
        const v = await fs.promises.statfs(this.paths.mount);
        if (bytes > v.bavail * v.bsize - KEEP_FREE_BYTES) {
          warn(
            'Build disk: ' +
              project +
              '\\' +
              folder.rel +
              ' is too big to copy to the disk now; it stays on the project folder',
          );
          return null;
        }
        const work = target + '.copying';
        await this.trash(work);
        if (!(await this.seed(share, work, 'all'))) {
          warn(
            'Build disk: copying ' +
              project +
              '\\' +
              folder.rel +
              ' to the disk failed; it stays on the project folder',
          );
          await this.trash(work);
          return null;
        }
        await fs.promises.rename(work, target);
        // The copy must be on the disk before a kill can make it look recent (and be removed).
        await this.flush(true);
        copied = true;
      } else await fs.promises.mkdir(target, { recursive: true });
    } else if (folder.kind === 'binaries' && hasContent && (await this.wasRemoved(target))) {
      // The recovery took checked-in files out of this Binaries folder: put back what the disk lacks.
      if (await this.seed(share, target, 'missing')) await this.flush(true);
    }
    let back: string | undefined;
    if ((folder.kind === 'binaries' && this.settings.copyBinaries) || copied) {
      const r = await this.helper(['backing', share]);
      const line = r.out.trim();
      if (r.code === 0 && line.startsWith('\\\\?\\GLOBALROOT\\Device\\vmsmb\\') && !line.includes('..')) back = line;
      else if (folder.kind === 'binaries' && this.settings.copyBinaries)
        log(
          'Build disk: no copy back for ' +
            project +
            '\\' +
            folder.rel +
            ' (the project folder is not a shared folder)',
        );
    }
    const bound = await this.helper(['bind', share, target]);
    if (bound.code !== 0) {
      warn('Build disk: ' + share + ' could not be redirected: ' + bound.out.trim().slice(0, 150));
      return null;
    }
    // What the share got while it was being copied (a build that started early) replaces the torn snapshot.
    if (copied && back) {
      if (!(await this.seed(back, target, 'newer')))
        log('Build disk: the catch-up copy of ' + folder.rel + ' did not finish');
    }
    return {
      root: share,
      target,
      ...(back && folder.kind === 'binaries' && this.settings.copyBinaries ? { back } : {}),
    };
  }

  private async wasRemoved(target: string): Promise<boolean> {
    const dirs = readValid(RemovedSchema, this.removedFile)?.dirs ?? [];
    const lower = target.toLowerCase();
    return dirs.some((d) => lower.startsWith(d + path.sep));
  }

  /** Binds this project's output folders (at boot, and when one joins). `copy`: first copies may run now. */
  async bindProject(project: BoundProject, copy = true): Promise<BindResult> {
    if (!this.mounted || this.needsRepair || this.needsRecovery) return { bound: 0, pending: 0 };
    const root = realPath(project.workspace, this.substDrives);
    this.projects.set(project.name.toLowerCase(), { name: project.name, workspace: root });
    const release = await this.lock(60_000);
    if (!release) {
      warn('Build disk: another bind is running; ' + project.name + ' is checked again later');
      await this.report(
        'preparing',
        'Not bound yet: another bind is running; ' + project.name + ' is tried again later',
      );
      return { bound: 0, pending: 1 };
    }
    let count = 0;
    let pending = 0;
    const ready = await exists(this.readyFile);
    try {
      if (!ready) await this.report('preparing', 'Moving build folders of ' + project.name + ' to the disk');
      const known = new Set(this.readBinds().map((b) => b.root.toLowerCase()));
      const folders = (await outputFolders(root, listDir, this.settings.folders)).filter(
        (f) => !known.has(path.join(root, f.rel).toLowerCase()),
      );
      await this.prefetchTracked(
        root,
        folders.map((f) => f.rel),
      );
      // Never move a folder under a running build: the build would write half its files to the share and half to the
      // disk. It waits (the daemon looks again) until no build program runs.
      const busy = copy && folders.length ? await this.buildBusy() : [];
      if (busy.length) log('Build disk: waiting for the build to end (' + busy.join(', ') + ') before moving folders');
      for (const folder of folders) {
        if (busy.length) {
          pending++;
          continue;
        }
        try {
          const record = await this.bindFolder(root, folder, project.name, copy);
          if (record === 'later') pending++;
          else if (record) {
            writeJsonAtomic(this.bindsFile, { binds: [...this.readBinds(), record] });
            count++;
          }
        } catch (e) {
          warn('Build disk: ' + project.name + '\\' + folder.rel + ' failed: ' + errMsg(e));
        }
      }
    } finally {
      release();
      const text = count ? count + ' folders of ' + project.name + ' on the disk' : 'Working';
      if (!ready) await this.report('preparing', text);
      else if (count || pending)
        await this.report('ready', pending ? 'Ready; ' + pending + ' folders wait for the build to end' : 'Ready');
    }
    if (count) log('Build disk: ' + count + ' build folders of ' + project.name + ' now live on the disk');
    return { bound: count, pending };
  }

  /**
   * The boot's fast bind (before the first session can build): folders that need no copy. Nothing happens on a disk
   * that still has to be checked; its folders are bound by `finishBoot`.
   */
  async bindFast(project: BoundProject): Promise<void> {
    if (!this.mounted) return;
    await this.bindProject(project, false);
  }

  /** The boot's background half: chkdsk and recovery of a dirty disk, first copies, and then the disk is `ready`. */
  async finishBoot(project: BoundProject): Promise<void> {
    if (!this.mounted) return;
    if (this.needsRepair && !(await this.finishRepair())) return;
    if (this.needsRecovery) {
      await this.report('preparing', 'Cleaning the build disk after the last sandbox ended');
      if (!(await this.finishRecovery())) return;
    }
    this.waiting = (await this.bindProject(project, true)).pending > 0;
    this.projects.set(project.name.toLowerCase(), {
      name: project.name,
      workspace: realPath(project.workspace, this.substDrives),
    });
    await this.clearRemoved();
    await this.flush(true);
    // From here the daemon (another process) owns the state record: two writers could overwrite each other's copy.
    this.ownsState = false;
    await fs.promises.writeFile(this.readyFile, new Date().toISOString());
    const n = this.readBinds().length;
    await this.report(
      'ready',
      this.waiting
        ? 'Ready; some folders wait for the build to end'
        : n
          ? 'Ready'
          : 'Ready; no build folders to move yet',
    );
  }

  private async finishRepair(): Promise<boolean> {
    const result = await this.repair();
    if (result === 'damaged' && !this.remade) {
      if (await this.remakeNow()) {
        this.needsRepair = false;
        const again = await this.attach();
        this.mounted = again;
        return again;
      }
    }
    if (result === 'fixed') {
      this.needsRepair = false;
      return true;
    }
    return this.fail(
      result === 'damaged'
        ? 'The build disk was damaged and could not be made new.'
        : 'The build disk could not be checked; this sandbox runs without it.',
    );
  }

  /** The background walk of an unclean end; a disk that would lose most of its files is made new instead. */
  private async finishRecovery(): Promise<boolean> {
    if ((await this.runRecovery()) === 'remake') {
      if (this.remade || !(await this.remakeNow())) return this.fail('The build disk could not be made new.');
      this.mounted = await this.attach();
      return this.mounted;
    }
    this.needsRecovery = false;
    return true;
  }

  private async fail(message: string): Promise<false> {
    this.needsRepair = false;
    await this.giveUp(message, 0);
    return false;
  }

  private async clearRemoved(): Promise<void> {
    await fs.promises.rm(this.removedFile, { force: true });
  }

  /** Looks again at every project this process knows (a new plugin folder, a Saved folder that appeared). */
  async rescan(): Promise<void> {
    for (const p of [...this.projects.values()]) await this.bindProject(p);
  }

  // ---- daemon ----

  /** Waits until the boot says the disk is ready (the daemon never binds before then). False: it never came. */
  async whenReady(limitMs = 20 * 60_000): Promise<boolean> {
    const until = Date.now() + limitMs;
    while (Date.now() < until) {
      if (await exists(this.readyFile)) return true;
      if (readBuildDiskStatus()?.state === 'failed') return false;
      await sleep(3000);
    }
    return false;
  }

  /** The daemon's side: takes over an attached disk, flushes it when something changed and copies Binaries back. */
  async adopt(primary: BoundProject): Promise<boolean> {
    if (!buildDiskMounted(readBuildDiskStatus()) || !(await exists(this.meta))) return false;
    this.mounted = true;
    this.projects.set(primary.name.toLowerCase(), {
      name: primary.name,
      workspace: realPath(primary.workspace, this.substDrives),
    });
    // The boot writes the state record until the disk is ready; then this process takes it over (see takeOver).
    this.ownsState = false;
    this.waiting = true;
    this.dirty = true;
    this.watchWrites();
    this.flushTimer = setInterval(
      () => void this.tick().catch((e: unknown) => warn('Build disk: ' + errMsg(e))),
      FLUSH_EVERY_MS,
    );
    this.flushTimer.unref();
    this.syncCopyBack();
    return true;
  }

  /** One watcher on the disk sets the "something was written" flag: an idle disk costs no helper start. */
  private watchWrites(): void {
    try {
      this.watcher = fs.watch(this.paths.mount, { recursive: true }, (_event, name) => {
        if (name && /^\.builddisk([\\/]|$)/i.test(String(name))) return; // our own record
        this.dirty = true;
      });
      this.watcher.on('error', () => {
        this.dirty = true; // blind: flush every tick again
        this.watcher?.close();
        this.watcher = null;
        this.blindFlush = true;
      });
      this.watcher.unref();
    } catch (e) {
      warn('Build disk: not watching for writes (' + errMsg(e) + '); it is flushed every 30 s');
      this.blindFlush = true;
    }
  }

  private stopWatching(): void {
    this.watcher?.close();
    this.watcher = null;
  }

  /** The boot is done with the state record (the ready marker exists): the daemon continues it from there. */
  private async takeOver(): Promise<void> {
    if (this.ownsState || !(await exists(this.readyFile))) return;
    const { picked, slot } = await this.readState();
    this.slot = slot;
    this.lastDataFlush = picked?.flushedAt ?? Date.now();
    this.writtenFlushedAt = this.lastDataFlush;
    this.recorded = true;
    this.ownsState = true;
    this.dirty = true;
  }

  private async tick(): Promise<void> {
    await this.takeOver();
    // Folders that waited for a build (or the boot's first pass) are moved as soon as no build runs.
    if (this.waiting && this.ownsState) {
      this.waiting = false;
      const results = [];
      for (const p of [...this.projects.values()]) results.push(await this.bindProject(p));
      this.waiting = results.some((r) => r.pending > 0);
    }
    await this.checkSpace();
    if (this.blindFlush) this.dirty = true;
    await this.flush();
    this.syncCopyBack();
    // Only when a watcher broke: a pass without waiting for a change.
    if (this.copyBack.needsPolling) this.copyBack.runAll();
  }

  /** Watches the Binaries folders of every bind that has a copy-back path. */
  syncCopyBack(): void {
    if (!this.settings.copyBinaries) return;
    this.copyBack.sync(
      this.readBinds()
        .filter((b) => b.back)
        .map((b) => ({
          name: path.basename(path.dirname(b.root)) + '\\' + path.basename(b.root),
          from: b.target,
          to: b.back!,
        })),
    );
  }

  /** A session or a project started: bind what is new (never before the boot's binds are done). */
  async sessionStarted(): Promise<void> {
    if (!this.mounted || !(await exists(this.readyFile))) return;
    await this.rescan();
    this.syncCopyBack();
  }

  /** A session ended: what it built reaches the disk and, once quiet, the project folder. */
  async sessionEnded(): Promise<void> {
    if (!this.mounted) return;
    await this.flush();
    this.copyBack.runAll();
  }

  /** Shutdown: the last copy back, unbind every folder, flush, mark the disk clean, detach. */
  async release(): Promise<void> {
    if (!this.mounted) return;
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.stopWatching();
    await this.copyBack.finish(4000);
    let allUnbound = true;
    for (const b of this.readBinds()) if ((await this.helper(['unbind', b.root])).code !== 0) allUnbound = false;
    // "Clean" only when nothing can still be writing: the record goes in before the final flush, which saves it.
    if (allUnbound && this.ownsState) {
      await this.writeState({ clean: true, flushedAt: Date.now() });
      await this.helper(['flush', this.paths.mount]).catch(() => undefined); // saves the record just written
    } else await this.flush(true);
    const r = await this.helper(['detach', this.paths.image, this.paths.mount], 30_000);
    if (r.code === 0) this.mounted = false;
    else warn('Build disk: detach failed (' + r.out.trim().slice(0, 150) + ')');
  }
}
