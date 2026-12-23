// What the freeze records say, in words: the suspects of one freeze, and what several freezes have in common. It never
// claims more than the number of freezes it rests on. For the flight log, the crash report and `sandbox freeze-report`.
import fs from 'node:fs';
import path from 'node:path';
import { freezesInLog } from './freeze-from-log.js';
import { readFreezes, type FreezeRecord, type Suspect } from './freeze-record.js';
import { logTail } from './host-log.js';

/** Ordinary commands are far shorter; the freezes of December 2026 had an estimated 26,586 characters and more. */
const LONG_COMMAND = 8_000;
/** Lengths within a quarter of each other count as similar. */
const SIMILAR = 0.25;
/** Both halves of a flight log: a freeze can begin in the older one. */
const MAX_LOG_BYTES = 4 * 1024 * 1024 + 4096;
/** A record and an older log line this close together tell of the same freeze. */
const SAME_FREEZE_MS = 2 * 60 * 1000;
const SHOWN = 10;

const number = (n: number): string => n.toLocaleString('en-US');
const plural = (n: number, one: string): string => number(n) + ' ' + one + (n === 1 ? '' : 's');
const seconds = (ms: number): string => Math.round(ms / 1000) + ' s';
const time = (at: string): string => at.slice(0, 19).replace('T', ' ') + ' UTC';

const KINDS: Readonly<Record<FreezeRecord['kind'], string>> = {
  shares: 'The shared folders stopped answering while the sandbox itself still ran.',
  silent: 'The sandbox accepted connections, but its recorder no longer answered.',
  stopped: 'The sandbox stopped answering altogether, and nobody had closed it.',
};

function endSentence(record: FreezeRecord): string[] {
  if (record.end === 'again') return ['Everything answered again after ' + seconds(record.lastedMs) + '.'];
  if (record.end === 'closed') return ['It lasted until the sandbox was closed.'];
  if (record.end === 'stopped')
    return ['It lasted until the sandbox was gone' + (record.cause ? ' (' + record.cause + ')' : '') + '.'];
  return [];
}

/** "new process (since 900 s before)": what hung long before the freeze is not part of it. */
function stuckName(probe: FreezeRecord['stuck'][number]): string {
  return probe.name + (probe.beforeMs >= 5_000 ? ' (since ' + seconds(probe.beforeMs) + ' before)' : '');
}

/** One plain sentence: which program to look at first, or that none stands out. */
export function freezeSentence(record: Pick<FreezeRecord, 'suspects'>): string {
  const first = record.suspects[0];
  if (!first) return 'No program that started in the 3 minutes before was still running, so none is a suspect.';
  const who = first.name + ' (process ' + first.pid + ')';
  if (first.characters !== null && first.characters >= LONG_COMMAND)
    return [
      who,
      'is the main suspect: it started',
      seconds(first.beforeMs),
      'before with a command line of',
      plural(first.characters, 'character'),
      'and had not ended.',
    ].join(' ');
  const many = plural(record.suspects.length, 'program') + ' started in the 3 minutes before and had not ended. ';
  return first.characters === null
    ? many +
        'Command line lengths were not recorded. Last to start: ' +
        who +
        ', ' +
        seconds(first.beforeMs) +
        ' before.'
    : many + 'None had a long command line. The longest: ' + who + ', ' + plural(first.characters, 'character') + '.';
}

function sameName(a: Suspect, b: Suspect): boolean {
  return a.name.toLowerCase() === b.name.toLowerCase();
}

function similar(a: number | null, b: number | null): boolean {
  return a !== null && b !== null && Math.abs(a - b) <= SIMILAR * Math.max(a, b);
}

/** What one suspect was, and in how many of the other freezes it was a suspect too. */
export function suspectLine(suspect: Suspect, others: readonly FreezeRecord[]): string {
  const facts = [
    suspect.name + ' ' + suspect.pid + (suspect.parent ? ' (started by ' + suspect.parent + ')' : ''),
    seconds(suspect.beforeMs) + ' before',
    suspect.characters === null
      ? 'command line length not recorded'
      : 'command line of ' + plural(suspect.characters, 'character'),
  ];
  if (suspect.kernelWaits)
    facts.push('WAITS INSIDE WINDOWS: ' + plural(suspect.kernelWaits, 'thread') + ' (some idle programs do too)');
  if (others.length) {
    const same = others.map((r) => r.suspects.filter((s) => sameName(s, suspect))).filter((s) => s.length > 0);
    const near = same.filter((s) => s.some((x) => similar(x.characters, suspect.characters))).length;
    facts.push(
      'also in ' +
        same.length +
        ' of ' +
        plural(others.length, 'other freeze') +
        (same.length ? ', ' + near + ' with a similar length' : ''),
    );
  }
  return facts.join('; ');
}

