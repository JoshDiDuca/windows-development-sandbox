// The build disk in the sandbox (docs/design/build-disk-2026-12.md): attach and mount the image the PC keeps, remove
// what
// an unclean end may have left wrong, show each project's build-output folders from the disk in place, keep the disk
// flushed, copy finished Binaries back to the project folder, and close the disk at shutdown. The boot attaches and
// binds; the daemon (another process) flushes, re-scans, copies back and releases: everything they share is on the disk
// (state.json, binds.json) or in run\build-disk.json. All work is asynchronous and takes pools only at the leaf.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { z } from 'zod';
import { acquireFileLock } from '../../shared/io/file-lock.js';
import { readValid, writeJsonAtomic } from '../../shared/io/json.js';
import { safeRemove } from '../../shared/io/safe-remove.js';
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
import { attachOutcome, StateSchema, suspects, type FileTimes } from './recover.js';
import { buildDiskMounted, readBuildDiskStatus, writeBuildDiskStatus } from './status.js';
import { hasTrackedFiles } from './git-tracked.js';
import { CopyBackWatcher } from './copy-back-watcher.js';

const GIB = 1024 ** 3;
const HELPER_MS = 60_000;
const ATTACH_MS = 120_000;
const CHKDSK_MS = 5 * 60_000;
const RETRY_PAUSE_MS = 2000;
/** The volume's free space a first copy must leave alone. */
const KEEP_FREE_BYTES = 10 * GIB;
const MAX_WALK = 3_000_000;
const SIZE_WALK = 300_000;
const FLUSH_EVERY_MS = 30_000;
const BIND_LOCK_STALE_MS = 6 * 3600_000;

