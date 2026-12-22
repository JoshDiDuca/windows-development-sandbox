// Freezes in a host-flight log written before freeze records existed. It names the programs but cut their command
// lines at 200 characters without saying how long they were, so the length of every suspect is "not recorded".
import {
  isSharedFolder,
  kernelWaits,
  oneLine,
  PROBE_MS,
  sortSuspects,
  SUSPECT_MS,
  type FreezeRecord,
  type Suspect,
} from './freeze-record.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LINE = 1200;
const LINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) (.*)$/;
const STUCK = /^sandbox (\d\d:\d\d:\d\d) \| STUCK: ([^;]*)/;
const PENDING = /^(.+) pending (\d+(?:\.\d+)?) s\b/;
const CHANGE = /^snapshot {3}(\d\d:\d\d:\d\d) ([+-]) (\d+) (\S+) ?(.*)$/;
const PROGRAM = /^snapshot {3}(\d+) .*? since \d\d:\d\d:\d\d \[([^\]]*)\]/;
const SHARES = 'VERDICT: the sandbox still answers, its shared folders do not: ';
/** How a helper's log starts; with the second part, that helper keeps a record of each freeze itself. */
export const NEW_RUN = 'the PC helper started watching';
export const KEEPS_RECORDS = ' and keeps a record of each freeze';

interface Started extends Suspect {
  readonly endedBeforeMs: number | null;
}

interface Seen {
  /** The sandbox's time of day (ms) when the first probe got stuck. */
  readonly frozen: number;
  readonly stuck: FreezeRecord['stuck'];
  readonly started: Map<number, Started>;
  readonly waits: Map<number, string>;
  /** By this PC's clock, once the verdict confirmed it. */
  at: string | null;
}

function timeOfDay(text: string): number {
  const [h = 0, m = 0, s = 0] = text.split(':').map(Number);
  return ((h * 60 + m) * 60 + s) * 1000;
}

/** How long `earlier` was before `later`, two times of day, across midnight too. */
function apart(later: number, earlier: number): number {
  const ms = (((later - earlier) % DAY_MS) + DAY_MS) % DAY_MS;
  return ms > DAY_MS / 2 ? ms - DAY_MS : ms;
}

function pendingIn(text: string, separator: string): { name: string; ms: number }[] {
  return text.split(separator).flatMap((part) => {
    const m = PENDING.exec(part.trim());
    return m ? [{ name: oneLine(m[1]!), ms: Number(m[2]) * 1000 }] : [];
  });
}

/** How long the shared folders were stuck; what hangs beside them can have hung for long before. */
function longest(pending: readonly { name: string; ms: number }[]): number {
  const folders = pending.filter((p) => isSharedFolder(p.name));
  return Math.max(0, ...(folders.length ? folders : pending).map((p) => p.ms));
}

/** The freezes a log tells of, in its order: a STUCK line that this PC's verdict then confirmed. */
export function freezesInLog(log: string, data: string): FreezeRecord[] {
  const found: FreezeRecord[] = [];
  let seen: Seen | null = null;
  let recorded = false;
  for (const raw of log.split(/\r?\n/)) {
    const [, at, text] = LINE.exec(raw.slice(0, MAX_LINE)) ?? [];
    if (!at || text === undefined) continue;
    const stuck = STUCK.exec(text);
    if (stuck || text.startsWith(NEW_RUN)) {
      if (seen?.at) found.push(toRecord(seen, seen.at, data));
      if (!stuck) recorded = text.includes(KEEPS_RECORDS);
      // Where records are kept, they alone say which freezes there were: a short stall that left is not one.
      seen = stuck && !recorded ? start(stuck[1]!, stuck[2]!) : null;
    } else if (seen) read(seen, at, text);
  }
  if (seen?.at) found.push(toRecord(seen, seen.at, data));
  return found;
}

function start(clock: string, beats: string): Seen {
  const pending = pendingIn(beats, ',');
  return {
    frozen: timeOfDay(clock) - longest(pending),
    stuck: pending.map((p) => ({ name: p.name, beforeMs: p.ms - longest(pending) })),
    started: new Map(),
    waits: new Map(),
    at: null,
  };
}

function read(seen: Seen, at: string, text: string): void {
  if (text.startsWith(SHARES)) {
    seen.at ??= new Date(Date.parse(at) - longest(pendingIn(text.slice(SHARES.length), ';'))).toISOString();
    return;
  }
  const change = CHANGE.exec(text);
  if (change) {
    const beforeMs = apart(seen.frozen, timeOfDay(change[1]!));
    const pid = Number(change[3]);
    if (change[2] === '-') {
      const known = seen.started.get(pid);
      if (known) seen.started.set(pid, { ...known, endedBeforeMs: beforeMs });
    } else if (beforeMs <= SUSPECT_MS && beforeMs >= -PROBE_MS)
      seen.started.set(pid, {
        n: 0,
        pid,
        name: oneLine(change[4]!),
        parent: '',
        beforeMs: Math.max(0, beforeMs),
        characters: null,
        text: oneLine(change[5]!),
        kernelWaits: null,
        endedBeforeMs: null,
      });
    return;
  }
  const program = PROGRAM.exec(text);
  if (program) seen.waits.set(Number(program[1]), program[2]!);
}

function toRecord(seen: Seen, at: string, data: string): FreezeRecord {
  const running = [...seen.started.values()].filter((p) => p.endedBeforeMs === null || p.endedBeforeMs < -PROBE_MS);
  return {
    v: 1,
    at,
    data,
    launchId: '',
    markMs: 0,
    kind: 'shares',
    stuck: [...seen.stuck],
    lastedMs: 0,
    started: seen.started.size,
    suspects: sortSuspects(
      running.map((p) => ({
        n: p.n,
        pid: p.pid,
        name: p.name,
        parent: p.parent,
        beforeMs: p.beforeMs,
        characters: p.characters,
        text: p.text,
        kernelWaits: kernelWaits(seen.waits.get(p.pid) ?? ''),
      })),
    ),
  };
}
