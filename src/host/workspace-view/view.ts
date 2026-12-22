// A project as the sandbox sees it with workspaceFilter on: a copy of the project on this PC (in storage, outside the
// project) that holds only what git does not ignore, kept in step with the project both ways. The sandbox maps the view
// instead of the project, and the project's real .git separately (a "gitdir:" file in the view points at it), so git
// works as usual. What the sandbox creates that is ignored (node_modules, build output) stays in the view; what is
// ignored in your project (.env, your node_modules) never enters the sandbox.
//
// Each file is compared on both sides with what both looked like after the last sync (size + time): a change on one
// side is copied to the other, a deletion is repeated, and a file changed on both sides keeps yours in the project and
// the sandbox's next to it as <name>.sandbox-conflict-<time><ext>. Copies keep the file time, so an unchanged file is
// never copied again. Links are never followed or created on either side.
//
// Two limits protect the project: the sandbox never changes the rules that decide what it may see (a .gitignore is
// never copied from the view to the project; the project's copy wins), and what the sandbox deletes is moved to
// <view>.trash, never lost, and a pass that would delete a large share of the project stops and reports instead.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { JsonFile, safeRemove } from '../../shared/io/index.js';
import { IgnoreRules } from './rules.js';
import { type Seen, ManifestSchema, MAX_ENTRIES, safeRel, stamp, sameContent } from './view-state.js';

export interface ViewPaths {
  /** The project on this PC. */
  host: string;
  /** Its filtered copy (mapped into the sandbox as the workspace). */
  view: string;
  /** Host-only: what both sides looked like after the last sync. */
  state: string;
}

export interface ViewOptions extends ViewPaths {
  exclude?: string[];
  include?: string[];
  /** The project's .git as the sandbox sees it (written into the view's .git file); null = the project has no .git. */
  guestGitDir?: string | null;
  note?: (message: string) => void;
}

export interface SyncStats {
  toView: number;
  toHost: number;
  deleted: number;
  conflicts: number;
  skipped: number;
  /** Deletions toward the project that were held back (too many at once). */
  held: number;
}

/** Most deletions toward the project one pass may make: the larger of this and a quarter of the files. */
const MIN_DELETE_BUDGET = 25;
const DELETE_SHARE = 0.25;

/** Deleted project files are kept this long in <view>.trash. */
export const TRASH_DAYS = 14;

/** A trash folder name: the time as 14 digits (sorts by age). */
export function trashStamp(when: Date): string {
  return when.toISOString().replace(/\D/g, '').slice(0, 14);
}

/** Thrown for a deletion the pass holds back; it is counted, not reported one by one. */
class HeldDelete extends Error {}

/** Files that decide what the sandbox may see: only the project's copy counts, whatever the sandbox writes. */
const isRuleFile = (rel: string): boolean => path.posix.basename(rel).toLowerCase() === '.gitignore';

export class WorkspaceView {
  readonly rules: IgnoreRules;
  private seen: Record<string, Seen>;
  /** True while a pass holds back deletions toward the project. */
  private holdDeletes = false;
  private readonly stateFile: JsonFile<Record<string, Seen>>;

  constructor(private readonly o: ViewOptions) {
    this.rules = new IgnoreRules(o.host, o.exclude, o.include);
    this.stateFile = new JsonFile(ManifestSchema, o.state);
    this.seen = this.stateFile.read() ?? {};
  }

  /** Where a project's view and its sync state live: <storage>\views\<id> and <storage>\views\<id>.json. */
  static pathsFor(storageRoot: string, host: string): ViewPaths {
    const id =
      path.basename(host).replace(/[^A-Za-z0-9._-]/g, '_') +
      '-' +
      crypto.createHash('sha256').update(path.resolve(host).toLowerCase()).digest('hex').slice(0, 8);
    const view = path.join(storageRoot, 'views', id);
    return { host, view, state: view + '.json' };
  }

  private abs(root: string, rel: string): string {
    return path.join(root, ...rel.split('/'));
  }

  /** Creates the view (with its .git file) and brings it fully in step with the project. */
  prepare(): SyncStats {
    fs.mkdirSync(this.o.view, { recursive: true });
    const gitFile = path.join(this.o.view, '.git');
    if (this.o.guestGitDir) fs.writeFileSync(gitFile, 'gitdir: ' + this.o.guestGitDir.replace(/\\/g, '/') + '\n');
    else fs.rmSync(gitFile, { force: true });
    return this.syncAll();
  }

