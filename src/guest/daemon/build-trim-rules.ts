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

/**
 * When to trim a volume and down to how much free space. C: uses the fixed numbers above; the build disk uses its own
 * size (its cap, `storage.buildDisk.maxGb`): trim under 6 % free (at least 8 GB), down to 10 % (at least 12 GB).
 * Both never ask for more than half the volume, so a small disk is not emptied every time.
 */
export function trimLimits(totalBytes: number, onBuildDisk: boolean): { below: number; target: number } {
  if (!onBuildDisk) return { below: TRIM_BELOW_BYTES, target: TRIM_TARGET_BYTES };
  const half = totalBytes / 2;
  return {
    below: Math.min(half, Math.max(TRIM_BELOW_BYTES, totalBytes * 0.06)),
    target: Math.min(half, Math.max(TRIM_TARGET_BYTES, totalBytes * 0.1)),
  };
}
