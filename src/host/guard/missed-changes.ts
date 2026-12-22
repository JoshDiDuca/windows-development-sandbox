// When to look for the changes a full watch lost. Windows drops file names when too much changes at once, which is
// what a build does, again and again. Listing a project of 100,000 files in the middle of one would slow this PC down
// just when it is busiest, and the next burst would make the answer old at once. So a search waits until the project
// is quiet.

/** Quiet: no change for this long. */
export const QUIET_MS = 30_000;
/** A project that never goes quiet is searched this long after the first names were lost. */
export const LONGEST_WAIT_MS = 10 * 60_000;
/** File times are coarser than this PC's clock (2 s on some disks): a search looks back this much further. */
export const TIME_MARGIN_MS = 2_000;
const LOOK_EVERY_MS = 5_000;

interface Followed {
  /** What changed before this is known: the start of the last search that completed (first: of the watch). */
  since: number;
  lastChange: number;
  /** When names were first lost after the last search began, or null. */
  lostAt: number | null;
  /** The last search did not complete: tried again after the next loss, or at the close. */
  unfinished: boolean;
}

/** Looks for everything changed in `project` since `since` (ms); false when it could not look at all of it. */
export type Search = (project: string, since: number) => Promise<boolean>;

/** Follows the projects and runs one search at a time, whatever the number of projects. */
export class MissedChanges {
  private readonly projects = new Map<string, Followed>();
  private running: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly search: Search,
    private readonly now: () => number = Date.now,
  ) {}

  /** Call before the watch of the project starts. */
  follow(project: string): void {
    this.projects.set(project, { since: this.now(), lastChange: 0, lostAt: null, unfinished: false });
  }

  changed(project: string): void {
    const followed = this.projects.get(project);
    if (followed) followed.lastChange = this.now();
  }

  lost(project: string): void {
    const followed = this.projects.get(project);
    if (!followed) return;
    followed.lastChange = this.now();
    followed.lostAt ??= followed.lastChange;
    this.timer ??= setInterval(() => this.look(), LOOK_EVERY_MS).unref();
  }

  /** Starts a search when one is due and none runs (a timer calls it while names are lost; tests call it directly). */
  look(): void {
    if (this.running) return;
    const now = this.now();
    for (const [project, f] of this.projects) {
      if (f.lostAt === null || (now - f.lastChange < QUIET_MS && now - f.lostAt < LONGEST_WAIT_MS)) continue;
      this.running = this.run(project, f).finally(() => {
        this.running = null;
      });
      return;
    }
    if (!this.owed()) this.stopLooking();
  }

  /** Whether changes may still be unseen: names were lost, or a search runs or did not complete. */
  owed(): boolean {
    return this.running !== null || [...this.projects.values()].some((f) => f.lostAt !== null || f.unfinished);
  }

  /** The watches ended: what is still owed is searched now, quiet or not. */
  async close(): Promise<void> {
    this.stopLooking();
    await this.running;
    for (const [project, f] of this.projects) if (f.lostAt !== null || f.unfinished) await this.run(project, f);
  }

  private stopLooking(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async run(project: string, f: Followed): Promise<void> {
    const started = this.now();
    f.lostAt = null;
    f.unfinished = true;
    // Only a search that saw everything moves `since`; until then the next one looks at the same stretch again.
    // A search that throws has not completed either: it stays owed.
    if (!(await this.search(project, f.since - TIME_MARGIN_MS).catch(() => false))) return;
    f.since = started;
    f.unfinished = false;
  }
}