/** Per program: in how many freezes it was a suspect, with its longest command line in each. */
function comparison(records: readonly FreezeRecord[]): string[] {
  if (records.length < 2) return ['Only one freeze is recorded: there is nothing to compare it with yet.'];
  const programs = new Map<string, (number | null)[]>();
  for (const record of records) {
    const inThis = new Map<string, number | null>();
    // Suspects are sorted longest first, so the first of a name is its longest.
    for (const s of record.suspects) {
      const name = s.name.toLowerCase();
      if (!inThis.has(name)) inThis.set(name, s.characters);
    }
    for (const [name, characters] of inThis) programs.set(name, [...(programs.get(name) ?? []), characters]);
  }
  const rows = [...programs]
    .map(([name, lengths]) => ({ name, lengths, longest: Math.max(-1, ...lengths.map((l) => l ?? -1)) }))
    .sort((a, b) => b.lengths.length - a.lengths.length || b.longest - a.longest)
    .slice(0, SHOWN);
  return [
    'The same programs in all ' + records.length + ' recorded freezes, with their longest command line each time:',
    ...rows.map(
      (r) =>
        '  ' +
        r.name +
        ': in ' +
        r.lengths.length +
        ' of ' +
        records.length +
        ' (' +
        r.lengths.map((l) => (l === null ? 'not recorded' : number(l))).join(', ') +
        ')',
    ),
    'This rests on ' +
      records.length +
      ' freezes. A program in all of them is a lead, not proof: some, like conhost.exe,',
    'start with almost every command.',
  ];
}

/** The whole report: the last freeze, then all of them side by side. `records` oldest first. */
export function freezeReport(records: readonly FreezeRecord[]): string {
  const last = records.at(-1);
  if (!last) return 'No freeze is recorded on this PC.\n';
  const others = records.slice(0, -1);
  const more = last.suspects.length - SHOWN;
  return [
    'Last freeze: ' + time(last.at),
    KINDS[last.kind],
    ...endSentence(last),
    freezeSentence(last),
    '',
    ...(last.stuck.length ? ['Did not answer: ' + last.stuck.map(stuckName).join(', ')] : []),
    'Started in the 3 minutes before and not ended: ' + last.suspects.length + ' of ' + plural(last.started, 'program'),
    ...last.suspects
      .slice(0, SHOWN)
      .flatMap((s, i) => ['  ' + (i + 1) + '. ' + suspectLine(s, others), ...(s.text ? ['     ' + s.text] : [])]),
    ...(more > 0 ? ['  and ' + more + ' more'] : []),
    '',
    ...comparison(records),
    '',
    'All recorded freezes:',
    ...records.map((r) => {
      const over = r.end === 'again' ? '(over after ' + seconds(r.lastedMs) + ') ' : '';
      return '  ' + time(r.at) + '  ' + over + freezeSentence(r);
    }),
    '',
  ].join('\n');
}

/** The data folders with a flight log on this PC. */
function loggedData(logs: string): string[] {
  try {
    return fs.readdirSync(logs).flatMap((f) => /^host-flight-(.+)\.log$/.exec(f)?.[1] ?? []);
  } catch {
    // No logs yet.
    return [];
  }
}

/**
 * The freezes known on this PC, oldest first: the records, and those only an older flight log still tells of. `data`:
 * of that data folder alone, which is all that its own sandbox may see.
 */
export function allFreezes(storageRoot: string, data?: string): FreezeRecord[] {
  const records = readFreezes(storageRoot, data);
  const logs = path.join(storageRoot, 'logs');
  for (const owner of data === undefined ? loggedData(logs) : [data]) {
    for (const old of freezesInLog(logTail(path.join(logs, 'host-flight-' + owner + '.log'), MAX_LOG_BYTES), owner)) {
      const known = records.some(
        (r) => r.data === owner && Math.abs(Date.parse(r.at) - Date.parse(old.at)) < SAME_FREEZE_MS,
      );
      if (!known) records.push(old);
    }
  }
  return records.sort((a, b) => a.at.localeCompare(b.at));
}
