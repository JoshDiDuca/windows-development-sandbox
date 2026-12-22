// The daemon side of the worktree tidy: its sessions and execs, the build disk, the heavy slot, the settings and the
// registration in the close tidy. The work itself is worktree-runner.ts.
import fs from 'node:fs';
import path from 'node:path';
import { errMsg } from '../../core/util/errors.js';
import { readBuildDiskStatus } from '../builddisk/status.js';
import { registerTidyStep, type TidyTrigger } from '../daemon/close-tidy.js';
import { sessions } from '../daemon/sessions.js';
import { takeHeavySlot } from '../runtime/heavy-slot.js';
import { record, warn } from '../runtime/log.js';
import { toolsDir } from '../runtime/paths.js';
import { session } from '../runtime/session.js';
import { tidyWorktrees, type TidyDeps } from './worktree-runner.js';

/** The wait for a heavy slot (the quiet trigger only; a pass without one is skipped). */
const SLOT_WAIT_MS = 120000;

/** The daemon's side: sessions and execs, the build disk, the heavy slot. */
function daemonDeps(): TidyDeps {
  return {
    git: path.join(toolsDir, 'git', 'cmd', 'git.exe'),
    inUse: (folder) => sessions.busyIn(folder),
    binds: () => {
      const status = readBuildDiskStatus();
      // No status file: no build disk. A failed one cannot be trusted; a disk with bound folders may hold any of them.
      if (status === null || status.state === 'off') return { known: true, bound: false };
      if (status.state === 'failed') return { known: false, bound: false };
      return { known: true, bound: status.bound > 0 };
    },
    slot: () => takeHeavySlot('remove merged worktrees', SLOT_WAIT_MS),
    now: () => Date.now(),
    report: record,
  };
}

/** The settings that allow touching a project's repo: the same as the repo's git gc, plus this feature's own. */
function allowed(): boolean {
  if (session.removeMergedWorktrees === false || session.gitGcWhenQuiet === false) return false;
  return session.provisioning.git.enabled !== false && (session.provisioning.git.access ?? 'full') === 'full';
}

/** Registers the step in the close tidy: before the gc of each repo, on the quiet trigger only. */
export function registerWorktreeTidy(): void {
  registerTidyStep({
    name: 'remove merged worktrees',
    async run(repo: string, trigger: TidyTrigger): Promise<void> {
      if (trigger !== 'quiet' || !allowed()) return;
      // A .git FILE is a worktree or submodule: its main repo is the project.
      const stat = await fs.promises.stat(path.join(repo, '.git')).catch(() => null);
      if (!stat?.isDirectory()) return;
      if (['index.lock', 'gc.pid'].some((n) => fs.existsSync(path.join(repo, '.git', n)))) return;
      try {
        await tidyWorktrees(repo, daemonDeps());
      } catch (e) {
        warn('Removing merged worktrees in ' + repo + ' failed: ' + errMsg(e));
      }
    },
  });
}
