// What this PC's logs show right before the sandbox stopped (pure): the last sample the sandbox sent and the programs
// that came and went. The text in those logs is the sandbox's own, so it is matched with bounded patterns.
import { safeText } from '../../core/util/index.js';

/** Programs of this long before the stop are named. */
const PROGRAMS_MS = 60 * 1000;
const MAX_NAMES = 8;
/** Above this share of its RAM or commit in use, the sandbox was short of memory. */
const SHORT = 0.9;

/** The lines of a log with a time in front that were written at `at` or before; all of them when `at` is unreadable. */
export function linesUntil(log: string, at: string): string[] {
  const end = Date.parse(at);
  const lines = log.split(/\r?\n/).filter(Boolean);
  if (!Number.isFinite(end)) return lines;
  return lines.filter((l) => {
    const written = Date.parse(l.slice(0, l.indexOf(' ')));
    return !Number.isFinite(written) || written <= end;
  });
}

/** What the sandbox and its programs were doing right before `at`; [] when the logs do not reach that far. */
export function beforeCrashLines(flightLog: string, programLog: string, at: string): string[] {
  return [...lastSample(linesUntil(flightLog, at), at), ...lastPrograms(linesUntil(programLog, at), at)];
}

const SAMPLE =
  /^(\S{20,30}) sandbox \d\d:\d\d:\d\d \| (\d{1,9})\/(\d{1,9}) \| (\d{1,9})\/(\d{1,9}) \| [\d/]{1,30} \| ([^|]{0,600})(?: \| ([^|]{1,400}))?$/;

function lastSample(lines: readonly string[], at: string): string[] {
  const line = lines.filter((l) => SAMPLE.test(l)).at(-1);
  const m = line === undefined ? null : SAMPLE.exec(line);
  if (!m) return [];
  const [ram, ramTotal, commit, commitTotal] = m.slice(2, 6).map(Number) as [number, number, number, number];
  const short = ram > ramTotal * SHORT || commit > commitTotal * SHORT;
  const beats = m[6]!;
  const slowest = Math.max(0, ...[...beats.matchAll(/ (\d{1,9}) ms/g)].map((b) => Number(b[1])));
  const ago = Math.max(0, Math.round((Date.parse(at) - Date.parse(m[1]!)) / 1000));
  return [
    'The sandbox was last heard ' +
      ago +
      ' s before: ' +
      `${ram} of ${ramTotal} MB RAM and ${commit} of ${commitTotal} MB commit in use` +
      (short ? ' (it was short of memory); ' : ' (not short of memory); ') +
      (/ pending | failed:/.test(beats)
        ? 'not everything answered: ' + safeText(beats)
        : 'its folders and new programs answered, the slowest in ' + slowest + ' ms') +
      (m[7] ? '; ' + safeText(m[7]) : '') +
      '.',
  ];
}

const STARTED = /^\S{20,30} \+ \S{1,40} \d{1,10} (.{1,260}?) by \d{1,10} /;
const ENDED = /^\S{20,30} - \S{1,40} \d{1,10} (.{1,260}?)(?: exit -?\d{1,11})?$/;

function lastPrograms(lines: readonly string[], at: string): string[] {
  const from = Date.parse(at) - PROGRAMS_MS;
  const recent = lines.filter((l) => Date.parse(l.slice(0, l.indexOf(' '))) >= from);
  const told = [
    ['started', counted(recent, STARTED)],
    ['ended', counted(recent, ENDED)],
  ].flatMap(([what, names]) => (names ? [what + ': ' + names] : []));
  return told.length ? ['Programs in the last minute before it: ' + told.join('; ') + '.'] : [];
}

/** "cl.exe 12, bash.exe 3", the most frequent first. */
function counted(lines: readonly string[], pattern: RegExp): string {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const name = pattern.exec(line)?.[1];
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_NAMES)
    .map(([name, count]) => safeText(name) + ' ' + count)
    .join(', ');
}
