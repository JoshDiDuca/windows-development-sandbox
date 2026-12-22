// A headless sandbox with nothing running (or starting) only wastes RAM, so it shuts itself down. Every open session
// counts, a plain shell as much as an agent: whether it is busy cannot be told from outside, and closing it says so.
import { spawnSync } from 'node:child_process';
import { SYSTEM } from '../../shared/system.js';
import { flushClaudeMem } from '../setup/claude-mem.js';
import { flushLocalState } from '../agents/local-state.js';
import { isWin, run } from '../runtime/paths.js';
import { log, warn } from '../runtime/log.js';
import { errMsg } from '../../core/util/errors.js';
import { session } from '../runtime/session.js';
import { safely } from './state.js';
import { flushAccounts } from './accounts.js';
import { markEnding, resumeHeartbeat } from './heartbeat.js';
import { releaseBuildDisk } from './build-disk.js';
import { CLOSE_BUDGET_MS, closeTidy } from './close-tidy.js';

/** How long the sandbox must stay idle before it shuts down. */
const GRACE_MS = 15000;
/** An account adapter that never answers must not keep the sandbox up. */
const FLUSH_LIMIT_MS = 30000;
/** The saves of claude-mem and the agents' databases: a stalled share must not keep a headless sandbox up forever. */
const SAVE_LIMIT_MS = 120000;
/** Closing the build disk (last copy back, unbind, detach) must not hold the shutdown up longer than this. */
const DISK_LIMIT_MS = 10000;

export class IdleShutdown {
  /** `busy`: a session runs or is starting. */
  constructor(private readonly busy: () => boolean | Promise<boolean>) {}

  /** After a session ended or failed: shuts a headless sandbox down if it stays idle for a moment. */
  check(): void {
    void this.checkNow().catch((e: unknown) => warn('idle check failed: ' + errMsg(e)));
  }

  private async checkNow(): Promise<void> {
    if (!session.headless || !isWin) return;
    if (!(await this.idle())) return;
    setTimeout(() => void this.shutDown().catch((e: unknown) => warn('shutdown failed: ' + errMsg(e))), GRACE_MS);
  }

  private async shutDown(): Promise<void> {
    if (!(await this.idle())) return;
    log('Headless sandbox has no sessions left; shutting down.');
    safely('heartbeat', markEnding);
    let saveTimer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      saveTimer = setTimeout(() => resolve('timeout'), SAVE_LIMIT_MS);
    });
    const saved = Promise.all([flushClaudeMem(), flushLocalState()]).then(() => 'saved' as const);
    // A save cut off by the shutdown is recovered at the next boot (clearSaveLeftovers).
    if ((await Promise.race([saved, timedOut])) === 'timeout')
      warn('Saving claude-mem and the agent databases took over ' + SAVE_LIMIT_MS / 1000 + ' s; shutting down anyway.');
    clearTimeout(saveTimer);
    // Renewed sign-ins go to the PC, and a held one (a Unity seat) is let go, before Windows stops.
    await Promise.race([flushAccounts(true), new Promise<void>((resolve) => setTimeout(resolve, FLUSH_LIMIT_MS))]);
    // The projects' repos get their git gc --auto (never past the budget; the shutdown does not wait longer).
    await Promise.race([
      closeTidy.runAll(CLOSE_BUDGET_MS),
      new Promise<void>((resolve) => setTimeout(resolve, CLOSE_BUDGET_MS)),
    ]);
    if (!(await this.idle())) {
      resumeHeartbeat();
      return;
    }
    await Promise.race([releaseBuildDisk(), new Promise<void>((resolve) => setTimeout(resolve, DISK_LIMIT_MS))]);
    spawnSync(SYSTEM.shutdown(), ['/s', '/t', '5'], { windowsHide: true });
  }

  /** Nothing runs, nothing is requested, and the boot's background installs (Visual Studio, Unity, Unreal) are done. */
  private async idle(): Promise<boolean> {
    if (await this.busy()) return false;
    const status = await run.readSandboxStatusAsync();
    if ((status?.background ?? []).some((w) => w.state === 'running')) return false;
    return (await run.scanRequestsAsync()).valid.length === 0;
  }
}
