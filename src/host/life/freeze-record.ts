// One record per freeze this PC saw: what stopped, and the programs that had just started and not ended, the first
// suspects. Kept in <storage>\logs\freezes (the newest 20), outside the sandbox's reach, so freezes can be compared.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { plainText } from '../../core/util/index.js';
import { readValid, writeFileAtomic } from '../../shared/io/index.js';

/**
 * A program started this long before the freeze, and not ended when it came, is a suspect. The known freezes came 1 to
 * 70 s after the command that led to them.
 */
export const SUSPECT_MS = 180_000;
/** The folders are probed every second, so a freeze shows up to this much after it began. */
export const PROBE_MS = 1_000;
const MAX_SUSPECTS = 40;
const KEEP_RECORDS = 20;
/** Windows' own limit is 32,767. */
const MAX_CHARACTERS = 40_000;

const Utc = z
  .string()
  .max(30)
  .regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,7})?Z$/);

/** A program as the sandbox's recorder describes it (ProgramTable.cs). -1 characters: its length was not read. */
export const ProgramChangeSchema = z.object({
  n: z.number().int().nonnegative(),
  pid: z.number().int().nonnegative(),
  parent: z.number().int(),
  parentName: z.string().max(260),
  name: z.string().max(260),
  startedUtc: Utc,
  characters: z.number().int().min(-1).max(MAX_CHARACTERS),
  text: z.string().max(300),
  waits: z.string().max(400),
  endedUtc: Utc.optional(),
  exitCode: z.number().int().optional(),
});
export type ProgramChange = z.output<typeof ProgramChangeSchema>;

const SuspectSchema = z.object({
  pid: z.number(),
  name: z.string(),
  parent: z.string(),
  /** How long before the freeze it started. */
  beforeMs: z.number(),
  /** The real length of its command line; null: not recorded. */
  characters: z.number().nullable(),
  text: z.string(),
  /** How many of its threads waited inside Windows; null: no snapshot came. */
  kernelWaits: z.number().nullable(),
});
export type Suspect = z.output<typeof SuspectSchema>;

export const FreezeRecordSchema = z.object({
  v: z.literal(1),
  /** When it began, by this PC's clock. */
  at: Utc,
  data: z.string(),
  /** shares: the sandbox still answered and its shared folders did not. silent: it accepted a connection, no more. */
  kind: z.enum(['shares', 'silent']),
  stuck: z.array(z.string()),
  /** How many programs started in the 3 minutes before, the ended ones included. */
  started: z.number(),
  suspects: z.array(SuspectSchema),
});
export type FreezeRecord = z.output<typeof FreezeRecordSchema>;

/** Text from the sandbox on one line, without anything that can drive a terminal. */
export function oneLine(text: string, max = 260): string {
  return plainText(text)
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, max);
}

/** Threads waiting for something inside Windows itself, from "Executive=2 UserRequest=1". */
export function kernelWaits(waits: string): number | null {
  if (!waits) return null;
  let count = 0;
  for (const part of waits.split(' ')) {
    const [reason, n] = part.split('=');
    if (reason && /^(Executive|FreePage|PageIn|PageOut|SystemAllocation|VirtualMemory)$/.test(reason))
      count += Number(n) || 0;
  }
  return count;
}

/** Longest command line first; those without a length after them, the last to start first. */
export function sortSuspects(suspects: readonly Suspect[]): Suspect[] {
  return [...suspects]
    .sort(
      (a, b) =>
        (b.characters ?? -1) - (a.characters ?? -1) ||
        a.beforeMs - b.beforeMs ||
        (b.kernelWaits ?? 0) - (a.kernelWaits ?? 0),
    )
    .slice(0, MAX_SUSPECTS);
}

/** The programs started in the 3 minutes before `frozenAt` (the sandbox's clock), and those not ended by then. */
export function suspectsAt(
  programs: Iterable<ProgramChange>,
  frozenAt: number,
): Pick<FreezeRecord, 'started' | 'suspects'> {
  const near = [...programs].filter((p) => {
    const started = Date.parse(p.startedUtc);
    return started >= frozenAt - SUSPECT_MS && started <= frozenAt + PROBE_MS;
  });
  const running = near.filter((p) => p.endedUtc === undefined || Date.parse(p.endedUtc) > frozenAt + PROBE_MS);
  return {
    started: near.length,
    suspects: sortSuspects(
      running.map((p) => ({
        pid: p.pid,
        name: oneLine(p.name),
        parent: p.parentName ? oneLine(p.parentName) + ' ' + p.parent : '',
        beforeMs: Math.max(0, frozenAt - Date.parse(p.startedUtc)),
        characters: p.characters < 0 ? null : p.characters,
        text: oneLine(p.text),
        kernelWaits: kernelWaits(p.waits),
      })),
    ),
  };
}

export function freezeFolder(storageRoot: string): string {
  return path.join(storageRoot, 'logs', 'freezes');
}

/** The file of one freeze: its record (.json), or its log (.log, incident-log.ts). */
export function freezeFile(storageRoot: string, at: string, kind: 'json' | 'log'): string {
  return path.join(freezeFolder(storageRoot), 'freeze-' + at.replace(/[:.]/g, '-') + '.' + kind);
}

function recordFiles(storageRoot: string, kind: 'json' | 'log' = 'json'): string[] {
  try {
    return fs
      .readdirSync(freezeFolder(storageRoot))
      .filter((f) => /^freeze-[\w-]+\.(json|log)$/.test(f) && f.endsWith('.' + kind))
      .sort();
  } catch {
    // No folder yet: no freeze was recorded.
    return [];
  }
}

/** Writes (or replaces) the record of one freeze; its name is its time. The newest records and logs stay. */
export function saveFreeze(storageRoot: string, record: FreezeRecord): void {
  const folder = freezeFolder(storageRoot);
  fs.mkdirSync(folder, { recursive: true });
  writeFileAtomic(freezeFile(storageRoot, record.at, 'json'), JSON.stringify(record, null, 2));
  for (const kind of ['json', 'log'] as const)
    for (const old of recordFiles(storageRoot, kind).slice(0, -KEEP_RECORDS))
      fs.rmSync(path.join(folder, old), { force: true });
}

/** The kept records, oldest first; one that is not valid is left out. */
export function readFreezes(storageRoot: string): FreezeRecord[] {
  return recordFiles(storageRoot).flatMap((f) => {
    const record = readValid(FreezeRecordSchema, path.join(freezeFolder(storageRoot), f));
    return record ? [record] : [];
  });
}
