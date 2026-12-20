// What "heavy load" means, decided once for the host watchdog and the guest governor (pure, no I/O). Builds run at full
// speed, like on a PC: memory that runs short goes to a paging file that grows. Only at the very edge of memory (the
// EDGE rule below) are build programs lowered in priority or, last of all, the biggest growing one waits.

export type LoadProfile = 'normal' | 'gentle';

/** The PC watchdog: when this PC itself is low. */
export interface HostThresholds {
  /** Low when available RAM is below max(this, availableShare of total RAM)... */
  readonly availableMinMb: number;
  readonly availablePercent: number;
  /** ...or available commit is below this share of the commit limit (percent)... */
  readonly commitAvailablePercent: number;
  /** ...or below half the reserveHostMb. Recovered above 1.25 times each limit for `calmSamples` samples. */
  readonly calmSamples: number;
  /** The disks' queue length (all together) at or above this for diskSeconds: builds writing through mapped folders. */
  readonly diskQueue: number;
  readonly diskSeconds: number;
}

export const HOST_THRESHOLDS: HostThresholds = {
  availableMinMb: 4096,
  availablePercent: 12,
  commitAvailablePercent: 15,
  calmSamples: 3,
  diskQueue: 32,
  diskSeconds: 40,
};

/** The CPU cap the sandbox runs with (percent; null = none). The profile is kept for callers; it changes nothing. */
export function effectiveCpuLimit(cpuLimit: 'none' | number, _profile?: LoadProfile): number | null {
  return cpuLimit === 'none' ? null : cpuLimit;
}

/**
 * The build budget of the whole sandbox: how many compile jobs fit together (about 3 GB each after 6 GB for Windows,
 * the agents and their tools), never more than the processors the sandbox may use.
 */
export function buildJobs(cpus: number, memoryGb: number): number {
  return Math.max(2, Math.min(cpus, Math.floor((memoryGb - 6) / 3)));
}

/** Links that may run at once in the whole sandbox ("auto"): one per 3 GB after 6 GB, 2 to 8. */
export function linkSlotsFor(memoryGb: number): number {
  return Math.max(2, Math.min(8, Math.floor((memoryGb - 6) / 3)));
}

/** The processors the sandbox's programs may use with a CPU cap of `percent` (affinity): at least 2. */
export function usableCpus(cpus: number, percent: number | null): number {
  if (percent === null || percent >= 100) return cpus;
  return Math.max(2, Math.min(cpus, Math.floor((cpus * percent) / 100)));
}

/** Cargo jobs for one more agent session: what fits the memory and CPUs, shared with the sessions already building. */
export function cargoJobs(cpus: number, memoryGb: number, sessions: number): number {
  const byCpu = Math.max(2, Math.min(8, Math.floor(cpus / 4)));
  const byMemory = Math.max(1, Math.floor(memoryGb / 4));
  const jobs = Math.min(byCpu, byMemory);
  return Math.max(1, Math.min(jobs, Math.floor(buildJobs(cpus, memoryGb) / Math.max(1, sessions))));
}

/** C: needs this much free at boot for rust.targetDir "auto" to build on the sandbox's own disk. */
export const LOCAL_TARGET_MIN_BYTES = 25 * 1024 ** 3;

/**
 * rust.targetDir: "auto" becomes "local" when C: has 25 GB free, else "separate" with a warning (every object file is
 * then written through the mapped workspace, which can overload this PC's disk). Other values stay as set.
 */
export function chooseTargetDir(
  targetDir: string,
  freeBytes: number,
): { readonly targetDir: string; readonly warning?: string } {
  if (targetDir !== 'auto') return { targetDir };
  if (freeBytes >= LOCAL_TARGET_MIN_BYTES) return { targetDir: 'local' };
  return {
    targetDir: 'separate',
    warning:
      "Rust builds write through the mapped workspace; this can overload your PC's disk (C: has less than 25 GB free for a local build folder)",
  };
}

/**
 * The cargo variable that names the linker of a Rust host (`x86_64-pc-windows-msvc` ->
 * `CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER`).
 */
export function cargoLinkerVar(host: string): string {
  return 'CARGO_TARGET_' + host.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_LINKER';
}

/** The plain sentence for "only the edge actions are off" (sandbox.pressureResponse is off). */
export const MEMORY_PROTECTION_OFF =
  'Memory protection is off (sandbox.pressureResponse): memory is still measured, but builds are never held and the paging file does not grow';

/** The warning to show, or null when memory protection is on. */
export function memoryProtectionWarning(pressureResponse: boolean): string | null {
  return pressureResponse ? null : MEMORY_PROTECTION_OFF;
}

