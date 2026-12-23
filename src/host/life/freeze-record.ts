// One record per freeze this PC saw: what stopped, and the programs that had just started and not ended, the first
// suspects. Kept in <storage>\logs\freezes\<data>, outside the sandbox's reach, so freezes can be compared. Each data
// folder has places of its own, and short stalls have theirs: neither can push out a real freeze of this project.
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
/** Suspects that only a later answer told of; those from the start keep their places. */
const MAX_LATER = 20;
/** A stall that was over within a minute is a slow folder, not a freeze: it has places of its own. */
export const SHORT_MS = 60_000;
const KEEP_FREEZES = 20;
const KEEP_SHORT = 5;
/** The sandbox's clock and its probes are read a moment apart: marks this close are the same freeze. */
const SAME_MARK_MS = 2_000;
/** Windows' own limit is 32,767. */
const MAX_CHARACTERS = 40_000;

const Ms = z.number().nonnegative();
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
  /** By the recorder's own clock, which no change of the time of day moves. */
  startedMs: Ms,
  characters: z.number().int().min(-1).max(MAX_CHARACTERS),
  /** Its form only ("-c ...; 412 lines; heredoc"), never what the command said. */
  text: z.string().max(300),
  waits: z.string().max(400),
  endedUtc: Utc.optional(),
  endedMs: Ms.optional(),
  exitCode: z.number().int().optional(),
});
export type ProgramChange = z.output<typeof ProgramChangeSchema>;

const SuspectSchema = z.object({
  /** The recorder's number of this start; 0: from a log without numbers. */
  n: z.number(),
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
  /** Which freeze this is, whatever the clocks do: the launch, and the moment by the recorder's own clock. */
  launchId: z.string(),
  markMs: Ms,
  /**
   * shares: the sandbox still answered and its shared folders did not. silent: it accepted a connection, no more.
   * stopped: no connection any more, and nobody had closed it.
   */
  kind: z.enum(['shares', 'silent', 'stopped']),
  /** What did not answer; beforeMs: how long before the freeze that probe had got stuck (below 0: after it). */
  stuck: z.array(z.object({ name: z.string(), beforeMs: z.number() })),
  /** How long it is known to have lasted. */
  lastedMs: Ms,
  /** again: everything answered again. closed: closed in order. stopped: the sandbox was gone. None: not known. */
  end: z.enum(['again', 'closed', 'stopped']).optional(),
  /** What this PC found out about the end. */
  cause: z.string().optional(),
  /** How many programs started in the 3 minutes before, the ended ones included. */
  started: z.number(),
  suspects: z.array(SuspectSchema),
});
export type FreezeRecord = z.output<typeof FreezeRecordSchema>;

/** Whether a probe of the recorder (Program.cs names them) is one of a folder of this PC. */
export function isSharedFolder(probe: string): boolean {
  return probe === 'data folder' || probe.startsWith('folder ');
}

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
  return [...suspects].sort(
    (a, b) =>
      (b.characters ?? -1) - (a.characters ?? -1) ||
      a.beforeMs - b.beforeMs ||
      (b.kernelWaits ?? 0) - (a.kernelWaits ?? 0),
  );
}

const startedNear = (p: ProgramChange, mark: number): boolean =>
  p.startedMs >= mark - SUSPECT_MS && p.startedMs <= mark + PROBE_MS;

const stillRan = (p: ProgramChange, mark: number): boolean => p.endedMs === undefined || p.endedMs > mark + PROBE_MS;

function toSuspect(p: ProgramChange, mark: number): Suspect {
  return {
    n: p.n,
    pid: p.pid,
    name: oneLine(p.name),
    parent: p.parentName ? oneLine(p.parentName) + ' ' + p.parent : '',
    beforeMs: Math.max(0, mark - p.startedMs),
    characters: p.characters < 0 ? null : p.characters,
    text: oneLine(p.text),
    kernelWaits: kernelWaits(p.waits),
  };
}

/** The programs started in the 3 minutes before `mark` (the recorder's clock), and those not ended by then. */
export function suspectsAt(
  programs: Iterable<ProgramChange>,
  mark: number,
): Pick<FreezeRecord, 'started' | 'suspects'> {
  const near = [...programs].filter((p) => startedNear(p, mark));
  const running = near.filter((p) => stillRan(p, mark)).map((p) => toSuspect(p, mark));
  return { started: near.length, suspects: sortSuspects(running).slice(0, MAX_SUSPECTS) };
}

/**
 * The suspects with what a later answer adds: a length or waits that were not known, and programs not told of before.
 * Nobody leaves and nothing known changes, whatever the sandbox says once it is frozen.
 */