const BindRecordSchema = z.object({ root: z.string(), target: z.string(), back: z.string().optional() });
const BindsSchema = z.object({ binds: z.array(BindRecordSchema).max(2000) });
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
    for (let i = 0; i < regular.length; i += 64) {
      const batch = await Promise.all(
        regular.slice(i, i + 64).map(async (e) => {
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

export interface BoundProject {
  readonly name: string;
  readonly workspace: string;
}

export class BuildDisk {
  private mounted = false;
  private exe = '';
  private remade = false;
  private recovered = 0;
  private flushing = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private readonly projects = new Map<string, BoundProject>();
  private readonly copyBack = new CopyBackWatcher(
    (line) => log(line),
    (line) => warn(line),
  );
  private ticks = 0;

  constructor(
    private readonly settings: BuildDiskSettings,
    private readonly paths: DiskPaths = BUILD_DISK,
    private readonly substDrives: readonly { letter: string; target: string }[] = [],
  ) {}

  /** The build disk of this launch, or null when it is off here (setting off, dry run, not Windows). */
  static fromSession(): BuildDisk | null {
    if (!isWin || dryRun) return null;
    const settings = buildDiskSettings((session as { buildDisk?: unknown }).buildDisk);
    return settings ? new BuildDisk(settings, BUILD_DISK, session.substDrives ?? []) : null;
  }

  private get meta(): string {
    return path.join(this.paths.mount, '.builddisk');
  }
  private get stateFile(): string {
    return path.join(this.meta, 'state.json');
  }
  private get bindsFile(): string {
    return path.join(this.meta, 'binds.json');
  }
  private get lockFile(): string {
    return path.join(this.meta, 'bind.lock');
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
    });
  }

  private readBinds(): BindRecord[] {
    return readValid(BindsSchema, this.bindsFile)?.binds ?? [];
  }

  // ---- boot: attach ----

  /**
   * Attaches (making the image when there is none), removes what an unclean end may have left wrong, and marks the disk
   * open. Returns false when the sandbox goes on without the disk (the reason is in the status and the log).
   */
  async attach(): Promise<boolean> {
    const { image, mount } = this.paths;
    await this.report('preparing', 'Attaching the build disk');
    let created = false;
    for (let attempt = 1; ; attempt++) {
      const r = await this.helper(
        ['attach', image, mount, String(this.settings.maxGb), String(this.settings.minFreeGb)],
        ATTACH_MS,
      );
      let fixed: boolean | null = null;
      if (r.code === 5) fixed = await this.repair();
      const outcome = attachOutcome(r.code, attempt, fixed);
      if (outcome === 'ready') {
        created = r.out.includes('"created":true');
        break;
      }
      if (outcome === 'retry') {
        await sleep(RETRY_PAUSE_MS);
        continue;
      }
      if (outcome === 'remake' && !this.remade) {
        this.remade = true;
        if (await this.remake()) continue;
        return this.giveUp('The build disk was damaged and could not be made new: ' + r.out.trim());
      }
      if (r.code === 7) return this.giveUp('The build disk is in use on this PC; this sandbox runs without it.');
      if (r.code === 6) return this.giveUp(r.out.trim() || 'Not enough free space on this PC for the build disk.');
      return this.giveUp(
        'The build disk could not be used (' + (r.out.trim().slice(0, 150) || 'exit ' + r.code) + ').',
      );
    }
    this.mounted = true;
    await this.recover(created);
    log('Build disk: attached at ' + mount + (created ? ' (new)' : ''));
    if (this.remade) notice('The build disk was damaged and was made new; the next builds start from scratch.');
    return true;
  }

  private async giveUp(message: string): Promise<boolean> {
    warn(message);
    // Attached but not usable: let go of the image file again (best effort; the file itself is never deleted here).
    await this.helper(['detach', this.paths.image, this.paths.mount]).catch(() => undefined);
    await this.report('failed', message);
    return false;
  }

  /** chkdsk on the mounted volume (5 minutes at most); true when the volume is clean afterwards. */
  private async repair(): Promise<boolean> {
    log('Build disk: it was not closed cleanly; checking it (chkdsk)');
    const r = await capture(SYSTEM.chkdsk(), [this.paths.mount, '/f', '/x'], CHKDSK_MS);
    if (r.code < 0 || r.code > 1) return false;
    return (await this.helper(['dirty', this.paths.mount])).code === 0;
  }

  /** Deletes the image (only `build.disk` in the mapped folder) after a detach, so the next attach makes a new one. */
  private async remake(): Promise<boolean> {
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

  /** Recovery after an unclean end, then the disk is marked open. */
  private async recover(created: boolean): Promise<void> {
    fs.mkdirSync(this.meta, { recursive: true });
    if (!created) {
      const state = readValid(StateSchema, this.stateFile);
      const bad = state?.clean ? [] : suspects(await walkTimes(this.paths.mount), state);
      for (const file of bad) await fs.promises.rm(file, { force: true });
      this.recovered = bad.length;
      if (bad.length)
        notice(
          'The last sandbox ended without closing the build disk; ' +
            bad.length +
            ' recent build files were removed and will be rebuilt.',
        );
    }
    writeJsonAtomic(this.bindsFile, { binds: [] });
    await this.flush();
  }

  /** Flushes the volume, then records when that flush began; never two at once. */
  async flush(): Promise<void> {
    if (this.flushing || !this.mounted) return;
    this.flushing = true;
    const began = Date.now();
    try {
      const r = await this.helper(['flush', this.paths.mount]);
      if (r.code === 0) writeJsonAtomic(this.stateFile, { clean: false, flushedAt: began });
      else warn('Build disk: flush failed (' + r.out.trim().slice(0, 150) + ')');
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

  /** Whether the folder holds git-tracked files, or this cannot be told (fail closed). */
  private async tracked(root: string, rel: string): Promise<boolean> {
    const git = path.join(tool('git'), 'cmd', 'git.exe');
    const folder = path.join(root, rel);
    if (!(await exists(git)) || !(await exists(path.dirname(folder)))) return true;
    return hasTrackedFiles(git, folder);
  }

  /** Copies a folder of the share to the disk (heavy pool); `onlyMissing` adds what the disk lacks, changes nothing. */
  private async seed(from: string, to: string, onlyMissing: boolean): Promise<boolean> {
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    const args = [from, to, '/E', '/XJ', '/R:1', '/W:1', '/MT:8', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'];
    if (onlyMissing) args.push('/XC', '/XN', '/XO');
    const code = await heavy.run(() => spawnAsync(SYSTEM.robocopy(), args, { lowPriority: true }));
    return !robocopyFailed(code);
  }

  /** Makes one folder show the disk. Returns the record, or null when it stays on the share (the reason is logged). */
  private async bindFolder(root: string, folder: OutputFolder, project: string): Promise<BindRecord | null> {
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
    if (!(await exists(target))) {
      if (hasContent) {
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
        safeRemove(work, this.paths.mount);
        if (!(await this.seed(share, work, false))) {
          warn(
            'Build disk: copying ' +
              project +
              '\\' +
              folder.rel +
              ' to the disk failed; it stays on the project folder',
          );
          safeRemove(work, this.paths.mount);
          return null;
        }
        await fs.promises.rename(work, target);
        // The copy must be on the disk before a kill can make it look recent (and be removed).
        await this.flush();
      } else await fs.promises.mkdir(target, { recursive: true });
    } else if (this.recovered > 0 && hasContent) {
      // The recovery may have taken checked-in files out of this folder: put back what the disk lacks.
      if (await this.seed(share, target, true)) await this.flush();
    }
    let back: string | undefined;
    if (folder.kind === 'binaries' && this.settings.copyBinaries) {
      const r = await this.helper(['backing', share]);
      const line = r.out.trim();
      if (r.code === 0 && line.startsWith('\\\\?\\GLOBALROOT\\Device\\vmsmb\\') && !line.includes('..')) back = line;
      else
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
    return { root: share, target, ...(back ? { back } : {}) };
  }

  /** Binds this project's output folders (at boot, and when one joins). Returns how many folders it bound now. */
  async bindProject(project: BoundProject): Promise<number> {
    if (!this.mounted) return 0;
    const root = realPath(project.workspace, this.substDrives);
    this.projects.set(project.name.toLowerCase(), { name: project.name, workspace: root });
    const release = await this.lock(60_000);
    if (!release) {
      warn('Build disk: another bind is running; ' + project.name + ' is checked again later');
      return 0;
    }
    let count = 0;
    try {
      await this.report('preparing', 'Moving build folders of ' + project.name + ' to the disk');
      const known = new Set(this.readBinds().map((b) => b.root.toLowerCase()));
      for (const folder of await outputFolders(root, listDir, this.settings.folders)) {
        if (known.has(path.join(root, folder.rel).toLowerCase())) continue;
        try {
          const record = await this.bindFolder(root, folder, project.name);
          if (!record) continue;
          writeJsonAtomic(this.bindsFile, { binds: [...this.readBinds(), record] });
          count++;
        } catch (e) {
          warn('Build disk: ' + project.name + '\\' + folder.rel + ' failed: ' + errMsg(e));
        }
      }
    } finally {
      release();
      await this.report('ready', count ? 'Ready: ' + count + ' folders of ' + project.name + ' on the disk' : 'Ready');
    }
    if (count) log('Build disk: ' + count + ' build folders of ' + project.name + ' now live on the disk');
    return count;
  }

  /** Looks again at every project this process knows (a new plugin folder, a Saved folder that appeared). */
  async rescan(): Promise<void> {
    for (const p of [...this.projects.values()]) await this.bindProject(p);
  }

  // ---- daemon ----

  /** The daemon's side: takes over an attached disk, flushes it every 30 s and copies Binaries back. */
  async adopt(primary: BoundProject): Promise<boolean> {
    if (!buildDiskMounted(readBuildDiskStatus()) || !(await exists(this.stateFile))) return false;
    this.mounted = true;
    this.projects.set(primary.name.toLowerCase(), {
      name: primary.name,
      workspace: realPath(primary.workspace, this.substDrives),
    });
    this.flushTimer = setInterval(
      () => void this.tick().catch((e: unknown) => warn('Build disk: ' + errMsg(e))),
      FLUSH_EVERY_MS,
    );
    this.flushTimer.unref();
    this.syncCopyBack();
    return true;
  }

  private async tick(): Promise<void> {
    await this.flush();
    this.syncCopyBack();
    // Now and then a pass without waiting for a change (a missed event, a file that was busy).
    if (++this.ticks % 10 === 0) this.copyBack.runAll();
  }

  /** Watches the Binaries folders of every bind that has a copy-back path. */
  syncCopyBack(): void {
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

  /** A session or a project started: bind what is new. */
  async sessionStarted(): Promise<void> {
    if (!this.mounted) return;
    await this.rescan();
    this.syncCopyBack();
  }

  /** A session ended: what it built reaches the disk and the project folder. */
  async sessionEnded(): Promise<void> {
    if (!this.mounted) return;
    await this.flush();
    this.copyBack.runAll();
  }

  /** Shutdown: the last copy back, unbind every folder, flush, mark the disk clean, detach. */
  async release(): Promise<void> {
    if (!this.mounted) return;
    if (this.flushTimer) clearInterval(this.flushTimer);
    await this.copyBack.finish(4000);
    for (const b of this.readBinds()) await this.helper(['unbind', b.root]);
    await this.flush();
    writeJsonAtomic(this.stateFile, { clean: true, flushedAt: Date.now() });
    const r = await this.helper(['detach', this.paths.image, this.paths.mount], 30_000);
    if (r.code === 0) this.mounted = false;
    else warn('Build disk: detach failed (' + r.out.trim().slice(0, 150) + ')');
  }
}
