// How the PC records a freeze when things go wrong around it: thousands of programs after it, many short stalls,
// another probe that hung long before, clocks that jump, a helper that restarts, and a sandbox that is just gone.
// Everything is made up (clocks, answers, programs); no program is started.
import fs from 'node:fs';
import path from 'node:path';
import { stagePcLogs } from '../host/launch/index.js';
import {
  FlightWatch,
  flightLogFile,
  readFreezes,
  type FreezeRecord,
  type ProgramChange,
  type RecorderReply,
  type StopCause,
} from '../host/life/index.js';
import { RunDir } from '../shared/channel/index.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

const NOON = Date.parse('2026-12-22T12:00:00.000Z');
const MINUTE = 60_000;

/** A sandbox and its helper. The steady clock only goes on; the time of day is that plus `shift`. */
class Scene {
  readonly storage: string;
  readonly dataPath: string;
  clock = 60 * MINUTE;
  shift = NOON;
  mode: 'answers' | 'silent' | 'gone' = 'answers';
  /** Since when each probe hangs. */
  readonly stuck = new Map<string, number>();
  private readonly programs: ProgramChange[] = [];
  private helper: FlightWatch;

  constructor(t: Harness, root: string, data = 'default') {
    this.storage = t.dir(root, 'storage');
    this.dataPath = t.dir(root, 'data', data);
    const endpoint = { launchId: '1-abc', port: 40000, token: 'x'.repeat(32), addresses: ['127.0.0.1'] };
    t.write(new RunDir(this.dataPath).recorderFile, JSON.stringify(endpoint));
    this.helper = this.watch();
  }

  get watcher(): FlightWatch {
    return this.helper;
  }

  get records(): FreezeRecord[] {
    return readFreezes(this.storage, path.basename(this.dataPath));
  }

  restartHelper(): void {
    this.helper = this.watch();
  }

  start(name: string, characters: number, endedAfter?: number): void {
    this.programs.push({
      n: this.programs.length + 1,
      pid: 5000 + this.programs.length,
      parent: 1,
      parentName: 'claude.exe',
      name,
      startedUtc: new Date(this.clock + this.shift).toISOString(),
      startedMs: this.clock,
      characters,
      text: '',
      waits: '',
      ...(endedAfter === undefined
        ? {}
        : { endedMs: this.clock + endedAfter, endedUtc: new Date(this.clock + this.shift).toISOString() }),
    });
  }

  async run(ms: number, each: () => void = () => undefined): Promise<void> {
    for (const until = this.clock + ms; this.clock < until;) {
      this.clock += 10_000;
      each();
      await this.helper.ask();
    }
  }

  /** The folders stop for `ms`. */
  async stall(ms: number): Promise<void> {
    this.stuck.set('data folder', this.clock);
    await this.run(ms);
    this.stuck.clear();
    await this.run(10_000);
  }

  private watch(): FlightWatch {
    return new FlightWatch({
      dataPath: this.dataPath,
      storageRoot: this.storage,
      now: () => this.clock + this.shift,
      clock: () => this.clock,
      // Its CPU time goes on, so no two verdicts are the same line, which the log would fold.
      vm: () => [{ pid: 1, name: 'vmwp', cpuMs: this.clock, privateMb: 1 }],
      ask: () => Promise.resolve(this.reply()),
    });
  }

  private reply(): RecorderReply {
    if (this.mode === 'silent') return { kind: 'silent' };
    if (this.mode === 'gone') return { kind: 'unreachable', why: 'ETIMEDOUT' };
    const names = new Set(['data folder', 'new process', ...this.stuck.keys()]);
    return {
      kind: 'answer',
      answer: {
        v: 1,
        type: 'status',
        launchId: '1-abc',
        upSeconds: 1,
        samplerAgeMs: 0,
        programsAgeMs: 0,
        programs: 100,
        threads: {},
        tickUtc: '',
        clockMs: this.clock,
        changes: this.programs.filter((p) => (p.endedMs ?? p.startedMs) > this.clock - 200_000).slice(-300),
        beats: [...names].map((name) => ({
          name,
          lastMs: 1,
          pendingMs: this.clock - (this.stuck.get(name) ?? this.clock),
          step: 'create',
        })),
        lines: [],
      },
    };
  }
}

const first = (records: readonly FreezeRecord[]): string =>
  records.map((r) => r.kind + ' ' + (r.suspects[0]?.name ?? 'none') + ' ' + (r.end ?? 'open')).join(', ');

