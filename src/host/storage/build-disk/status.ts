// What the sandbox says about the build disk (run\build-disk.json), and only when it is this launch's word: the file
// stays in the data folder after a sandbox ends, and an earlier sandbox's "ready" must never be shown for a new one.
import fs from 'node:fs';
import { assertNoLinks } from '../../../core/util/index.js';
import { RunDir, type BuildDiskStatus } from '../../../shared/channel/index.js';

/** The status of the sandbox running now; null when none runs, it said nothing, or the word is from another launch. */
export function currentBuildDiskStatus(dataPath: string, running: boolean): BuildDiskStatus | null {
  if (!running) return null;
  const run = new RunDir(dataPath);
  const said = run.readBuildDiskStatus();
  const launch = run.readSandboxStatus()?.launchId;
  return said && said.launchId !== undefined && launch !== undefined && said.launchId === launch ? said : null;
}

/** At launch: drops the last sandbox's word, so the PC shows nothing until this one speaks. */
export function clearBuildDiskStatus(dataPath: string): void {
  const run = new RunDir(dataPath);
  try {
    assertNoLinks(dataPath, run.buildDiskFile);
    fs.rmSync(run.buildDiskFile, { force: true });
  } catch {
    // No run folder yet, or a planted link: nothing to remove (the launch id check still guards the display).
  }
}
