// The daemon's side of the build disk (builddisk/build-disk.ts): takes over the disk the boot attached, and is what the
// sessions, joined projects and the shutdown tell. Every hook is a no-op when the build disk is off or not attached.
import { BuildDisk } from '../builddisk/build-disk.js';
import { unbindLocalBinds } from '../builddisk/local-binds.js';
import { primaryProject } from '../boot/project-status.js';
import { workspace } from '../runtime/session.js';
import { warn } from '../runtime/log.js';
import { errMsg } from '../../core/util/errors.js';

let adopted: Promise<BuildDisk | null> = Promise.resolve(null);

/** At the daemon's start: adopts the attached disk (flush timer, copy back). */
export function startBuildDisk(): void {
  adopted = (async () => {
    const disk = BuildDisk.fromSession();
    return disk && (await disk.adopt({ name: primaryProject(), workspace })) ? disk : null;
  })().catch((e: unknown) => {
    warn('Build disk: not taken over: ' + errMsg(e));
    return null;
  });
}

async function withDisk(what: string, work: (disk: BuildDisk) => Promise<unknown>): Promise<void> {
  const disk = await adopted;
  if (!disk) return;
  try {
    await work(disk);
  } catch (e) {
    warn('Build disk (' + what + '): ' + errMsg(e));
  }
}

/** A session started: build folders that appeared since are moved to the disk. */
export function buildDiskSessionStarted(): void {
  void withDisk('session start', (d) => d.sessionStarted());
}

/** A session ended: flush, and copy finished Binaries back to the project folder. */
export function buildDiskSessionEnded(): void {
  void withDisk('session end', (d) => d.sessionEnded());
}

/** A project joined the running sandbox. */
export function buildDiskProjectJoined(name: string, workspacePath: string): void {
  // After the boot's own binds (they share the disk's lock and its first copies); then asynchronous, in the heavy pool.
  void withDisk('project ' + name, async (d) => {
    if (await d.whenReady()) await d.bindProject({ name, workspace: workspacePath });
  });
}

/** Shutdown: the last copy back, unbind, mark the disk clean, detach. */
export async function releaseBuildDisk(): Promise<void> {
  // The node_modules binds (also with the disk off) go first: a bound folder on the disk would keep it from detaching.
  await unbindLocalBinds();
  await withDisk('release', (d) => d.release());
}