export const freezeCasesSuite: Suite = {
  name: 'freeze-cases',
  title: 'Freeze records: suspects stay, short stalls and clock jumps do no harm, a vanished sandbox leaves one',
  run: async (t) => {
    t.section('thousands of programs after the freeze');
    const busy = new Scene(t, 'busy');
    await busy.run(MINUTE);
    busy.start('bash.exe', 29_500, 90_000);
    await busy.run(20_000);
    busy.stuck.set('data folder', busy.clock);
    await busy.run(5 * MINUTE, () => {
      for (let i = 0; i < 250; i++) busy.start('git.exe', 50, 10);
    });
    t.check(
      busy.records.length === 1 && busy.records[0]!.suspects[0]?.characters === 29_500,
      'the killed command that was running when it began stays the suspect',
      first(busy.records),
    );

    t.section('short stalls, and another project');
    const many = new Scene(t, 'many');
    many.start('bash.exe', 29_500);
    await many.stall(10 * MINUTE);
    for (let i = 0; i < 25; i++) await many.stall(10_000);
    const real = many.records.filter((r) => r.lastedMs > MINUTE);
    t.check(
      real.length === 1 && many.records.length <= 6,
      'the real freeze stays, few short ones',
      first(many.records),
    );
    const other = new Scene(t, 'many', 'other');
    for (let i = 0; i < 22; i++) await other.stall(2 * MINUTE);
    t.check(
      other.records.length === 20 && many.records.filter((r) => r.lastedMs > MINUTE).length === 1,
      'a project fills only its own places',
      other.records.length + '; ' + first(many.records),
    );
    const report = fs.readFileSync(
      path.join(stagePcLogs(many.storage, other.dataPath, t.dir('many', 'launch')), 'freeze-report.txt'),
      'utf8',
    );
    t.check(
      report.includes('all 20 recorded freezes') && !report.includes('bash.exe'),
      'and its sandbox gets only its own',
      report,
    );

    t.section('another probe hung long before');
    const before = new Scene(t, 'before');
    await before.run(MINUTE);
    before.stuck.set('new process', before.clock);
    await before.run(15 * MINUTE);
    before.start('bash.exe', 29_500);
    await before.run(20_000);
    const stopped = before.clock;
    before.stuck.set('data folder', stopped);
    await before.run(MINUTE);
    const [dated] = before.records;
    t.equal(dated?.at, new Date(stopped + NOON).toISOString(), 'the freeze begins when the folder got stuck');
    t.equal(
      [dated?.suspects[0]?.name, dated?.stuck.find((s) => s.name === 'new process')?.beforeMs],
      ['bash.exe', 15 * MINUTE + 20_000],
      'with its suspect, and the other probe with its own start',
    );

    t.section('the clock of this PC jumps');
    const back = new Scene(t, 'back');
    back.start('bash.exe', 29_500);
    await back.run(20_000);
    back.shift -= 60 * MINUTE;
    back.mode = 'silent';
    await back.run(MINUTE);
    t.equal(first(back.records), 'silent bash.exe open', 'an hour back: a silent freeze is still recorded');
    const verdicts = (): number =>
      (fs.readFileSync(flightLogFile(back.storage, back.dataPath), 'utf8').match(/ VERDICT: /g) ?? []).length;
    const told = verdicts();
    await back.run(5 * MINUTE);
    t.check(verdicts() >= told + 4, 'and the verdicts go on', told + ' then ' + verdicts());

    const forward = new Scene(t, 'forward');
    forward.start('bash.exe', 29_500);
    await forward.run(20_000);
    forward.stuck.set('data folder', forward.clock);
    await forward.run(5 * MINUTE);
    forward.shift += 30_000;
    forward.restartHelper();
    await forward.run(5 * MINUTE);
    t.equal(first(forward.records), 'shares bash.exe open', '30 s forward and a new helper: still one freeze');
    forward.stuck.clear();
    await forward.run(10_000);
    t.equal(forward.records[0]?.lastedMs, 10 * MINUTE + 10_000, 'which lasted as long as it did');

    t.section('the sandbox is just gone');
    const crash: StopCause = { kind: 'sandboxCrash', at: new Date(NOON).toISOString(), text: 'its VM crashed' };
    const hung: StopCause = { ...crash, kind: 'hung', text: 'it stopped answering' };
    const gone = async (name: string, end: Parameters<FlightWatch['ended']>[0], looks = 0): Promise<string> => {
      const scene = new Scene(t, name);
      scene.start('bash.exe', 29_500);
      await scene.run(20_000);
      scene.mode = 'gone';
      await scene.run(30_000);
      for (let i = 0; i < looks; i++) scene.watcher.running();
      scene.watcher.ended(end);
      return first(scene.records);
    };
    t.equal(
      [
        await gone('crash', { cause: crash, orderly: false, beatAgeMs: 5_000 }),
        await gone('hung', { cause: hung, orderly: false, beatAgeMs: 70_000 }),
        await gone('network', { cause: null, orderly: false, beatAgeMs: 5_000 }, 2),
      ],
      ['stopped bash.exe stopped', 'stopped bash.exe stopped', 'stopped bash.exe stopped'],
      'a crash, a hang and a network that stopped while the VM ran each leave a freeze with its suspect',
    );
    t.equal(
      [
        await gone('closed', { cause: null, orderly: false, beatAgeMs: 5_000 }, 1),
        await gone('late', { cause: hung, orderly: false, beatAgeMs: 5_000 }),
        await gone('ordered', { cause: hung, orderly: true, beatAgeMs: 70_000 }),
      ],
      ['', '', ''],
      'a closed window (also one found late) and an orderly stop leave none',
    );
  },
};
