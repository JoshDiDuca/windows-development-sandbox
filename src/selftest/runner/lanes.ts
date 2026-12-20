// Which suites run where (pure): the live and timing lanes one at a time, everything else spread over the pool.
import os from 'node:os';
import type { Suite } from '../support/suite.js';

export interface Lane {
  readonly kind: 'pool' | 'timing' | 'live';
  readonly suites: readonly string[];
}

export interface LanePlan {
  readonly pool: readonly Lane[];
  readonly timing: Lane | null;
  readonly live: Lane | null;
  /** The live and timing lanes start with the pool (big enough machine) instead of after it. */
  readonly alongside: boolean;
}

/** Seconds a suite took on a machine where nothing is known yet. */
const FALLBACK_SECONDS: Readonly<Record<string, number>> = {
  contained: 70,
  'live-folders': 42,
  sharing: 39,
  'storage-helper': 31,
  'ps-variables': 20,
  credentials: 16,
  hcs: 16,
  install: 14,
  'update-service': 10,
};

/** One lane child (the CLI and the suites loaded, csc and ConPTY on top for live suites). */
const LANE_BYTES = 700 * 1024 * 1024;
/** The live and timing lanes only run beside the pool when this much memory is free. */
const ALONGSIDE_FREE_BYTES = 6 * 1024 * 1024 * 1024;

/** Lanes in the pool: the setting, else up to 3 below the core count, and never more than free memory carries. */
export function workerCount(
  env: NodeJS.ProcessEnv = process.env,
  cpus: number = os.cpus().length,
  freeBytes: number = os.freemem(),
): number {
  const set = Number(env.SANDBOX_TEST_WORKERS);
  if (Number.isInteger(set) && set >= 1 && set <= 8) return set;
  const byMemory = Math.max(1, Math.floor(freeBytes / LANE_BYTES) - 1);
  return Math.min(3, Math.max(1, cpus - 2), byMemory);
}

/** Every suite goes in exactly one lane. `timings` are the seconds of the last run. */
export function planLanes(
  suites: readonly Suite[],
  workers: number,
  timings: Readonly<Record<string, number>> = {},
  cpus: number = os.cpus().length,
  onGitHub: boolean = process.env.GITHUB_ACTIONS === 'true',
  freeBytes: number = os.freemem(),
): LanePlan {
  const live = suites.filter((s) => s.live || s.lane === 'live').map((s) => s.name);
  const timing = suites.filter((s) => !(s.live || s.lane === 'live') && s.lane === 'timing').map((s) => s.name);
  const rest = suites.filter((s) => !s.live && !s.lane);
  const weight = (s: Suite): number => timings[s.name] ?? FALLBACK_SECONDS[s.name] ?? 1;
  // Longest first, each into the emptiest bucket (LPT).
  const sorted = [...rest].sort((a, b) => weight(b) - weight(a));
  const buckets = Array.from({ length: Math.max(1, Math.min(workers, sorted.length || 1)) }, () => ({
    seconds: 0,
    names: [] as string[],
  }));
  for (const s of sorted) {
    const target = buckets.reduce((best, b) => (b.seconds < best.seconds ? b : best));
    target.names.push(s.name);
    target.seconds += weight(s);
  }
  return {
    pool: buckets.filter((b) => b.names.length).map((b) => ({ kind: 'pool', suites: b.names })),
    timing: timing.length ? { kind: 'timing', suites: timing } : null,
    live: live.length ? { kind: 'live', suites: live } : null,
    alongside: cpus >= 8 && !onGitHub && freeBytes > ALONGSIDE_FREE_BYTES,
  };
}