export function addToSuspects(
  record: Pick<FreezeRecord, 'started' | 'suspects' | 'markMs'>,
  changes: readonly ProgramChange[],
): Pick<FreezeRecord, 'started' | 'suspects'> {
  const { markMs } = record;
  const later = new Map(changes.map((p) => [p.n, p]));
  const kept = record.suspects.map((s) => {
    const p = later.get(s.n);
    later.delete(s.n);
    if (!p) return s;
    const now = toSuspect(p, markMs);
    return {
      ...s,
      ...(s.characters === null ? { characters: now.characters, text: now.text } : {}),
      kernelWaits: s.kernelWaits ?? now.kernelWaits,
    };
  });
  const added = [...later.values()].filter((p) => startedNear(p, markMs) && stillRan(p, markMs));
  const room = Math.max(0, MAX_SUSPECTS + MAX_LATER - kept.length);
  const joined = sortSuspects(added.map((p) => toSuspect(p, markMs))).slice(0, room);
  return { started: record.started + joined.length, suspects: sortSuspects([...kept, ...joined]) };
}

export function freezeFolder(storageRoot: string): string {
  return path.join(storageRoot, 'logs', 'freezes');
}

/** The file of one freeze: its record (.json), or its log (.log, incident-log.ts). */
export function freezeFile(
  storageRoot: string,
  freeze: Pick<FreezeRecord, 'at' | 'data'>,
  kind: 'json' | 'log',
): string {
  return path.join(freezeFolder(storageRoot), freeze.data, 'freeze-' + freeze.at.replace(/[:.]/g, '-') + '.' + kind);
}

function namesIn(folder: string, pattern: RegExp): string[] {
  try {
    return fs
      .readdirSync(folder)
      .filter((f) => pattern.test(f))
      .sort();
  } catch {
    // No folder yet: no freeze was recorded.
    return [];
  }
}

const isShort = (r: FreezeRecord): boolean => r.lastedMs < SHORT_MS && r.end !== 'stopped';

/** Writes (or replaces) the record of one freeze; its name is its time. The newest of its project stay. */
export function saveFreeze(storageRoot: string, record: FreezeRecord): void {
  const file = freezeFile(storageRoot, record, 'json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(record, null, 2));
  const all = readFreezes(storageRoot, record.data);
  const stay = new Set(
    [
      record,
      ...all.filter((r) => !isShort(r)).slice(-KEEP_FREEZES),
      ...all.filter((r) => isShort(r)).slice(-KEEP_SHORT),
    ].flatMap((r) => [freezeFile(storageRoot, r, 'json'), freezeFile(storageRoot, r, 'log')]),
  );
  for (const name of namesIn(path.dirname(file), /^freeze-[\w-]+\.(json|log)$/)) {
    const old = path.join(path.dirname(file), name);
    if (!stay.has(old)) fs.rmSync(old, { force: true });
  }
}

/** The kept records, oldest first; one that is not valid is left out. `data`: of that data folder only. */
export function readFreezes(storageRoot: string, data?: string): FreezeRecord[] {
  const root = freezeFolder(storageRoot);
  const found = (data === undefined ? namesIn(root, /./) : [data]).flatMap((owner) =>
    namesIn(path.join(root, owner), /^freeze-[\w-]+\.json$/).flatMap((f) => {
      const record = readValid(FreezeRecordSchema, path.join(root, owner, f));
      return record?.data === owner ? [record] : [];
    }),
  );
  return found.sort((a, b) => a.at.localeCompare(b.at));
}

/** A probe that does not answer, and since when by the recorder's own clock. */
export interface StuckProbe {
  readonly name: string;
  readonly sinceMs: number;
}

/**
 * The record of this freeze when it is on file already: the same launch, and a folder stuck since the same moment by
 * the recorder's own clock. No `folders` (it does not answer any more): the launch's freeze that has no end yet.
 */
export function findFreeze(
  storageRoot: string,
  freeze: Pick<FreezeRecord, 'data' | 'launchId'>,
  folders: readonly StuckProbe[],
): FreezeRecord | undefined {
  const same = (r: FreezeRecord): boolean =>
    folders.some((f) =>
      r.stuck.some((s) => s.name === f.name && Math.abs(r.markMs - s.beforeMs - f.sinceMs) < SAME_MARK_MS),
    );
  return readFreezes(storageRoot, freeze.data)
    .filter((r) => r.launchId === freeze.launchId && (folders.length ? same(r) : r.end === undefined))
    .at(-1);
}
