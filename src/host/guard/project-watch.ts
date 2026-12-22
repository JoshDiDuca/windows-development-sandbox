// One recursive watch per project folder, shared by everything on this PC that follows its changes (the marks, the
// audit log). The folder is mapped into the sandbox, so this PC holds it open once, not once per feature.
import fs from 'node:fs';
import path from 'node:path';

export interface ProjectListener {
  /** A file or folder changed (`file`: its path inside the project). */
  readonly changed: (event: fs.WatchEventType, file: string) => void;
  /**
   * More changed at once than Windows could hold: it dropped the names of some changes made since `since` (ms, when
   * the watch started).
   */
  readonly missed: (since: number) => void;
}

interface Shared {
  readonly watcher: fs.FSWatcher;
  readonly listeners: Set<ProjectListener>;
}

const open = new Map<string, Shared>();

/** How many folders are watched now (for tests). */
export function watchedProjects(): number {
  return open.size;
}

/**
 * Follows a folder and everything below it until the returned function is called; the last listener to go closes the
 * watch. Throws when the folder cannot be watched (it is gone).
 */
export function watchProject(folder: string, listener: ProjectListener): () => void {
  const key = path.resolve(folder).toLowerCase();
  let shared = open.get(key);
  if (!shared) {
    const listeners = new Set<ProjectListener>();
    const since = Date.now();
    const watcher = fs.watch(folder, { recursive: true }, (event, file) => {
      // No name is how Node passes on that Windows' buffer overflowed.
      for (const each of [...listeners])
        if (file) each.changed(event, file);
        else each.missed(since);
    });
    shared = { watcher, listeners };
    open.set(key, shared);
  }
  const mine = shared;
  mine.listeners.add(listener);
  return () => {
    if (!mine.listeners.delete(listener) || mine.listeners.size) return;
    mine.watcher.close();
    open.delete(key);
  };
}
