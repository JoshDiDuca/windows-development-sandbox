// After a sandbox that ended without closing the disk: which files may be wrong, and what each answer of the attach
// helper means (docs/design/build-disk-2026-12.md, "Attach problems", "Unclean end"). Pure: the self-test imports it.
import { z } from 'zod';

/** `.builddisk\state.json` on the disk: whether the last sandbox closed it, and when its last flush began. */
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
 * The files to delete: after a clean close none; with no readable state all of them; otherwise every file whose
 * last-write, creation or change time is later than the last flush minus a minute (a missing output is rebuilt, a
 * wrong one would be trusted).
 */
export function suspects(files: readonly FileTimes[], state: DiskState | null): string[] {
  if (state?.clean) return [];
  const flushedAt = state?.flushedAt ?? 0;
  const limit = flushedAt - FLUSH_MARGIN_MS;
  return files
    .filter((f) => state === null || Math.max(f.mtimeMs, f.birthtimeMs, f.ctimeMs) > limit)
    .map((f) => f.path);
}

/** Tries of an attach that is refused because the file is in use or access is denied. */
export const ATTACH_TRIES = 5;

export type AttachOutcome = 'ready' | 'retry' | 'withoutDisk' | 'remake' | 'chkdsk';

/**
 * What to do after the helper's exit code (0 done, 5 dirty, 7 in use or denied, 8 no usable volume): 7 retries and then
 * boots without the disk and never remakes it; 8 is proven damage; 5 runs chkdsk and remakes only when that fails;
 * anything else boots without the disk and leaves the file alone.
 */
export function attachOutcome(exitCode: number, attempt: number, chkdskFixed: boolean | null = null): AttachOutcome {
  if (exitCode === 0) return 'ready';
  if (exitCode === 7) return attempt < ATTACH_TRIES ? 'retry' : 'withoutDisk';
  if (exitCode === 8) return 'remake';
  if (exitCode === 5) return chkdskFixed === null ? 'chkdsk' : chkdskFixed ? 'ready' : 'remake';
  return 'withoutDisk';
}
