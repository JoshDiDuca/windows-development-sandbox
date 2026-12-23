// The flight recorder (sandbox/csharp/SandboxTools) and the PC's side of it (host/life/flight-watch.ts): the real C#
// is compiled and run over temp folders on loopback. Its harness can make a heartbeat and the data folder's writer stop
// answering. No firewall rule, no mapped folder, no real share stall.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  askRecorder,
  FlightWatch,
  flightLogFile,
  flightVerdict,
  HostLog,
  Pace,
  programLogFile,
  readFreezes,
  readGuestDrivers,
  type RecorderReply,
} from '../host/life/index.js';
import type { ProgramChange } from '../host/life/index.js';
import { RunDir, type RecorderEndpoint } from '../shared/channel/index.js';
import type { Suite } from './support/suite.js';
import { runProcess } from './support/spawn.js';

const CSC = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

const loopback = (): boolean => true;
const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

export const flightRecorderSuite: Suite = {
  name: 'flight-recorder',
  title: 'Flight recorder: answers the PC over TCP while folders hang, and the PC keeps the states apart',
  live: true,
  covers: ['sandbox/csharp/SandboxTools/', 'src/selftest/support/RecorderHarness.cs'],
  run: async (t) => {
    t.section('the host log folds repeats');
    const folded = new HostLog(t.at('fold.log'));
    for (let i = 0; i < 3; i++) folded.line('again');
    folded.line('next');
    t.matches(
      read(t.at('fold.log')),
      /again\n.* same as above, 2 times\n.* next\n$/,
      'a repeat is counted, not repeated',
    );

    t.section('build');
    const exe = path.join(t.dir('bin'), 'recorder.exe');
    const sources = path.join(t.packageRoot, 'sandbox', 'csharp', 'SandboxTools');
    const built = await runProcess(CSC, [
      '/nologo',
      '/target:winexe',
      '/main:RecorderHarness',
      '/out:' + exe,
      ...fs.readdirSync(sources).map((n) => path.join(sources, n)),
      path.join(t.packageRoot, 'src', 'selftest', 'support', 'RecorderHarness.cs'),
    ]);
    t.check(built.status === 0, 'the recorder and its harness compile (C# 5)', built.out + built.err);
    if (built.status !== 0) return;

    t.section('what the records keep of a command line');
    const cases: readonly (readonly [string, string])[] = [
      ['"C:\\Program Files\\Git\\bin\\bash.exe" -l -c "curl -H hunter2 https://x.test"', '-l -c ...'],
      ['mysql -psecretpw -u root app', '...'],
      ['hunter2.exe', ''],
      ['node --token=hunter2 -c x', '...'],
      ['bash -c cat <<EOF hunter2', '-c ...; heredoc'],
    ];
    const input = t.write(t.at('cases.txt'), cases.map(([command]) => command).join('\n') + '\n');
    await runProcess(exe, ['form', input, t.at('forms.txt')]);
    t.equal(
      read(t.at('forms.txt')).split(/\r?\n/).slice(0, cases.length),
      cases.map(([, form]) => form),
      'its form, never a word of what it says',
    );

    t.section('when reads, answers and folders go wrong');
    await runProcess(exe, ['reader', t.at('reader.txt')]);
    t.equal(
      read(t.at('reader.txt')).trim().split(/\r?\n/),
      ['long', 'a b c d e same same same long'],
      'eight reads that hang do not keep the next from being read, and count once they return',
    );
    await runProcess(exe, ['forks', t.at('forks.txt')]);
    t.equal(
      read(t.at('forks.txt')).trim().split(/\r?\n/),
      [
        '[26600 characters] -c ...',
        '[8190 characters] fork of a line of 26,600 characters; -c ...',
        '[8190 characters] fork of a line of 26,600 characters; -c ...',
        '[8190 characters] -c ...',
      ],
      'a fork of the repaired Git Bash, whose line is cut, names the length of the whole one',
    );
    await runProcess(exe, ['answer', t.at('answer.json')]);
    const worst = read(t.at('answer.json'));
    const parsed = JSON.parse(worst || '{}') as { lines?: { n: number }[]; snapshot?: { lines: string[] } };
    t.check(
      Buffer.byteLength(worst) < 1024 * 1024 &&
        parsed.lines?.at(-1)?.n === 300 &&
        parsed.snapshot?.lines[0]?.startsWith('0') === true,
      'the longest possible answer fits in what the PC reads, with the newest lines',
      worst.length + ' ' + parsed.lines?.length,
    );
    await runProcess(exe, ['bad-answer', t.at('bad.txt')]);
    t.equal(read(t.at('bad.txt')).split(/\r?\n/).slice(0, 2), ['', 'fine'], 'an answer that fails is not the last one');
    await runProcess(exe, ['mirror', t.dir('mirror')]);
    const queued = read(t.at('mirror', 'memory-1.log')).trim().split(/\r?\n/).slice(1);
    t.check(
      queued.length === 4002 &&
        queued.includes('line 2000') &&
        queued.at(-1) === 'line 10000' &&
        queued.includes('6000 lines were dropped while this folder did not answer'),
      'a queue that is full keeps its first and its newest lines and says how many went',
      queued.length + ': ' + queued.slice(0, 3).join(', '),
    );

    t.section('a state that lasts');
    await runProcess(exe, ['pace', t.at('pace.txt')]);
    const pace = new Pace();
    const seconds = Array.from({ length: 7200 }, (_, i) => i);
    const told = seconds.filter((s) => pace.due(s < 100 ? 'in create' : 'in delete', s * 1000));
    t.equal(read(t.at('pace.txt')).trim().split(/\r?\n/).map(Number), told, 'both sides write at the same moments');
    t.check(told.includes(100) && told.length < 30, 'at a change at once, else rarely', told.join());

    const root = t.dir('recorder');
    fs.mkdirSync(path.join(root, 'project'));
    const helpers = ['hang-command.exe', 'long-command.exe'].map((name) => path.join(t.dir('bin'), name));
    for (const helper of helpers) fs.copyFileSync(exe, helper);
    const started: ReturnType<typeof spawn>[] = [];
    const child = spawn(exe, [root], { stdio: 'ignore', windowsHide: true });
    try {
      const endpoint = await t.waitFor<RecorderEndpoint>(() => {
        const text = read(path.join(root, 'recorder.json'));
        return text ? { ...(JSON.parse(text) as RecorderEndpoint), addresses: ['127.0.0.1'] } : null;
      });
      t.check(endpoint !== null, 'the port and token are published');
      if (!endpoint) return;

      // The PC's watcher over temp folders, told of this recorder.
      const dataPath = t.dir('pc', 'data', 'default');
      const storageRoot = t.dir('pc', 'storage');
      t.write(new RunDir(dataPath).recorderFile, JSON.stringify(endpoint));
      const watch = new FlightWatch({ dataPath, storageRoot, allowed: loopback });
      const flight = (): string => read(flightLogFile(storageRoot, dataPath));
      await watch.ask();
      t.includes(flight(), 'the sandbox answers', 'the PC logs the first answer');

      t.equal(
        readGuestDrivers(storageRoot, dataPath, endpoint.launchId),
        [],
        'no drivers are read while the sandbox still starts',
      );
      t.write(path.join(root, 'boot-over'), '');
      const drivers = await t.waitFor(async () => {
        await watch.ask();
        const kept = readGuestDrivers(storageRoot, dataPath, endpoint.launchId);
        return kept.find((d) => d.version) ? kept : null;
      });
      const kernel = drivers?.find((d) => /^nt.*\.exe$/i.test(d.name));
      t.check(
        !!kernel && kernel.base > 0xffff_8000_0000_0000n && kernel.size > 0x10_0000 && !!kernel.version,
        'the PC keeps the drivers loaded in the sandbox, with their addresses and versions',
        drivers?.length + ' drivers; ' + kernel?.name + ' ' + kernel?.version,
      );
      t.equal(readGuestDrivers(storageRoot, dataPath, 'another'), [], 'and gives them for that launch only');

      // The real check takes the PC's network adapters as an optional second argument: an array index there made it
      // turn every address down, and the PC never asked at all.
      const passed: number[] = [];
      const counted = (...given: unknown[]): boolean => passed.push(given.length) > 0;
      const reached = await askRecorder(endpoint, counted);
      t.check(reached.kind === 'answer' && passed.every((n) => n === 1), 'the address check gets the address alone');
      const refused = await askRecorder(endpoint, () => false);
      t.check(
        refused.kind === 'unreachable' && refused.why.includes('127.0.0.1 is not on'),
        'a refused address is named with the reason',
        JSON.stringify(refused),
      );

      const wrong = await askRecorder({ ...endpoint, token: 'x'.repeat(32) }, loopback);
      t.equal(wrong.kind, 'silent', 'a wrong token: the connection opens and nothing is said');

      t.section('programs that start, with the real length of their command line');
      // By process id: the recorder also sees the programs of a test run beside this one, which have the same names.
      const start = (helper: string): number => {
        const running = spawn(helper, ['wait'], { stdio: 'ignore', windowsHide: true });
        started.push(running);
        return running.pid!;
      };
      const program = (pid: number, lengthRead: boolean): Promise<ProgramChange | null> =>
        t.waitFor(async () => {
          const reply = await askRecorder(endpoint, loopback);
          const found = reply.kind === 'answer' ? reply.answer.changes.find((p) => p.pid === pid) : undefined;
          return found && (!lengthRead || found.characters >= 0) ? found : null;
        });
      const unread = await program(start(helpers[0]!), false);
      t.equal(unread?.characters, -1, 'a program whose command line cannot be read is on record without a length');
      const longPid = start(helpers[1]!);
      const long = await program(longPid, true);
      t.check(
        long?.characters === 26_600 && long.text === '...',
        'the next one is still read: real length, and nothing of its text',
        JSON.stringify(long),
      );
      t.equal(long?.parent, process.pid, 'and who started it');

      t.section('a heartbeat and a folder writer that stop answering');
      const stall = t.write(path.join(root, 'stall'), '');
      // The snapshot comes with whichever beat is stuck for 5 s first, and the one read here may have hung later.
      const stuck = await t.waitFor<RecorderReply>(async () => {
        const reply = await askRecorder(endpoint, loopback);
        if (reply.kind !== 'answer' || !reply.answer.snapshot) return null;
        return reply.answer.beats.some((b) => b.name === 'folder project' && b.pendingMs > 5000) ? reply : null;
      });
      const answer = stuck?.kind === 'answer' ? stuck.answer : null;
      const project = answer?.beats.find((b) => b.name === 'folder project');
      t.check(
        !!project && project.pendingMs > 5000 && project.step === 'rename',
        'the answer still comes, with the stuck heartbeat pending, its age and its step',
        JSON.stringify(answer?.beats),
      );
      t.equal(
        answer?.beats.find((b) => b.name === 'folder second')?.step,
        'start',
        'a round that hangs before its first step does not show the last step of the round before',
      );
      const local = (): string =>
        fs
          .readdirSync(path.join(root, 'local'))
          .filter((n) => n.startsWith('memory-'))
          .map((n) => read(path.join(root, 'local', n)))
          .join('');
      const data = (): string =>
        fs
          .readdirSync(path.join(root, 'data'))
          .filter((n) => n.startsWith('memory-'))
          .map((n) => read(path.join(root, 'data', n)))
          .join('');
      t.includes(local(), 'STUCK: ', 'the local copy goes on');
      t.excludes(data(), 'STUCK: ', 'the copy on the stuck folder waits');
      t.check(
        !!answer && answer.programs > 0 && Object.keys(answer.threads).length > 0 && answer.tickUtc !== '',
        'it counts programs and threads by wait reason, and says when its clock last ticked',
        JSON.stringify(answer?.threads),
      );
      await watch.ask();
      t.matches(
        flight(),
        /VERDICT: the sandbox still answers, its shared folders do not: folder project pending/,
        'the PC writes the verdict and what is pending',
      );

      t.matches(flight(), /SUSPECTS: long-command\.exe .* 26,600 characters/, 'the verdict names the suspect');
      // The waits come with the snapshot, which can be a moment later than the first verdict.
      const freeze = await t.waitFor(async () => {
        await watch.ask();
        const [kept] = readFreezes(storageRoot);
        return kept && kept.suspects.length > 0 && kept.suspects[0]!.kernelWaits !== null ? kept : null;
      });
      t.check(
        freeze?.suspects[0]?.pid === longPid && freeze?.suspects[0]?.kernelWaits !== null,
        'the freeze is kept, the longest command line first, with what its threads wait for',
        JSON.stringify(freeze),
      );
      started[1]!.kill();
      const ended = await t.waitFor(async () => {
        await watch.ask();
        return read(programLogFile(storageRoot, dataPath)).includes(' ' + longPid + ' long-command.exe exit ');
      });
      t.check(!!ended, 'its end reaches the PC with an exit code');

      fs.rmSync(stall);
      const caughtUp = await t.waitFor(() => data().includes('everything answers again'));
      t.check(!!caughtUp && data().includes('STUCK: '), 'after the release the folder gets every line', data());

      t.section('no connection after earlier answers');
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await gone;
      await watch.ask();
      t.includes(flight(), 'VERDICT: the sandbox does not answer at all (no connection', 'is its own verdict');
      const verdicts = flightVerdict(flight());
      t.check(
        verdicts.length === 3 && verdicts[0]!.includes('shared folders do not') && verdicts[1]!.includes('at all'),
        'the crash report gets both (the shares hung while it answered, then it stopped) and the suspects',
        verdicts.join(' | '),
      );
      t.includes(flight(), 'last answer ', 'the stop time is known');

      const never = t.dir('pc', 'data', 'never');
      const closed = await freePort();
      t.write(new RunDir(never).recorderFile, JSON.stringify({ ...endpoint, port: closed }));
      await new FlightWatch({ dataPath: never, storageRoot, allowed: loopback }).ask();
      t.includes(read(flightLogFile(storageRoot, never)), 'never reached', 'is not read as a stopped VM');
    } finally {
      child.kill();
      for (const helper of started) helper.kill();
    }
  },
};

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
