// When claude-mem's databases are worth saving (pure: the rule is tested on its own).

/** The longest the saved copy may lag behind a database that never goes quiet. */
export const MAX_UNSAVED_MS = 10 * 60 * 1000;

export interface SaveState {
  /** The fingerprint of the databases at the last save (null: not saved yet). */
  readonly saved: string | null;
  /** The fingerprint at the last look (null: not looked yet). */
  readonly seen: string | null;
  /** When the last save happened (the start of the process counts: the store was just restored). */
  readonly savedAt: number;
}

/**
 * Save when the databases changed and have been quiet since the last look, or when the last save is 10 min old, or when
 * forced (session end, shutdown); never when nothing changed since the last save. After every look the caller sets
 * `seen = fingerprint`; after a save `saved = fingerprint` and `savedAt = now`.
 */
export function shouldSave(s: SaveState, fingerprint: string, now: number, force: boolean): boolean {
  if (fingerprint === s.saved) return false;
  if (force) return true;
  if (fingerprint === s.seen) return true;
  return now - s.savedAt >= MAX_UNSAVED_MS;
}