  /** Every file not ignored, on one side (bounded, links skipped, ignored folders not entered). */
  private walk(root: string, under = ''): string[] {
    const files: string[] = [];
    // An ignored folder is only entered when one of your include patterns could match inside it; then only files those
    // patterns let in are taken.
    const queue: { rel: string; ignored: boolean }[] = [
      { rel: under, ignored: under !== '' && this.rules.isIgnored(under, true) },
    ];
    let count = 0;
    while (queue.length) {
      const { rel, ignored } = queue.shift()!;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(this.abs(root, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (++count > MAX_ENTRIES) {
          this.o.note?.('stopped listing ' + root + ' after ' + MAX_ENTRIES + ' entries');
          return files;
        }
        const child = rel ? rel + '/' + e.name : e.name;
        if (e.isSymbolicLink() || child === '.git') continue;
        if (e.isDirectory()) {
          const childIgnored = ignored || this.rules.isIgnoredChild(child, true);
          if (!childIgnored || this.rules.mayIncludeInside(child)) queue.push({ rel: child, ignored: childIgnored });
        } else if (e.isFile() && ((!ignored && !this.rules.isIgnoredChild(child, false)) || this.rules.isForced(child)))
          files.push(child);
      }
    }
    return files;
  }

  /** A full pass over both sides and everything synced before. */
  syncAll(): SyncStats {
    this.rules.reset();
    const all = new Set([...this.walk(this.o.host), ...this.walk(this.o.view), ...Object.keys(this.seen)]);
    return this.syncPaths(all);
  }

  /** Paths that changed (from file events): files, or folders whose contents are walked. */
  syncChanged(rels: Iterable<string>): SyncStats {
    const files = new Set<string>();
    for (const raw of rels) {
      const rel = safeRel(raw);
      if (!rel) continue;
      if (rel.endsWith('.gitignore')) {
        this.rules.reset();
        return this.syncAll();
      }
      const isDir = [this.o.host, this.o.view].some((root) => {
        try {
          return fs.lstatSync(this.abs(root, rel)).isDirectory();
        } catch {
          return false;
        }
      });
      if (isDir) {
        if (this.rules.isIgnored(rel, true) && !this.rules.mayIncludeInside(rel)) continue;
        for (const f of [...this.walk(this.o.host, rel), ...this.walk(this.o.view, rel)]) files.add(f);
        for (const k of Object.keys(this.seen)) if (k.startsWith(rel + '/')) files.add(k);
      } else files.add(rel);
    }
    return this.syncPaths(files);
  }

  private syncPaths(rels: Iterable<string>): SyncStats {
    const stats: SyncStats = { toView: 0, toHost: 0, deleted: 0, conflicts: 0, skipped: 0, held: 0 };
    const list = [...rels];
    this.holdDeletes = this.plannedHostDeletes(list) > this.deleteBudget();
    for (const rel of list) {
      if (this.rules.isIgnored(rel)) {
        delete this.seen[rel];
        continue;
      }
      try {
        this.syncOne(rel, stats);
      } catch (e) {
        if (e instanceof HeldDelete) {
          stats.held++;
          continue;
        }
        stats.skipped++;
        this.o.note?.('could not sync ' + rel + ': ' + (e instanceof Error ? e.message : String(e)));
      }
    }
    this.stateFile.write(this.seen);
    if (stats.held)
      this.o.note?.(
        'held back ' +
          stats.held +
          ' deletions in your project: the sandbox removed more than ' +
          this.deleteBudget() +
          ' files at once. Nothing was deleted; check the sandbox, or delete them yourself.',
      );
    return stats;
  }

  /** How many files the sandbox removed that this pass would now remove from the project. */
  private plannedHostDeletes(rels: string[]): number {
    let count = 0;
    for (const rel of rels) {
      const before = this.seen[rel];
      if (!before || isRuleFile(rel) || this.rules.isIgnored(rel)) continue;
      const [hs, hm] = stamp(this.abs(this.o.host, rel));
      const [vs] = stamp(this.abs(this.o.view, rel));
      if (vs < 0 && hs >= 0 && before[0] === hs && before[1] === hm) count++;
    }
    return count;
  }

  private deleteBudget(): number {
    const known = Object.values(this.seen).filter((s) => s[0] >= 0).length;
    return Math.max(MIN_DELETE_BUDGET, Math.floor(known * DELETE_SHARE));
  }

  private syncOne(rel: string, stats: SyncStats): void {
    const hostFile = this.abs(this.o.host, rel);
    const viewFile = this.abs(this.o.view, rel);
    const [hs, hm] = stamp(hostFile);
    const [vs, vm] = stamp(viewFile);
    const before = this.seen[rel];
    const record = (): void => {
      const h = stamp(hostFile);
      const v = stamp(viewFile);
      if (h[0] < 0 && v[0] < 0) delete this.seen[rel];
      else this.seen[rel] = [h[0], h[1], v[0], v[1]];
    };
    if (hs < 0 && vs < 0) {
      delete this.seen[rel];
      return;
    }
    const hostChanged = !before || before[0] !== hs || before[1] !== hm;
    const viewChanged = !before || before[2] !== vs || before[3] !== vm;
    if (!hostChanged && !viewChanged) return;
    if (isRuleFile(rel)) {
      // The project's copy wins: the sandbox's edit is undone, and a rule file only the sandbox has stays in the view.
      if (hs >= 0 && (vs !== hs || !sameContent(hostFile, viewFile)))
        this.carry(hostFile, viewFile, false, stats, 'toView');
      else if (hs < 0 && vs >= 0)
        this.o.note?.(rel + ' stays in the sandbox only: rule files are never copied to your project');
      record();
      return;
    }
    if (hostChanged && !viewChanged) {
      this.carry(hostFile, viewFile, hs < 0, stats, 'toView');
      record();
      return;
    }
    if (viewChanged && !hostChanged) {
      this.carry(viewFile, hostFile, vs < 0, stats, 'toHost');
      record();
      return;
    }
    // Changed on both sides (or never synced): the same content is no conflict.
    if (hs >= 0 && vs >= 0 && sameContent(hostFile, viewFile)) {
      record();
      return;
    }
    if (hs < 0) {
      this.carry(viewFile, hostFile, false, stats, 'toHost');
      record();
      return;
    }
    if (vs < 0) {
      this.carry(hostFile, viewFile, false, stats, 'toView');
      record();
      return;
    }
    // Yours stays in the project; the sandbox's version is kept next to it, and the view gets yours.
    const ext = path.extname(hostFile);
    const conflict =
      hostFile.slice(0, hostFile.length - ext.length) +
      '.sandbox-conflict-' +
      new Date().toISOString().replace(/\D/g, '').slice(0, 14) +
      ext;
    fs.copyFileSync(viewFile, conflict);
    this.carry(hostFile, viewFile, false, stats, 'toView');
    stats.conflicts++;
    this.o.note?.('both sides changed ' + rel + ": kept yours, the sandbox's version is " + path.basename(conflict));
    record();
  }

  /** Copies (keeping the file time) or deletes on the other side. */
  private carry(from: string, to: string, deleted: boolean, stats: SyncStats, way: 'toView' | 'toHost'): void {
    if (deleted) {
      if (stamp(to)[0] < 0) return;
      if (way === 'toHost') {
        if (this.holdDeletes) throw new HeldDelete();
        this.toTrash(to);
      } else fs.rmSync(to, { force: true });
      this.pruneEmpty(path.dirname(to), way === 'toView' ? this.o.view : this.o.host);
      stats.deleted++;
      return;
    }
    // Never write through a link that is already there.
    try {
      if (fs.lstatSync(to).isSymbolicLink()) throw new Error('a link is in the way');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    const t = fs.statSync(from).mtime;
    fs.utimesSync(to, t, t);
    stats[way]++;
  }

  /** Before each move to the trash, folders older than TRASH_DAYS go, so it never grows without a limit. */
  private pruneTrash(): void {
    const trash = this.o.view + '.trash';
    const cutoff = trashStamp(new Date(Date.now() - TRASH_DAYS * 24 * 60 * 60 * 1000));
    let names: string[] = [];
    try {
      names = fs.readdirSync(trash);
    } catch {
      return; // No trash yet.
    }
    for (const name of names) {
      if (!/^\d{14}$/.test(name) || name >= cutoff) continue;
      try {
        safeRemove(path.join(trash, name), trash);
      } catch {
        // In use or protected: it stays; the next run tries again.
      }
    }
  }

  /** Moves a project file the sandbox deleted to <view>.trash\<time>\ so it can be brought back. */
  private toTrash(file: string): void {
    this.pruneTrash();
    const rel = path.relative(this.o.host, file);
    const stampDir = trashStamp(new Date());
    const kept = path.join(this.o.view + '.trash', stampDir, rel);
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    try {
      fs.renameSync(file, kept);
    } catch {
      // Another drive: copy, then remove (only after the copy worked).
      fs.copyFileSync(file, kept);
      fs.rmSync(file, { force: true });
    }
  }

  private pruneEmpty(dir: string, root: string): void {
    for (let d = dir; d.length > root.length && d.startsWith(root); d = path.dirname(d)) {
      try {
        if (fs.readdirSync(d).length) return;
        fs.rmdirSync(d);
      } catch {
        return;
      }
    }
  }

  /**
   * Keeps both sides in step while it runs: file events from both, batched every 300 ms, plus a full pass every
   * `fullEveryMs` to catch anything an event missed. Returns a function that stops it; `abandon` drops what is not
   * synced yet (a newer launch keeps the view).
   */
  watch(fullEveryMs = 60000): (abandon?: boolean) => void {
    const pending = new Set<string>();
    let timer: NodeJS.Timeout | undefined;
    const flush = (): void => {
      timer = undefined;
      const batch = [...pending];
      pending.clear();
      const s = this.syncChanged(batch);
      if (s.toHost || s.toView || s.deleted || s.conflicts)
        this.o.note?.(
          'synced: ' + s.toView + ' in, ' + s.toHost + ' out, ' + s.deleted + ' deleted, ' + s.conflicts + ' conflicts',
        );
    };
    const onEvent = (_event: string, file: string | Buffer | null): void => {
      if (!file) return;
      pending.add(String(file));
      timer ??= setTimeout(flush, 300);
    };
    const watchers = [this.o.host, this.o.view].map((dir) => fs.watch(dir, { recursive: true }, onEvent));
    const full = setInterval(() => {
      try {
        this.syncAll();
      } catch (e) {
        this.o.note?.('full sync failed: ' + (e instanceof Error ? e.message : String(e)));
      }
    }, fullEveryMs);
    return (abandon) => {
      watchers.forEach((w) => w.close());
      clearInterval(full);
      clearTimeout(timer);
      if (pending.size && !abandon) flush();
    };
  }
}
