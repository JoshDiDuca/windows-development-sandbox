// Two hours of a frozen sandbox, played with a made-up clock and made-up answers: what led to the freeze must still be
// there for the next sandbox, whatever was written after it, and the logs must stay small. No program is started.
import fs from 'node:fs';
import path from 'node:path';
import { stagePcLogs } from '../host/launch/index.js';
import {
  FlightWatch,
  flightLogFile,
  HostLog,
  logTail,
  Pace,
  readFreezes,
  type RecorderAnswer,
  type RecorderReply,
} from '../host/life/index.js';
import { RunDir } from '../shared/channel/index.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

const BEGIN = Date.parse('2026-12-22T19:00:00.000Z');
const FROZEN = BEGIN + 12 * 60_000;
const END = FROZEN + 2 * 60 * 60_000;
/** Today's case: the command ran for 70 s before the folders stopped. */
const COMMAND = FROZEN - 70_000;
const CAPTURE_LINE = 'capture | bash waits in step seven';

type Talk = 'paced' | 'every second' | 'flood';

/** The sandbox: healthy until FROZEN, then its folders hang and it goes on answering. */
function sandbox(talk: Talk): (now: number) => RecorderAnswer {
  let n = 0;
  let last = BEGIN - 10_000;
  const pace = new Pace();
  return (now) => {
    const lines: { n: number; text: string }[] = [];
    const say = (text: string): void => void lines.push({ n: ++n, text });
    for (let at = last + 1000; at <= now; at += 1000) {
      if (at === COMMAND + 2000) say('19:10:52 | ' + CAPTURE_LINE);
      if (at < FROZEN && at % 30_000 === 0) say('memory | everything fine at ' + at);
      const pending = (at - FROZEN) / 1000;
      if (pending === 5) say('STUCK: data folder pending 5.0 s in create; taking a snapshot of every program');
      if (pending > 1 && (talk !== 'paced' || pace.due('data folder in create', at)))
        for (let i = 0; i < (talk === 'flood' ? 5 : 1); i++)
          say(
            'waiting: data folder pending ' + pending + ' s in create ' + (talk === 'flood' ? i + 'x'.repeat(300) : ''),
          );
    }
    last = now;
    const stuck = Math.max(0, now - FROZEN);
    const program = {
      n: 7,
      pid: 5900,
      parent: 1,
      parentName: 'claude.exe',
      name: 'bash.exe',
      startedUtc: new Date(COMMAND).toISOString(),
      startedMs: COMMAND - BEGIN,
      characters: 29_500,
      text: 'bash.exe -c cat \u001b]0;title\u0007x',
      waits: '',
    };
    return {
      v: 1,
      type: 'status',
      launchId: '1-abc',
      upSeconds: 1,
      samplerAgeMs: 0,
      programsAgeMs: 0,
      programs: 100,
      threads: { UserRequest: 5 },
      clockMs: now - BEGIN,
      changes: now >= COMMAND && now < COMMAND + 180_000 ? [program] : [],
      tickUtc: '',
      beats: [{ name: 'data folder', lastMs: 5, pendingMs: stuck, step: 'create' }],
      lines: lines.slice(-300),
    };
  };
}

interface Played {
  readonly storage: string;
  readonly dataPath: string;
  readonly copied: string;
}

async function play(t: Harness, talk: Talk, restartAt = 0): Promise<Played> {
  const root = 'frozen-' + talk.replace(' ', '-');
  const storage = t.dir(root, 'storage');
  const dataPath = t.dir(root, 'data', 'default');
  const endpoint = { launchId: '1-abc', port: 40000, token: 'x'.repeat(32), addresses: ['127.0.0.1'] };
  t.write(new RunDir(dataPath).recorderFile, JSON.stringify(endpoint));
  const answer = sandbox(talk);
  let now = BEGIN;
  const watch = (): FlightWatch =>
    new FlightWatch({
      dataPath,
      storageRoot: storage,
      now: () => now,
      clock: () => now,
      ask: () => Promise.resolve<RecorderReply>({ kind: 'answer', answer: answer(now) }),
    });
  let helper = watch();
  for (; now <= END; now += 10_000) {
    if (now === restartAt) helper = watch();
    await helper.ask();
  }
  const launch = t.dir(root, 'launch');
  return { storage, dataPath, copied: stagePcLogs(storage, dataPath, launch) };
}

const sizeOf = (file: string): number => (fs.existsSync(file) ? fs.statSync(file).size : 0);

export const freezeLogSuite: Suite = {
  name: 'freeze-log',
  title: 'Freeze log: two hours of a frozen sandbox do not push out how it began',
  run: async (t) => {
    const incident = (p: Played): string => {
      const folder = path.join(p.copied, 'freezes');
      const names = fs.existsSync(folder) ? fs.readdirSync(folder) : [];
      return names.length === 1 ? fs.readFileSync(path.join(folder, names[0]!), 'utf8') : names.join(', ');
    };

    const talks: readonly Talk[] = ['paced', 'every second', 'flood'];
    for (const talk of talks) {
      t.section('the sandbox writes: ' + talk);
      const played = await play(t, talk);
      const text = incident(played);
      t.check(
        text.includes('everything fine at ' + (FROZEN - 5 * 60_000)) &&
          text.includes('bash.exe by 1 claude.exe [29500 characters]') &&
          text.includes(CAPTURE_LINE) &&
          text.includes('STUCK: data folder') &&
          text.includes(' VERDICT: the sandbox still answers, its shared folders do not'),
        'the next sandbox gets the minutes before, the long command, the capture and the start',
        text.slice(0, 1500),
      );
      t.excludes(text, '\u001b', 'without control characters');
      t.includes(text.slice(-3000), 'pending 6', 'and a sign of life from the second hour');
      const [record] = readFreezes(played.storage);
      t.equal(record?.suspects[0]?.characters, 29_500, 'a command that ran for 70 s before is the suspect');
      const log = flightLogFile(played.storage, played.dataPath);
      const written = sizeOf(log) + sizeOf(log + '.1');
      t.check(text.length < 1_100_000 && written <= 4.5 * 1024 * 1024, 'bounded', text.length + ' and ' + written);
      if (talk === 'paced') {
        t.check(written < 64 * 1024, 'two hours of the same take little room', String(written));
        t.includes(
          fs.readFileSync(path.join(played.copied, 'host-flight.log'), 'utf8'),
          CAPTURE_LINE,
          'so the copied flight log still begins before the freeze',
        );
      }
    }

    t.section('the PC helper is restarted during the freeze');
    const restarted = await play(t, 'paced', FROZEN + 30 * 60_000);
    const records = readFreezes(restarted.storage);
    t.check(
      records.length === 1 && records[0]!.suspects.length === 1 && incident(restarted).includes(CAPTURE_LINE),
      'it is still one freeze, with what the first helper knew',
      JSON.stringify(records),
    );

    t.section('a log that was just rotated');
    const file = t.at('rotated', 'x.log');
    const log = new HostLog(file, 1000);
    for (let i = 0; i < 20; i++) log.line('line ' + i + ' ' + 'y'.repeat(80));
    t.check(fs.existsSync(file + '.1'), 'it was');
    const tail = logTail(file, 1500);
    const numbers = [...tail.matchAll(/ line (\d+) /g)].map((m) => Number(m[1]));
    t.check(
      tail.length > sizeOf(file) &&
        numbers.at(-1) === 19 &&
        numbers.every((v, i) => i === 0 || v === numbers[i - 1]! + 1),
      'its tail goes on in the older half, in order and in whole lines',
      tail,
    );
    t.matches(tail, /^\d{4}-/, 'from the start of a line');
  },
};
