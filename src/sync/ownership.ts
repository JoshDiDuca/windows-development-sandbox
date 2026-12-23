// Which background sync serves which launch, from its start to its end. A sync owns a launch by holding the launch's
// slot (host/helpers/slot.ts): Windows gives it to one process and takes it back when that process ends, so an older
// sync that is still finishing, or hangs, never stands in the way of the next launch's own.
// Whether its sandbox is still there does not depend on being quick enough to see it stop: Windows runs one sandbox at
// a time and a launch only goes on record (run\projects.json) when none runs, so another launch on record means this
// one's sandbox is gone. A new sync knocks on the older ones, which then look at once.
import fs from 'node:fs';
import path from 'node:path';
import { packageVersion } from '../core/package-info.js';
import { errMsg, sleep } from '../core/util/index.js';
import {
  endProcess,
  heldSlots,
  helperLine,
  helperRecord,
  knock,
  launchPart,
  legacyWatcherRuns,
  legacyWatchers,
  processExists,
  processStartTicks,
  recordedSlots,
  removeHelperRecord,
  setPart,
  slotName,
  takeSlot,
  type ProcessId,
  type Slot,
} from '../host/helpers/index.js';
import { dataSlotName } from '../host/launch/index.js';
import { LifeRecord } from '../host/life/index.js';
import { ProjectRegistry } from '../host/projects/registry.js';
import { insideSandbox, sandboxStateAsync, type SandboxState } from '../host/sandbox/index.js';
import { storageOf } from '../host/storage/index.js';

/** How often it looks whether its sandbox is still there (a knock makes it look at once). */
const LOOK_MS = 60 * 1000;
/** The longest it may take to finish once its sandbox is gone; then it ends whatever it is doing. */
export const END_DEADLINE_MS = 3 * 60 * 1000;
/** An older sync still there this long after a newer one began ignored its own deadline: it hangs. */
const HUNG_AFTER_MS = END_DEADLINE_MS + 60 * 1000;
/** Between tries for the data folder while a launch prepares it. */
const DATA_RETRY_MS = 500;
/** A sync that serves its launch notes every minute that the sandbox runs; silent this long, it hangs. */
const SILENT_MS = 10 * 60 * 1000;
/** A launch goes on record before its sandbox starts, and its sync starts after it. */
const STARTING_MS = 3 * 60 * 1000;

export function watcherLog(dataPath: string): string {
  return path.join(storageOf(dataPath), 'logs', 'host-sync-' + path.basename(dataPath) + '.log');
}

/** Why a sync's sandbox is gone: it was seen closed, or another launch is on record. */
export type Gone = { readonly kind: 'closed' } | { readonly kind: 'replaced'; readonly by: string };

/** What a tenure asks of the PC (tests put their own in). */
export interface TenureWorld {
  readonly dataPath: string;
  /** The launch to serve; none (started by hand): the one on record. */
  readonly launchId?: string;
  readonly sandbox: () => Promise<SandboxState>;
  readonly startOf: (pid: number) => string;
  readonly endProcess: (id: ProcessId) => boolean;
  readonly exit: () => void;
  readonly onExit: (work: () => void) => void;
  readonly lookMs: number;
  readonly endDeadlineMs: number;
  readonly hungAfterMs: number;
}

export function realTenureWorld(dataPath: string, launchId?: string): TenureWorld {
  const storageRoot = storageOf(dataPath);
  return {
    dataPath,
    ...(launchId ? { launchId } : {}),
    sandbox: sandboxStateAsync,
    startOf: (pid) => processStartTicks(pid, storageRoot),
    endProcess: (id) => endProcess(id, storageRoot),
    exit: () => process.exit(0),
    onExit: (work) => void process.once('exit', work),
    lookMs: LOOK_MS,
    endDeadlineMs: END_DEADLINE_MS,
    hungAfterMs: HUNG_AFTER_MS,
  };
}

/** The launch on record for the storage folder: the last one that began, of any data folder. */
function launchOnRecord(storageRoot: string): string | undefined {
  return new ProjectRegistry(storageRoot).read()?.launchId;
}

/** One background sync's hold on its launch. */
export class Tenure {
  private readonly storageRoot: string;
  private readonly timers = new Set<NodeJS.Timeout>();
  private reason = 'an error nobody expected';
  private ended = false;
  private state: Gone | null = null;
  private resolveGone: () => void = () => undefined;
  private readonly whenGone = new Promise<void>((resolve) => (this.resolveGone = resolve));
  private looking = false;
  private lookedAt = Date.now();
  private seen: SandboxState = 'unknown';

  private constructor(
    private readonly world: TenureWorld,
    readonly launchId: string,
    private readonly slot: Slot,
  ) {
    this.storageRoot = storageOf(world.dataPath);
  }

