// Tidying the projects' repos when work goes quiet: `git gc --auto` in each project that had a session or a request in
// this boot. Triggers: a project's last session ended and 2 minutes later it still has none (quiet), and an orderly
// close (idle shutdown, `sandbox stop`). Closing the sandbox window gives no notice, so quiet is the main trigger.
import path from 'node:path';
import { errMsg } from '../../core/util/errors.js';
import { toolsDir } from '../runtime/paths.js';
import { gcAuto } from './git-gc.js';
import { record, warn } from '../runtime/log.js';
import { session, workspace } from '../runtime/session.js';
import { provisioner } from './project-provisioner.js';
import { insidePrimary, insideWorkspace } from './state.js';

/** How long a project must stay without a session before its repo is tidied. */
const QUIET_MS = 120000;
/** The wait for a heavy slot on the quiet trigger (a close never waits). */
const SLOT_WAIT_MS = 120000;
/** The most one git gc may run on the quiet trigger. */
export const QUIET_BUDGET_MS = 60000;
/** The total for an orderly close. */
export const CLOSE_BUDGET_MS = 30000;

/** Why a project is being tidied: its sessions went quiet, or the sandbox is closing in an orderly way. */
export type TidyTrigger = 'quiet' | 'close';

/** Work done in a project's repo before its git gc (other tidy-ups register here); it must end within `budgetMs`. */
export interface TidyStep {
  readonly name: string;
  run(repo: string, trigger: TidyTrigger, budgetMs: number): Promise<void>;
}

const steps: TidyStep[] = [];

/** Adds a step run in each project's repo before the git gc, in the order added (a failure is only logged). */
export function registerTidyStep(step: TidyStep): void {
  steps.push(step);
}

/** The project folder (the one with the repo) a working folder belongs to, or null outside every project. */
export function projectFolderFor(cwd: string): string | null {
  const provisioned = provisioner.provisionedFor(cwd);
  if (provisioned) return provisioned.spec.workspace;
  return insidePrimary(cwd) ? workspace : null;
}

/** The repos of this sandbox are only tidied when the owner left this on and git is not read-only or off. */
function enabled(): boolean {
  return session.gitGcWhenQuiet !== false && session.provisioning.git.enabled !== false
    ? (session.provisioning.git.access ?? 'full') === 'full'
    : false;
}

const realGit = (): string => path.join(toolsDir, 'git', 'cmd', 'git.exe');

/** One repo: the gc, and its log line. */
async function tidyRepo(repo: string, budgetMs: number, slotWaitMs: number): Promise<void> {
  const done = await gcAuto({ repo, git: realGit(), budgetMs, slotWaitMs });
  if (!done) return;
  if (done.result.startsWith('kept')) record(done.result.replace('kept:', 'git gc --auto kept ' + repo + ':'));
  else record('git gc --auto in ' + repo + ': ' + done.seconds + ' s (' + done.result + ')');
}

export class CloseTidy {
  /** Lower-case key to the project folder: the projects with a session or a request in this boot. */
  private readonly projects = new Map<string, string>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** One repo at a time in the whole daemon, whichever trigger asked. */
  private chain: Promise<void> = Promise.resolve();

  /** A session, a `project` or an `exec` request touched this project folder in this boot. */
  note(projectFolder: string | null): void {
    if (projectFolder && insideWorkspace(projectFolder)) this.projects.set(projectFolder.toLowerCase(), projectFolder);
  }

  /** The working folder form of `note`. */
  noteCwd(cwd: string): void {
    this.note(projectFolderFor(cwd));
  }

  /**
   * A session of this project ended: when `busy` says it still has none (and no command runs) two minutes later, its
   * repo is tidied.
   */
  projectQuiet(projectFolder: string | null, busy: () => boolean): void {
    if (!projectFolder || !enabled()) return;
    this.note(projectFolder);
    const key = projectFolder.toLowerCase();
    clearTimeout(this.timers.get(key));
    const timer = setTimeout(() => {
      this.timers.delete(key);
      if (busy()) return;
      void this.enqueue(() => this.tidyOne(projectFolder, 'quiet', Date.now() + QUIET_BUDGET_MS, SLOT_WAIT_MS));
    }, QUIET_MS);
    timer.unref();
    this.timers.set(key, timer);
  }

  /**
   * An orderly close: every repo of this boot, without waiting for a slot, and the answer comes within `budgetMs` in
   * total (a quiet tidy ahead in the queue cannot use it up: no new quiet runs start, and this does not wait for one).
   */
  runAll(budgetMs: number): Promise<void> {
    if (!enabled()) return Promise.resolve();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    const deadline = Date.now() + budgetMs;
    const work = this.enqueue(async () => {
      for (const folder of this.projects.values()) {
        if (deadline - Date.now() <= 1000) return;
        await this.tidyOne(folder, 'close', deadline, 0);
      }
    });
    return Promise.race([work, new Promise<void>((resolve) => setTimeout(resolve, budgetMs).unref())]);
  }

  /**
   * THE per-project tidy: the registered steps, then git gc --auto, all within `deadline` (the gc gets what the steps
   * left, measured after them). Both triggers end up here.
   */
  private async tidyOne(folder: string, trigger: TidyTrigger, deadline: number, slotWaitMs: number): Promise<void> {
    for (const step of steps)
      try {
        await step.run(folder, trigger, Math.max(0, deadline - Date.now()));
      } catch (e) {
        warn('Tidy step ' + step.name + ' in ' + folder + ' failed: ' + errMsg(e));
      }
    const left = deadline - Date.now();
    if (left < 1000) return;
    try {
      await tidyRepo(folder, left, slotWaitMs);
    } catch (e) {
      warn('git gc --auto in ' + folder + ' failed: ' + errMsg(e));
    }
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(work, work);
    return this.chain;
  }
}

/** The daemon's one tidier. */
export const closeTidy = new CloseTidy();
