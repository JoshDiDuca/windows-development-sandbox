// Which local build folders the trimmer deletes when C: runs low. (Pure: the self-test loads this file.)
const GB = 1024 ** 3;

/** Trim when C: has less free than this, until it has TRIM_TARGET_BYTES. */
export const TRIM_BELOW_BYTES = 8 * GB;
export const TRIM_TARGET_BYTES = 12 * GB;
/** A folder with anything changed this recently may be a running build. */
export const TRIM_MIN_AGE_MS = 30 * 60 * 1000;

export interface BuildFolder {
  readonly path: string;
  /** The newest modified time of the folder and its first level. */
  readonly newestMs: number;
  readonly bytes: number;
}

/** The folders to delete: oldest first, none touched in the last 30 minutes, until `needBytes` is covered. */
export function pickTrim(entries: readonly BuildFolder[], now: number, needBytes: number): BuildFolder[] {
  const picked: BuildFolder[] = [];
  let covered = 0;
  const old = entries.filter((e) => now - e.newestMs >= TRIM_MIN_AGE_MS).sort((a, b) => a.newestMs - b.newestMs);
  for (const entry of old) {
    if (covered >= needBytes) break;
    picked.push(entry);
    covered += entry.bytes;
  }
  return picked;
}