  /** Takes the launch, or null (with a line in the log) when another sync has it or its sandbox is gone already. */
  static async take(world: TenureWorld): Promise<Tenure | null> {
    const storageRoot = storageOf(world.dataPath);
    const current = launchOnRecord(storageRoot);
    const launchId = world.launchId ?? current ?? '';
    const refuse = (why: string): null => {
      helperLine(
        watcherLog(world.dataPath),
        'background sync not needed: ' + describe(process.pid, packageVersion(), launchId) + ': ' + why,
      );
      return null;
    };
    if (current !== undefined && current !== launchId) return refuse('launch ' + current + ' began since');
    let tenure: Tenure | null = null;
    const name = slotName('watch', storageRoot, setPart(world.dataPath), launchPart(launchId));
    const slot = await takeSlot(name, () => void tenure?.look());
    if (!slot) return refuse('another one serves this launch');
    tenure = new Tenure(world, launchId, slot);
    tenure.begin();
    return tenure;
  }

  private begin(): void {
    const { world } = this;
    world.onExit(() => this.end());
    this.log('background sync started: ' + this.self());
    try {
      helperRecord(this.storageRoot, this.slot.name).write({
        pid: process.pid,
        start: world.startOf(process.pid),
        version: packageVersion(),
        launch: this.launchId,
        since: new Date().toISOString(),
        data: path.basename(world.dataPath),
      });
    } catch (e) {
      this.log('could not record this process: ' + errMsg(e));
    }
    this.after(world.lookMs, () => this.keepLooking());
    void this.succeed();
  }

  /** Null while its sandbox may still be there. */
  get gone(): Gone | null {
    return this.state;
  }

  /** Whether the last look clearly saw its sandbox run ("may still be there" is not enough). */
  get running(): boolean {
    return !this.state && this.seen === 'running';
  }

  /** Looks now; null when its sandbox may still be there. Unknown (no process list) is not "closed". */
  async look(): Promise<Gone | null> {
    if (this.state) return this.state;
    const current = launchOnRecord(this.storageRoot);
    if (current !== undefined && current !== this.launchId) return this.leave({ kind: 'replaced', by: current });
    if (this.looking) return null;
    this.looking = true;
    try {
      const sandbox = await this.world.sandbox().catch(() => 'unknown' as const);
      this.lookedAt = Date.now();
      this.seen = sandbox;
      return sandbox === 'stopped' ? this.leave({ kind: 'closed' }) : this.state;
    } finally {
      this.looking = false;
    }
  }

  /** Waits, at most until its sandbox is gone. */
  async pause(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const time = new Promise<void>((resolve) => (timer = this.after(ms, resolve)));
    await Promise.race([time, this.whenGone]);
    if (timer) this.cancel(timer);
  }

  /** A newer launch has this data folder: everything in it, and every record of it, is that launch's. */
  replaced(): boolean {
    const latest = new LifeRecord(this.storageRoot, this.world.dataPath).read()?.launchId;
    if (latest !== undefined) return latest !== this.launchId;
    const current = launchOnRecord(this.storageRoot);
    return current !== undefined && current !== this.launchId;
  }

  /**
   * Does what may only be done while no launch of this data folder is under way or has begun since: it holds the data
   * folder's slot, which a launch takes before it touches anything. False: a newer launch has the folder, nothing was
   * done. A launch that has it now either goes on record (false) or lets go; the end deadline bounds the wait.
   */
  async whileOurs(work: () => void | Promise<void>): Promise<boolean> {
    for (;;) {
      if (this.replaced()) return false;
      const slot = await takeSlot(dataSlotName(this.storageRoot, this.world.dataPath));
      if (slot) {
        try {
          if (this.replaced()) return false;
          await work();
          return true;
        } finally {
          await slot.release();
        }
      }
      await sleep(DATA_RETRY_MS);
    }
  }

