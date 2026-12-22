// Which watcher serves which launch. A watcher owns a launch by creating its claim file, exclusively and complete:
// run\watcher-<set>.<launch>.<n>.claim. Of any number that try, one creates generation n; the next generation is only
// made when its holder is gone. A claim is never deleted to be made again, so there is no moment two can both win.
import fs from 'node:fs';
import path from 'node:path';
import { assertTestWritable } from '../host/test-guard.js';

/** Whether the process a claim or pid file names is still that watcher. */
export type IsLive = (text: string) => boolean;

/** Ids are `<ms>-<hex>`; records of older versions have none. */
const launchKey = (launchId: string): string => launchId.replace(/[^A-Za-z0-9-]/g, '') || 'none';

export class WatcherClaims {
  constructor(
    private readonly dir: string,
    private readonly set: string,
    private readonly isLive: IsLive,
  ) {}

  private file(launchId: string, generation: number): string {
    return path.join(this.dir, 'watcher-' + this.set + '.' + launchKey(launchId) + '.' + generation + '.claim');
  }

  private list(): { readonly name: string; readonly launch: string; readonly generation: number }[] {
    const prefix = 'watcher-' + this.set + '.';
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      const m = name.startsWith(prefix) ? /^([A-Za-z0-9-]+)\.(\d+)\.claim$/.exec(name.slice(prefix.length)) : null;
      return m ? [{ name, launch: m[1], generation: Number(m[2]) }] : [];
    });
  }

  private latest(launchId: string): number {
    const key = launchKey(launchId);
    return Math.max(0, ...this.list().flatMap((c) => (c.launch === key ? [c.generation] : [])));
  }

  private holderLives(launchId: string, generation: number): boolean {
    try {
      return this.isLive(fs.readFileSync(this.file(launchId, generation), 'utf8'));
    } catch {
      return false;
    }
  }

  /** A live watcher holds this launch. */
  served(launchId: string): boolean {
    const latest = this.latest(launchId);
    return latest > 0 && this.holderLives(launchId, latest);
  }

  /** Takes the launch: the generation now held, or null when a live watcher already has it. */
  claim(launchId: string, text: string): number | null {
    for (;;) {
      const latest = this.latest(launchId);
      if (latest > 0 && this.holderLives(launchId, latest)) return null;
      if (this.create(this.file(launchId, latest + 1), text)) {
        this.prune(launchId);
        return latest + 1;
      }
      // Someone else made that generation just now: look at theirs.
    }
  }

  /** A later watcher of the same launch took it from the holder of `generation`. One stat. */
  takenFrom(launchId: string, generation: number): boolean {
    return fs.existsSync(this.file(launchId, generation + 1));
  }

  /** Creates the file with its content in one step (a hard link), so no reader ever sees a half-written claim. */
  private create(file: string, text: string): boolean {
    assertTestWritable(file);
    fs.mkdirSync(this.dir, { recursive: true });
    const temp = file + '.' + process.pid + '-' + Math.random().toString(36).slice(2) + '.tmp';
    fs.writeFileSync(temp, text, { encoding: 'utf8', flag: 'wx' });
    try {
      fs.linkSync(temp, file);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
      // A file system without hard links (exFAT): exclusive create still lets only one win.
      try {
        fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' });
        return true;
      } catch (again) {
        if ((again as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw again;
      }
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  /** Claims of earlier launches are of no use any more. Never a later one: a late starter must not undo it. */
  private prune(launchId: string): void {
    const mine = Number.parseInt(launchKey(launchId), 10);
    for (const c of this.list())
      if (Number.parseInt(c.launch, 10) < mine) fs.rmSync(path.join(this.dir, c.name), { force: true });
  }
}

/**
 * Where a watcher stands: still its launch's, replaced by a watcher or launch of its own data folder (which now owns
 * everything there), or its sandbox is gone because another data folder started one since.
 */
export type Tenure = 'mine' | 'replaced' | 'sandbox-gone';

export function tenureOf(f: {
  readonly mine: string;
  /** The launch on record for the data folder; undefined when the record cannot be read (no evidence). */
  readonly recorded: string | undefined;
  readonly claimTaken: boolean;
  /** The last launch of any data folder. */
  readonly lastStart: string | undefined;
}): Tenure {
  if (f.claimTaken || (f.recorded !== undefined && f.recorded !== f.mine)) return 'replaced';
  return startedAfter(f.lastStart, f.mine) ? 'sandbox-gone' : 'mine';
}

/** Launch `a` began after launch `b` (both ids). */
export function startedAfter(a: string | undefined, b: string): boolean {
  return a !== undefined && a !== b && Number.parseInt(a, 10) > Number.parseInt(b, 10);
}