/**
 * The edge rule (memgov.exe mirrors holdBelow, holdUntil and releaseMs, and PageFile.cs the disk numbers: keep them
 * equal). f = free commit in percent of the commit limit, sampled every 2 s.
 *  - f < growBelow: the paging file grows by growStepMb (at most once per growEveryMs, C: keeps keepDiskFreeMb free).
 *  - f < hintBelow for hintSamples samples in a row: build programs get below-normal CPU and low memory priority,
 *    until f > hintClearAbove. Nothing is suspended.
 *  - f < holdBelow (growth exhausted): the biggest growing build program waits, until f >= holdUntil; then they go on
 *    one at a time, releaseMs apart.
 */
export const EDGE = {
  growBelow: 12,
  growStepMb: 4096,
  growEveryMs: 20000,
  keepDiskFreeMb: 10240,
  hintBelow: 8,
  hintClearAbove: 12,
  hintSamples: 3,
  holdBelow: 3,
  holdUntil: 6,
  releaseMs: 2000,
} as const;

export type EdgeLevel = 'ok' | 'hint' | 'hold';

/** The edge level for this sample. `lowSamples` counts the samples in a row (this one included) under hintBelow. */
export function edgeLevel(freePercent: number, previous: EdgeLevel, lowSamples: number): EdgeLevel {
  if (freePercent < EDGE.holdBelow || (previous === 'hold' && freePercent < EDGE.holdUntil)) return 'hold';
  if (
    (lowSamples >= EDGE.hintSamples && freePercent < EDGE.hintBelow) ||
    (previous !== 'ok' && freePercent <= EDGE.hintClearAbove)
  )
    return 'hint';
  return 'ok';
}

/**
 * The paging file size to grow to (MB), or null. Like a system-managed paging file the sandbox's grows when free commit
 * runs low: by growStepMb, never past the RAM size, and only while C: keeps keepDiskFreeMb free afterwards.
 */
export function pageFileGrowth(input: {
  readonly freeCommitPercent: number;
  readonly pageFileMb: number;
  readonly ramMb: number;
  readonly diskFreeMb: number;
  readonly lastGrowAt: number;
  readonly now: number;
}): number | null {
  if (input.freeCommitPercent >= EDGE.growBelow) return null;
  if (input.now - input.lastGrowAt < EDGE.growEveryMs) return null;
  const size = Math.floor(Math.min(input.pageFileMb + EDGE.growStepMb, input.ramMb) / 1024) * 1024;
  if (size <= input.pageFileMb) return null;
  return input.diskFreeMb - (size - input.pageFileMb) >= EDGE.keepDiskFreeMb ? size : null;
}

/** A build program of the agents' job as the edge rule sees it. */
export interface LevelCandidate {
  readonly pid: number;
  readonly privateMb: number;
  /** MB it grew since memgov last looked a few seconds ago (negative when it shrank). */
  readonly grewMb: number;
}

/** The program to hold: the biggest of those still growing (by at least minGrowMb), whatever its age; null if none. */
export function pickGrowing(candidates: readonly LevelCandidate[], minGrowMb = 16): number | null {
  let best: LevelCandidate | null = null;
  for (const c of candidates) {
    if (c.grewMb < minGrowMb) continue;
    if (!best || c.privateMb > best.privateMb || (c.privateMb === best.privateMb && c.pid < best.pid)) best = c;
  }
  return best ? best.pid : null;
}

/** The smallest headroom the agents' job leaves the rest of the sandbox, and its share of the commit limit. */
export const BACKSTOP_MIN_HEADROOM_MB = 1024;
export const BACKSTOP_HEADROOM_PERCENT = 2;

/**
 * The last-resort limit of the agents' job: the commit limit minus what everything outside the job uses now minus the
 * headroom. At least the job's own size (it never has to give memory back, it just cannot grow). A build that reaches
 * it gets an out-of-memory error, as on a PC at 100 % commit, instead of the guest crashing.
 */
export function backstopLimitMb(input: {
  readonly commitLimitMb: number;
  readonly commitUsedMb: number;
  readonly jobMb: number;
  readonly headroomMb?: number;
}): number {
  const headroom =
    input.headroomMb ?? Math.max(BACKSTOP_MIN_HEADROOM_MB, (input.commitLimitMb * BACKSTOP_HEADROOM_PERCENT) / 100);
  const outside = Math.max(0, input.commitUsedMb - input.jobMb);
  const room = Math.floor(input.commitLimitMb - outside - headroom);
  return Math.max(input.jobMb, room);
}