  /** The last line in the log; the slot goes with the process (or here, for a caller that lives on). */
  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.log('background sync ended: ' + this.self() + ': ' + this.reason);
    try {
      removeHelperRecord(this.storageRoot, this.slot.name);
    } catch {
      // The next sync finds it without a holder and removes it.
    }
    void this.slot.release();
  }

  private leave(gone: Gone): Gone {
    if (this.state) return this.state;
    this.state = gone;
    this.reason =
      gone.kind === 'closed' ? 'the sandbox closed' : 'launch ' + gone.by + ' began, so its sandbox is gone';
    this.after(this.world.endDeadlineMs, () => {
      this.reason += '; its last work took too long and was cut off';
      this.end();
      this.world.exit();
    });
    this.resolveGone();
    return gone;
  }

  /** The rounds look; when one of them hangs, this does, so the end deadline still comes. */
  private keepLooking(): void {
    if (this.state) return;
    if (Date.now() - this.lookedAt >= 2 * this.world.lookMs) void this.look().catch(() => undefined);
    this.after(this.world.lookMs, () => this.keepLooking());
  }

  /** The syncs before this one: they are told to look, and one that still hangs long after its deadline is ended. */
  private async succeed(): Promise<void> {
    const others = this.others();
    this.sayWhoVanished();
    await Promise.all(others.map((name) => knock(name)));
    this.after(this.world.hungAfterMs, () => this.endHung()).unref();
  }

  private others(): string[] {
    return (heldSlots(slotName('watch', this.storageRoot)) ?? []).filter((name) => name !== this.slot.name);
  }

  /** A record nobody holds the slot of: that process was killed (one that ends by itself removes its record). */
  private sayWhoVanished(): void {
    const root = slotName('watch', this.storageRoot);
    const held = heldSlots(root);
    if (!held) return;
    for (const name of recordedSlots(this.storageRoot, root).filter((n) => !held.includes(n))) {
      const was = helperRecord(this.storageRoot, name).read();
      if (was)
        this.log(
          'an earlier background sync never said why it ended (it was ended from outside, or this PC went down): ' +
            describe(was.pid, was.version, was.launch) +
            ', since ' +
            was.since,
        );
      removeHelperRecord(this.storageRoot, name);
    }
  }

  private endHung(): void {
    // Only when this launch is the one on record: then every other sync's sandbox is certainly gone.
    if (this.state || launchOnRecord(this.storageRoot) !== this.launchId) return;
    for (const name of this.others()) {
      const was = helperRecord(this.storageRoot, name).read();
      if (was) this.endOne(describe(was.pid, was.version, was.launch), was);
    }
    for (const old of legacyWatchers(this.storageRoot)) {
      if (processExists(old.pid) && !this.endOne('process ' + old.pid + ' of an older version', old)) continue;
      fs.rmSync(old.file, { force: true });
    }
  }

  private endOne(who: string, id: ProcessId): boolean {
    const done = this.world.endProcess(id);
    this.log(
      'an earlier background sync did not end by itself: ' +
        who +
        (done ? ': ended it' : ': left alone, it could not be proven to be that process'),
    );
    return done;
  }

  private self(): string {
    return describe(process.pid, packageVersion(), this.launchId);
  }

  private log(message: string): void {
    helperLine(watcherLog(this.world.dataPath), message);
  }

  private after(ms: number, work: () => void): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      work();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  private cancel(timer: NodeJS.Timeout): void {
    clearTimeout(timer);
    this.timers.delete(timer);
  }
}

function describe(pid: number, version: string, launchId: string): string {
  return 'process ' + pid + ', version ' + version + ', launch ' + (launchId || 'unknown');
}

/** Whether any background sync of this data folder runs: one that serves its sandbox, or one that is finishing. */
export function watcherRunning(dataPath: string): boolean {
  const storageRoot = storageOf(dataPath);
  return (
    (heldSlots(slotName('watch', storageRoot, setPart(dataPath))) ?? []).length > 0 ||
    legacyWatcherRuns(storageRoot, dataPath)
  );
}

/** `serving`; `off`: the sandbox runs without one; `silent`: it hangs; `unknown`: nothing here can tell. */
export type SyncHealth = 'serving' | 'off' | 'silent' | 'unknown';

export interface SyncFacts {
  /** The data folder's last launch, when it began and when its sync last noted the sandbox. */
  readonly launch: { readonly id: string; readonly startedAt: number; readonly lastSeen: number } | null;
  /** The storage folder's last launch. */
  readonly current: string | undefined;
  /** The launch's slot is held; null when Windows did not say. */
  readonly held: boolean | null;
  readonly now: number;
}

/** How the running sandbox's background sync is doing (pure; only asked while a sandbox runs). */
export function judgeSync(f: SyncFacts): SyncHealth {
  // Another data folder's sandbox, or one this tool did not start.
  if (!f.launch || f.launch.id !== f.current || f.held === null) return 'unknown';
  if (!f.held) return f.now - f.launch.startedAt < STARTING_MS ? 'unknown' : 'off';
  return f.now - Math.max(f.launch.lastSeen, f.launch.startedAt) > SILENT_MS ? 'silent' : 'serving';
}

function launchSlot(dataPath: string, launchId: string): string {
  return slotName('watch', storageOf(dataPath), setPart(dataPath), launchPart(launchId));
}

/** The running sandbox's launch of this data folder and how its background sync is doing. */
export function readSync(
  dataPath: string,
  now = Date.now(),
): { readonly state: SyncHealth; readonly launchId?: string } {
  if (insideSandbox()) return { state: 'unknown' };
  const storageRoot = storageOf(dataPath);
  const life = new LifeRecord(storageRoot, dataPath).read();
  if (!life?.launchId) return { state: 'unknown' };
  const name = launchSlot(dataPath, life.launchId);
  const held = heldSlots(name);
  const state = judgeSync({
    launch: { id: life.launchId, startedAt: Date.parse(life.started), lastSeen: Date.parse(life.lastSeen) },
    current: launchOnRecord(storageRoot),
    held: held && (held.includes(name) || legacyWatcherRuns(storageRoot, dataPath)),
    now,
  });
  return { state, launchId: life.launchId };
}

/** Ends the sync of a launch that hangs, when its record proves which process it is. */
export function endHungSync(dataPath: string, launchId: string): boolean {
  const storageRoot = storageOf(dataPath);
  const was = helperRecord(storageRoot, launchSlot(dataPath, launchId)).read();
  return was !== null && endProcess(was, storageRoot);
}
