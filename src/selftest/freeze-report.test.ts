// What the PC makes of a freeze: the suspects, the comparison of several freezes, and freezes that only a log from
// before freeze records tells of. All records and command line lengths here are made up.
import path from 'node:path';
import {
  allFreezes,
  freezeReport,
  freezesInLog,
  freezeSentence,
  readFreezes,
  RecorderAnswerSchema,
  saveFreeze,
  suspectLine,
  suspectsAt,
  type FreezeRecord,
  type ProgramChange,
} from '../host/life/index.js';
import type { Suite } from './support/suite.js';

const FROZEN = Date.parse('2026-12-22T17:04:01.000Z');
/** The same moment by the recorder's own clock. */
const MARK = 5_000_000;
const ago = (seconds: number): string => new Date(FROZEN - seconds * 1000).toISOString();

function program(n: number, name: string, startedAgo: number, more: Partial<ProgramChange> = {}): ProgramChange {
  return {
    n,
    pid: 1000 + n,
    parent: 1,
    parentName: 'node.exe',
    name,
    startedUtc: ago(startedAgo),
    startedMs: MARK - startedAgo * 1000,
    characters: 50,
    text: name + ' -c x',
    waits: '',
    ...more,
  };
}

function freeze(day: number, programs: readonly ProgramChange[]): FreezeRecord {
  const at = '2026-12-' + day + 'T10:00:00.000Z';
  return {
    v: 1,
    at,
    data: 'default',
    launchId: '1-abc',
    markMs: MARK,
    kind: 'shares',
    stuck: [{ name: 'data folder', beforeMs: 0 }],
    lastedMs: 600_000,
    ...suspectsAt(programs, MARK),
  };
}

// The shape of a 1.42.4 flight log; the sandbox's clock is an hour ahead of UTC.
const OLD_LOG = [
  '2026-12-22T17:01:31.355Z the PC helper started watching this sandbox',
  '2026-12-22T17:04:12.862Z sandbox 18:04:07 | STUCK: local disk 1 ms, data folder pending 5.6 s in create, folder P pending 5.0 s in delete; taking a snapshot of every program',
  '2026-12-22T17:04:12.864Z snapshot   5900 bash since 18:03:42 [EventPairLow=3 Executive=2] "C:\\git\\bash.exe" -c "cat...',
  '2026-12-22T17:04:12.881Z snapshot   18:00:11 + 41 early.exe early',
  '2026-12-22T17:04:12.881Z snapshot   18:03:23 + 42 done.exe done',
  '2026-12-22T17:04:12.882Z snapshot   18:03:42 + 5900 bash.exe "C:\\git\\bash.exe" -c "cat...',
  '2026-12-22T17:04:12.883Z snapshot   18:03:55 - 42 done.exe',
  '2026-12-22T17:04:12.883Z snapshot   18:04:06 + 43 late.exe late',
  '2026-12-22T17:04:12.884Z VERDICT: the sandbox still answers, its shared folders do not: data folder pending 11 s in create; 110 programs',
  '2026-12-22T17:04:22.902Z VERDICT: the sandbox still answers, its shared folders do not: data folder pending 21 s in create; 110 programs',
  '2026-12-22T17:05:45.983Z VERDICT: the sandbox does not answer at all (no connection after earlier replies)',
];

