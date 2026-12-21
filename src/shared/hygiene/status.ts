// What the hygiene watch (sandbox\csharp\Hygiene*.cs) tells the rest of the sandbox: the status file it rewrites every
// scan (disk level, the folders that grow, the programs an agent forgot) and where its files live. A hook of every
// agent reads this file after each tool call, so it is small, written aside and moved, and read with a hard size bound.
import path from 'node:path';
import { z } from 'zod';
import { readGuestValid } from '../io/bounded.js';

const SizedSchema = z.object({ path: z.string(), sizeGb: z.number() });

export const HygieneStatusSchema = z.object({
  updatedAt: z.string(),
  disk: z.object({
    freeGb: z.number(),
    totalGb: z.number(),
    level: z.enum(['ok', 'warn', 'low']),
    since: z.string(),
    growing: z.array(SizedSchema.extend({ grewGb: z.number(), minutes: z.number() })),
    largest: z.array(SizedSchema),
    cleaned: z.array(z.object({ path: z.string(), gb: z.number(), at: z.string() })),
  }),
  sessions: z.array(
    z.object({
      job: z.string(),
      session: z.string(),
      kind: z.enum(['agent', 'shell']),
      idle: z.array(
        z.object({
          pid: z.number(),
          start: z.string(),
          name: z.string(),
          minutes: z.number(),
          command: z.string(),
        }),
      ),
    }),
  ),
});

export type HygieneStatus = z.infer<typeof HygieneStatusSchema>;

/** A status file is a few KB; anything bigger is not ours. */
const MAX_STATUS_BYTES = 256 * 1024;

/** The folder of the watch's files (config, status, job markers): under ProgramData, outside every session's job. */
export function hygieneDir(stateDir: string): string {
  return path.join(stateDir, 'hygiene');
}

export function hygieneStatusFile(stateDir: string): string {
  return path.join(hygieneDir(stateDir), 'status.json');
}

/** The status, or null when it is missing, unreadable or older than `maxAgeMs` (a watch that stopped says nothing). */
export function readHygieneStatus(file: string, maxAgeMs: number, now: number = Date.now()): HygieneStatus | null {
  const status = readGuestValid(HygieneStatusSchema, file, MAX_STATUS_BYTES);
  if (!status) return null;
  const at = Date.parse(status.updatedAt);
  return Number.isFinite(at) && now - at <= maxAgeMs ? status : null;
}
