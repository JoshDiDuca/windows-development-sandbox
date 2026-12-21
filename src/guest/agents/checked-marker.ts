// run\agent-checked.json: when the boot last checked an agent for updates, so the daemon's first session does not check
// again. An entry holds the time and a stamp of the agent's program (size and modified time): a changed program (an
// update was put in place) or an old entry means "check again". Pure apart from the file it is given.
import fs from 'node:fs';
import { z } from 'zod';
import { writeJsonAtomic } from '../../shared/io/json.js';

const MarkerSchema = z.record(z.string().max(64), z.object({ at: z.number(), stamp: z.string().max(64) }));

/** A check this recent, on the same program, is not repeated. */
export const CHECKED_MAX_AGE_MS = 10 * 60 * 1000;

/** Size and modified time of the agent's program, or null when it is not there. */
export function programStamp(file: string | null): string | null {
  if (!file) return null;
  try {
    const s = fs.statSync(file);
    return s.size + ':' + Math.round(s.mtimeMs);
  } catch {
    return null; // not installed: nothing to compare
  }
}

function read(file: string): z.infer<typeof MarkerSchema> {
  try {
    return MarkerSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return {}; // missing or damaged: the agent is checked again
  }
}

export function markChecked(file: string, agent: string, stamp: string, nowMs: number): void {
  try {
    writeJsonAtomic(file, { ...read(file), [agent]: { at: nowMs, stamp } });
  } catch {
    // Only an optimisation: without the marker the daemon checks again.
  }
}

export function recentlyChecked(
  file: string,
  agent: string,
  stamp: string,
  nowMs: number,
  maxAgeMs: number = CHECKED_MAX_AGE_MS,
): boolean {
  const entry = read(file)[agent];
  return entry !== undefined && entry.stamp === stamp && nowMs - entry.at >= 0 && nowMs - entry.at < maxAgeMs;
}