export const freezeReportSuite: Suite = {
  name: 'freeze-report',
  title: 'Freeze report: suspects, several freezes compared, and older logs without lengths',
  run: (t) => {
    t.section('suspects');
    const found = suspectsAt(
      [
        program(1, 'conhost.exe', 5),
        program(2, 'bash.exe', 19, { characters: 26_600, waits: 'EventPairLow=3 Executive=2' }),
        program(3, 'ended.exe', 30, { characters: 30_000, endedMs: MARK - 10_000 }),
        program(4, 'old.exe', 181, { characters: 30_000 }),
        program(5, 'after.exe', -5, { characters: 30_000 }),
        program(6, 'unread.exe', 1, { characters: -1 }),
        program(7, 'ended-by-it.exe', 40, { endedMs: MARK + 20_000 }),
      ],
      MARK,
    );
    t.equal(
      found.suspects.map((s) => s.name),
      ['bash.exe', 'conhost.exe', 'ended-by-it.exe', 'unread.exe'],
      'started in the 3 minutes before and running when it froze, the longest command line first',
    );
    t.equal(found.started, 5, 'those that ended in time are counted');
    t.equal(
      freezeSentence(found),
      'bash.exe (process 1002) is the main suspect: it started 19 s before with a command line of 26,600 characters and had not ended.',
      'the sentence for the owner',
    );
    t.check(!freezeSentence(suspectsAt([program(1, 'a.exe', 5)], MARK)).includes('main suspect'), 'short: no blame');

    t.section('several freezes');
    const records = [
      freeze(20, [program(1, 'bash.exe', 9, { characters: 28_000 }), program(2, 'conhost.exe', 9)]),
      freeze(21, [program(1, 'bash.exe', 9, { characters: -1 })]),
      freeze(22, [program(1, 'bash.exe', 19, { characters: 26_600 })]),
    ];
    t.includes(
      suspectLine(records[2]!.suspects[0]!, records.slice(0, 2)),
      'also in 2 of 2 other freezes, 1 with a similar length',
      'an unknown length is never called similar',
    );
    const text = freezeReport(records);
    t.includes(text, 'bash.exe: in 3 of 3 (28,000, not recorded, 26,600)', 'the pattern over all of them');
    t.includes(text, 'This rests on 3 freezes.', 'and on how many it rests');
    t.includes(freezeReport(records.slice(0, 1)), 'nothing to compare it with yet', 'one freeze is no pattern');

    t.section('a log from before freeze records');
    const old = freezesInLog(OLD_LOG.join('\n'), 'default');
    t.equal(old.length, 1, 'one freeze, however often the verdict is repeated');
    t.equal(
      old[0]?.suspects.map((s) => [s.name, s.characters, s.beforeMs, s.kernelWaits]),
      [['bash.exe', null, 19_400, 2]],
      'its suspect, the length not recorded; earlier, ended and later programs are none',
    );
    t.equal(old[0]?.at, '2026-12-22T17:04:01.884Z', "the time by the PC's clock");

    t.section('what is kept, and what the sandbox may send');
    const storage = t.dir('storage');
    for (let i = 0; i < 23; i++)
      saveFreeze(storage, { ...records[0]!, at: '2026-11-' + String(i + 1).padStart(2, '0') + 'T10:00:00.000Z' });
    const kept = readFreezes(storage);
    t.check(kept.length === 20 && kept[0]!.at.startsWith('2026-11-04'), 'the newest 20 records');
    t.write(path.join(storage, 'logs', 'freezes', 'default', 'freeze-2026-11-30.json'), '{"v":1,"at":"x"}');
    t.write(path.join(storage, 'logs', 'host-flight-default.log'), OLD_LOG.join('\n'));
    const all = allFreezes(storage);
    t.check(
      all.length === 21 && all.at(-1)!.at === old[0]!.at,
      'a broken record is left out, an older log adds its own',
    );
    saveFreeze(storage, { ...old[0]!, suspects: [] });
    t.equal(allFreezes(storage).filter((r) => r.at === old[0]!.at).length, 1, 'a freeze in both counts once');

    const answer = {
      v: 1,
      type: 'status',
      launchId: 'a',
      upSeconds: 1,
      clockMs: MARK,
      samplerAgeMs: 0,
      programsAgeMs: 0,
      programs: 1,
      threads: {},
      tickUtc: '',
      beats: [],
      lines: [],
      changes: [program(1, 'a\u001b]0;x\u0007.exe', 5), { ...program(2, 'b.exe', 5), characters: 1e9 }, 'x'],
    };
    const parsed = RecorderAnswerSchema.safeParse(answer);
    t.equal(parsed.data?.changes.length, 1, 'an odd program is left out, the answer still counts');
    t.equal(suspectsAt(parsed.data?.changes ?? [], MARK).suspects[0]?.name, 'a.exe', 'no control characters');
  },
};
