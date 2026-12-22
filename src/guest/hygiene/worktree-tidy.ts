// The daemon side of the worktree tidy: its sessions and execs, the build disk, the heavy slot, the settings and the
// registration in the close tidy. The work itself is worktree-runner.ts.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { errMsg } from '../../core/util/errors.js';
import { bindInside, readLocalBindRoots } from '../builddisk/local-bind-roots.js';
import { readBuildDiskStatus } from '../builddisk/status.js';
import { registerTidyStep, type TidyTrigger } from '../daemon/close-tidy.js';
import { sessions } from '../daemon/sessions.js';
import { takeHeavySlot } from '../runtime/heavy-slot.js';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { record, warn } from '../runtime/log.js';
import { localDir, toolsDir } from '../runtime/paths.js';
import { SYSTEM } from '../../shared/system.js';
import { scriptArgs } from '../../shared/scripts.js';
import { session } from '../runtime/session.js';
import { tidyWorktrees, type TidyDeps } from './worktree-runner.js';

/** The wait for a heavy slot (the quiet trigger only; a pass without one is skipped). */
const SLOT_WAIT_MS = 120000;

const PROCESS_LIST_MS = 30000;

/** The output lines of a program, null when it failed or timed out. */
function linesOf(file: string, args: readonly string[]): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      { windowsHide: true, timeout: PROCESS_LIST_MS, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) =>
        resolve(
          error
            ? null
            : String(stdout)
                .split(/\r?\n/)
                .filter((l) => l.length > 0),
        ),
    );
  });
}

/**
 * Every running program's command line, executable path and working folder; null when any of them cannot be read
 * (then every worktree is kept). One pass: a PowerShell query for the command lines and paths, and ProcCwd.exe for the
 * folders (a dev server started from inside a worktree can have a command line that does not name it).
 */
async function listPrograms(): Promise<string[] | null> {
  const helper = await ensureCompiledAsync('proccwd').catch(() => null);
  if (helper === null) return null;
  const [named, folders] = await Promise.all([
    linesOf(SYSTEM.powershell(), scriptArgs('get-process-paths.ps1')),
    linesOf(helper, []),
  ]);
  if (named === null || folders === null) return null;
  return [...named, ...folders.map((l) => l.slice(l.indexOf('\t') + 1))];
}

/** The daemon's side: sessions and execs, running programs, local binds, the build disk, the heavy slot. */
function daemonDeps(): TidyDeps {
  return {
    git: path.join(toolsDir, 'git', 'cmd', 'git.exe'),
    inUse: (folder) => sessions.busyIn(folder),
    subst: session.substDrives ?? [],
    places: [...(session.mappedProjects ?? []), { host: session.workspaceHost, guest: session.workspace }],
    processes: listPrograms,
    binds: async (folder) => {
      // A node_modules bound to a local folder inside the worktree keeps it (the mapping outlives the folder).
      const local = await readLocalBindRoots(path.join(localDir, 'local-binds', 'binds.txt'));
      if (!local.known) return { known: false, bound: false };
      if (bindInside(folder, local.roots)) return { known: true, bound: true };
      const status = readBuildDiskStatus();
      // No status file: no build disk. A failed one cannot be trusted. The build disk lists no roots per folder yet, so
      // while it has any bound folder, every worktree is kept.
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
      for (const name of ['index.lock', 'gc.pid']) {
        if (await fs.promises.stat(path.join(repo, '.git', name)).catch(() => null)) return;
      }
      try {
        await tidyWorktrees(repo, daemonDeps());
      } catch (e) {
        warn('Removing merged worktrees in ' + repo + ' failed: ' + errMsg(e));
      }
    },
  });
}
