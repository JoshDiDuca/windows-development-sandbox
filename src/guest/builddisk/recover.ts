// After a sandbox that ended without closing the disk: which files may be wrong, and what each answer of the attach
// helper means (docs/design/build-disk-2026-12.md, "Attach problems", "Unclean end"). Pure: the self-test imports it.
import { z } from 'zod';

/** `.builddisk\state.json` (and `state.prev.json`): did the last sandbox close the disk, and when a flush began. */
export const StateSchema = z.object({ clean: z.boolean(), flushedAt: z.number() });
export type DiskState = z.output<typeof StateSchema>;

/** A file's times in milliseconds (Node's stat). */
export interface FileTimes {
  readonly path: string;
  readonly mtimeMs: number;
  readonly birthtimeMs: number;
  readonly ctimeMs: number;
}

/** Files written this long before the last flush may not have reached the disk with it. */
export const FLUSH_MARGIN_MS = 60000;

/**
 * Of the two state copies (written alternately, so a kill can tear at most one) the newer readable one; null when
 * neither can be read. A clean close and an unclean flush with the same time: the unclean one (the safer answer).
 */
export function pickState(a: DiskState | null, b: DiskState | null): DiskState | null {
  if (!a || !b) return a ?? b;
  if (a.flushedAt === b.flushedAt) return a.clean ? b : a;
  return a.flushedAt > b.flushedAt ? a : b;
}

/**
 * The state to recover by: the picked copy, else (both torn or missing, but the disk has been used) a state made from
 * the time `.builddisk` last changed, which is when the last state write began. Null: nothing says the disk was used
 * (recovery is skipped and logged; it never deletes "everything").
 */
export function effectiveState(picked: DiskState | null, metaChangedMs: number | null): DiskState | null {
  if (picked) return picked;
  return metaChangedMs === null ? null : { clean: false, flushedAt: metaChangedMs };
}

/**
 * The files to delete: after a clean close none; otherwise every file whose last-write, creation or change time is
 * later than the last flush minus a minute (a missing output is rebuilt, a wrong one would be trusted). `notAfterMs`
 * keeps files this boot or a new build wrote out of it.
 */
export function suspects(files: readonly FileTimes[], state: DiskState | null, notAfterMs = Infinity): string[] {
  if (!state || state.clean) return [];
  const limit = state.flushedAt - FLUSH_MARGIN_MS;
  return files
    .filter((f) => {
      const newest = Math.max(f.mtimeMs, f.birthtimeMs, f.ctimeMs);
      return newest > limit && newest < notAfterMs;
    })
    .map((f) => f.path);
}

/** Recovery would delete this much of a big disk: making it new is faster than the deletes and gives the space back. */
export const REMAKE_SHARE = 0.5;
export const REMAKE_MIN_FILES = 20_000;
export function remakeInstead(suspectCount: number, totalFiles: number): boolean {
  return totalFiles >= REMAKE_MIN_FILES && suspectCount > totalFiles * REMAKE_SHARE;
}

/** Tries of an attach that is refused because the file is in use or access is denied (or the volume is slow). */
export const ATTACH_TRIES = 5;
/** Tries when the disk attached but its volume was slow to appear (a detach is needed before each). */
export const SLOW_TRIES = 3;

export type AttachOutcome = 'ready' | 'retry' | 'withoutDisk' | 'remake' | 'chkdsk';
/** What chkdsk said: it fixed the volume, found errors it could not fix, or could not tell (never ran, timed out). */
export type ChkdskResult = 'fixed' | 'damaged' | 'unknown';

/**
 * What to do after the helper's exit code (0 done, 5 dirty, 7 in use or denied, 8 proven damage, 9 volume slow): 7
 * and 9
 * retry and then boot without the disk and never remake it; 8 is proven damage; 5 runs chkdsk and remakes only when
 * chkdsk says it found errors it could not fix; anything else boots without the disk and leaves the file alone.
 */
export function attachOutcome(exitCode: number, attempt: number, chkdsk: ChkdskResult | null = null): AttachOutcome {
  if (exitCode === 0) return 'ready';
  if (exitCode === 7) return attempt < ATTACH_TRIES ? 'retry' : 'withoutDisk';
  if (exitCode === 9) return attempt < SLOW_TRIES ? 'retry' : 'withoutDisk';
  if (exitCode === 8) return 'remake';
  if (exitCode === 5)
    return chkdsk === null ? 'chkdsk' : chkdsk === 'fixed' ? 'ready' : chkdsk === 'damaged' ? 'remake' : 'withoutDisk';
  return 'withoutDisk';
}

/** chkdsk /f /x: 0 no errors, 1 errors fixed, 3 errors it could not fix; anything else (timeout, no start): unknown. */
export function chkdskResult(exitCode: number): ChkdskResult {
  if (exitCode === 0 || exitCode === 1) return 'fixed';
  return exitCode === 3 ? 'damaged' : 'unknown';
}
