// The host <-> sandbox channel and the terminal protocol: everything arriving from the sandbox is validated, sized and
// filtered before this PC acts on it.
import { liveSessions, RunDir, safeId, settleSession } from '../shared/channel/index.js';
import { GuestRequestSchema, SandboxStatusSchema, SessionStatusSchema } from '../shared/channel/index.js';
import { bootLine, firstStartNotice, pendingDownloads, readyIn, stillWorking } from '../cli/commands/launch/index.js';
import {
  CTRL_C_CONFIRM_MS,
  CTRL_C_HINT,
  CtrlCGuard,
  encodeFrame,
  FrameReader,
  FrameType,
  fixWindowsKeys,
  helloFrame,
  InputJoiner,
  KeyGate,
  MAX_FRAME_BYTES,
  MOUSE_OFF,
  MouseModes,
  OutputFilter,
} from '../shared/pty/index.js';
import { classifyInput } from '../shared/web/index.js';
import { bootSilent, FIRST_STATUS_MS } from '../host/channel/index.js';
import { sandboxStateOf } from '../host/sandbox/index.js';
import { parseWatcherPid, pidFileIsLive } from '../host/helpers/index.js';
import { ProblemTracker, REASON_EVERY_MS } from '../guest/runtime/problem-tracker.js';
import { readOpenProblems } from '../host/life/index.js';
import fs from 'node:fs';
import path from 'node:path';
import type { Suite } from './support/suite.js';

export const channelSuite: Suite = {
  name: 'channel',
  title: 'request/status validation and the terminal protocol (frames, OSC 52, keys)',
  run: async (t) => {
    t.section('a silent boot');
    t.check(
      !bootSilent(FIRST_STATUS_MS - 1, false) &&
        bootSilent(FIRST_STATUS_MS + 1, false) &&
        !bootSilent(10 * FIRST_STATUS_MS, true),
      'a boot is silent only when no status came within the first three minutes',
    );

    t.section('the run folder read with and without blocking');
    const runDir = new RunDir(t.at('scan-run'));
    const missing = [runDir.scanRequests(), await runDir.scanRequestsAsync()];
    t.check(
      missing.every((r) => r.valid.length === 0 && r.invalid.length === 0),
      'a missing requests folder gives empty lists from both scans',
    );
    fs.mkdirSync(runDir.requestsDir, { recursive: true });
    fs.writeFileSync(runDir.requestFile('abc'), JSON.stringify({ kind: 'ping', id: 'abc', createdAt: 'x' }));
    fs.writeFileSync(path.join(runDir.requestsDir, 'bad name.json'), '{}');
    fs.writeFileSync(path.join(runDir.requestsDir, 'broken.json'), '{"kind":');
    const [syncScan, asyncScan] = [runDir.scanRequests(), await runDir.scanRequestsAsync()];
    t.check(
      syncScan.valid.length === 1 &&
        syncScan.invalid.length === 2 &&
        asyncScan.valid.length === syncScan.valid.length &&
        JSON.stringify(asyncScan.valid) === JSON.stringify(syncScan.valid) &&
        JSON.stringify([...asyncScan.invalid].sort()) === JSON.stringify([...syncScan.invalid].sort()),
      'one valid request, one bad name and one broken file split the same way in both scans',
    );
    t.check(
      (await runDir.readSessionAsync('nothing')) === null && (await runDir.readSandboxStatusAsync()) === null,
      'a missing session or sandbox status reads as nothing',
    );

    t.section('open problems: a repeated failure is one problem until it works');
    const published: string[][] = [];
    const said: string[] = [];
    let clock = Date.parse('2026-01-01T00:00:00.000Z');
    const tracker = new ProblemTracker({
      publish: (list) => published.push(list.map((p) => p.what + ': ' + p.why)),
      say: (line) => said.push(line),
      now: () => new Date(clock).toISOString(),
    });
    tracker.failed('save', 'Saving', 'one');
    tracker.failed('save', 'Saving', 'two');
    tracker.succeeded('save');
    tracker.failed('save', 'Saving', 'a');
    tracker.failed('save', 'Saving', 'b');
    t.check(published.length === 0, 'fewer than three failures in a row open nothing');
    for (const why of ['c', 'd', 'e']) tracker.failed('save', 'Saving', why);
    t.check(
      published.length === 1 && published[0].join() === 'Saving: c' && said.length === 5,
      'the third failure publishes the problem once; other reasons soon after are neither logged nor published',
      said.join(' | '),
    );
    clock += REASON_EVERY_MS;
    tracker.failed('save', 'Saving', 'f');
    tracker.failed('save', 'Saving', 'g');
    clock += REASON_EVERY_MS;
    tracker.failed('save', 'Saving', 'f');
    t.check(
      published.length === 2 && published[1].join() === 'Saving: f' && said.length === 6,
      'a new reason replaces the published one after the wait, once; the same reason is not published again',
      published.join(' | '),
    );
    tracker.succeeded('save');
    tracker.succeeded('save');
    t.check(published.length === 3 && published[2].length === 0, 'one success closes it, once');
    const guestData = t.at('problems');
    const problemFile = new RunDir(guestData).problemsFile;
    fs.mkdirSync(path.dirname(problemFile), { recursive: true });
    fs.writeFileSync(
      problemFile,
      JSON.stringify([{ id: 'x', what: 'W\u001b]52;c;AA\u0007', why: 'w\u001b[2J', since: 'now' }]),
    );
    const read = readOpenProblems(guestData);
    t.check(
      read.length === 1 && !/[\u0007\u001b]/.test(read[0].what + read[0].why),
      'what the sandbox wrote is cleaned of terminal control characters',
    );
    fs.writeFileSync(problemFile, JSON.stringify(Array(17).fill({ id: 'x', what: 'w', why: 'w', since: 'now' })));
    t.check(readOpenProblems(guestData).length === 0, 'a list longer than the guest may write is ignored');

    t.section('requests and session status');
    const validRequest = (r: unknown): boolean => GuestRequestSchema.safeParse(r).success;
    const validSession = (s: unknown): boolean => SessionStatusSchema.safeParse(s).success;
    await t.throws(() => safeId('../evil'), 'invalid id', 'a path-like id is rejected');
    t.check(
      validRequest({ kind: 'ping', id: 'abc', createdAt: 'x' }) &&
        !validRequest({ kind: 'shell', id: 'a' }) &&
        !validRequest({ kind: 'exec', id: 'a/b', command: ['x'], cwd: 'C:\\', timeoutSeconds: 1 }) &&
        !validRequest({ kind: 'ping', id: 'abc', createdAt: 'x', extra: 1 }),
      'requests: known kinds with safe ids pass; unknown kinds, path-like ids and unknown keys are rejected',
    );
    const goodSession = {
      id: 's1',
      launchId: 'l',
      harness: 'claude',
      cwd: 'C:\\Workspace',
      message: 'ok',
      phase: 'running',
      updatedAt: 'x',
      startedAt: 'x',
      attach: { addresses: ['172.20.1.5'], port: 5000, token: 't' },
    };
    t.check(
      validSession(goodSession) &&
        !validSession({ ...goodSession, attach: { ...goodSession.attach, port: 70000 } }) &&
        !validSession({ ...goodSession, phase: 'pwned' }),
      'session status: a well-formed one passes; an impossible port or unknown phase is rejected',
    );
    const shellRequest = {
      kind: 'session',
      id: 'r1',
      harness: 'shell',
      args: [],
      cwd: 'C:\\Workspace',
      shell: 'pwsh',
      createdAt: 'x',
    };
    t.check(
      validRequest(shellRequest) &&
        validRequest({ ...shellRequest, shell: 'auto' }) &&
        !validRequest({ ...shellRequest, shell: 'bash -c evil' }) &&
        validRequest({ kind: 'close', id: 'c1', session: 's1', createdAt: 'x' }) &&
        !validRequest({ kind: 'close', id: 'c1', session: '..\\s1', createdAt: 'x' }) &&
        validSession({ ...goodSession, harness: 'pwsh', kind: 'shell' }) &&
        !validSession({ ...goodSession, kind: 'daemon' }),
      'shells: a session request names one of the known shells; close names a safe session id; a status says shell',
    );

    t.section('sessions of a closed sandbox');
    const mk = (id: string, launchId: string, phase: 'running' | 'starting' | 'exited') => ({ id, launchId, phase });
    const files = [
      mk('a', 'L1', 'running'),
      mk('b', 'L0', 'running'),
      mk('c', 'L1', 'exited'),
      mk('d', 'L1', 'starting'),
    ];
    t.equal(
      liveSessions(files, 'L1').map((s) => s.id),
      ['a', 'd'],
      'only the running and starting sessions of the current launch are live',
    );
    t.equal(liveSessions(files, undefined), [], 'with no sandbox status, nothing is live');
    t.equal(
      files.map((s) => settleSession(s, 'L1').phase),
      ['running', 'exited', 'exited', 'starting'],
      'a session file of an earlier launch that still says running is shown as ended',
    );
    t.equal(
      files.map((s) => settleSession(s, undefined).phase),
      ['exited', 'exited', 'exited', 'exited'],
      'with no sandbox running, every session shows as ended',
    );

    t.section('boot progress');
    const goodStatus = {
      launchId: 'l1',
      phase: 'provisioning',
      message: '[3/8] Developer tools',
      updatedAt: 'x',
      workspaceHost: 'C:\\p',
      guestWorkspace: 'C:\\Workspace',
      headless: false,
    };
    const progress = {
      step: 3,
      steps: 8,
      title: 'Developer tools',
      active: [{ name: 'Rust', percent: 40 }, { name: 'Go' }],
      done: 2,
      total: 6,
    };
    const parsed = (s: unknown) => SandboxStatusSchema.safeParse(s);
    t.check(
      JSON.stringify(parsed({ ...goodStatus, progress }).data?.progress) === JSON.stringify(progress) &&
        parsed(goodStatus).success &&
        !parsed({ ...goodStatus, phase: 'pwned', progress }).success,
      'a well-formed boot progress is accepted (also none, from an older sandbox); an unknown phase is rejected',
    );
    const hostile = [
      { ...progress, title: 'x'.repeat(5000) },
      { ...progress, active: Array.from({ length: 100 }, () => ({ name: 'a' })) },
      { ...progress, active: [{ name: 'a', percent: 500 }] },
      { ...progress, step: -1 },
      { ...progress, extra: 1 },
      'pwned',
    ];
    t.equal(
      hostile.map((p) => {
        const r = parsed({ ...goodStatus, progress: p });
        return r.success && r.data.progress === undefined;
      }),
      hostile.map(() => true),
      'an oversized or malformed progress is dropped, the status itself still counts',
    );
    const background = [{ name: 'Visual Studio', state: 'running' }];
    const withBackground = parsed({ ...goodStatus, phase: 'ready', background });
    t.check(
      JSON.stringify(withBackground.data?.background) === JSON.stringify(background) &&
        parsed({ ...goodStatus, phase: 'ready' }).data?.background === undefined,
      'the background work of a ready sandbox is read (and is absent from an older sandbox)',
    );
    const hostileBackground = [
      [{ name: 'x'.repeat(500), state: 'running' }],
      [{ name: 'VS', state: 'pwned' }],
      Array.from({ length: 100 }, () => ({ name: 'a', state: 'done' })),
      [{ name: 'VS', state: 'running', extra: 1 }],
      'pwned',
    ];
    t.equal(
      hostileBackground.map((b) => {
        const r = parsed({ ...goodStatus, background: b });
        return r.success && r.data.background === undefined && r.data.phase === 'provisioning';
      }),
      hostileBackground.map(() => true),
      'a malformed background list is dropped, the status itself still counts',
    );
    const line = (p: unknown) => bootLine(parsed({ ...goodStatus, progress: p }).data ?? null).line;
    t.equal(
      [
        line(progress),
        line({ ...progress, title: 'Agent: claude', step: 6, active: [], done: 0, total: 0 }),
        line({ ...progress, active: [{ name: '\x1b]52;c;ZXZpbA==\x07Ru\x1b[2Jst\r\n', percent: 99 }] }),
        bootLine(null).line,
      ],
      [
        '[3/8] Developer tools: downloading Rust 40%; setting up Go (2 of 6 done)',
        '[6/8] Agent: claude',
        '[3/8] Developer tools: downloading Rust 99% (2 of 6 done)',
        'Starting Windows Sandbox',
      ],
      'the boot line shows step, download and setup; escape sequences and control characters from the sandbox never reach the terminal',
    );
    t.equal(
      [
        bootLine(parsed({ ...goodStatus, progress: { ...progress, active: [{ name: 'Rust', percent: 50 }] } }).data!)
          .key,
        stillWorking('Rust', 3 * 60 * 1000),
        readyIn(432_000),
      ],
      [
        bootLine(parsed({ ...goodStatus, progress: { ...progress, active: [{ name: 'Rust', percent: 60 }] } }).data!)
          .key,
        'Still working on Rust (3 min). Full log: sandbox logs -f',
        'Ready in 7 min 12 s.',
      ],
      'a download moving on is no new plain line; the quiet-spell notice and ready time read well',
    );
    const pending = pendingDownloads(
      ['node', 'rust', 'cpp', 'postgres', 'node', 'constructor'],
      (dir) => dir === 'nvm',
    );
    t.check(
      JSON.stringify(pending) === JSON.stringify({ names: ['rust', 'C/C++', 'PostgreSQL'], mb: 900 }) &&
        firstStartNotice(false, { names: [], mb: 0 }) === null &&
        /^First start: .*\(about 900 MB: rust, C\/C\+\+, PostgreSQL\)\. This can take 5-20 minutes/.test(
          firstStartNotice(true, pending) ?? '',
        ),
      'only what is not downloaded yet counts, once each; the first start says what and how much, a later one says nothing',
    );

    t.section('terminal frames');
    const through = (...chunks: string[]): string => {
      const f = new OutputFilter();
      return Buffer.concat(chunks.map((s) => f.push(Buffer.from(s, 'latin1')))).toString('latin1');
    };
    t.equal(
      [
        through('a\x1b]52;c;ZXZpbA==\x07b\x1b]0;title\x07', 'c\x1b]5', '2;c;cGF5\x1b\\d'),
        through('x\x1b]52;c;QUFB\x1b', '\\y'),
        through('x\x1b]052;c;QUFB\x07y'),
        through('x\x1b]52;c;' + 'A'.repeat(70000), 'B'.repeat(100), '\x07y'),
        through('x\xc2\x9d52;c;QUFB\xc2\x9cy\x1bP1$qm\x1b\\z'),
      ],
      ['ab\x1b]0;title\x07cd', 'xy', 'xy', 'xy', 'xyz'],
      'clipboard writes (OSC 52) from the sandbox are stripped in every disguise (split chunks, leading zero, huge, C1); titles pass',
    );
    const copying = (...chunks: string[]): string => {
      const f = new OutputFilter({ clipboardWrites: true });
      return Buffer.concat(chunks.map((s) => f.push(Buffer.from(s, 'latin1')))).toString('latin1');
    };
    const big = 'QUFB'.repeat(50000);
    t.equal(
      [
        copying('a\x1b]52;c;ZXZpbA==\x07b'),
        copying('x\x1b]5', '2;c;cGF5\x1b', '\\y'),
        copying('x\x1b]52;c;' + big + '\x07y').length,
        copying('x\x1b]52;c;?\x07y'),
        copying('x\x1b]52;c;' + 'A'.repeat(1100000) + '\x07y'),
        copying('x\x1bP1$qm\x1b\\y\x1b]9;9;macro\x07z'),
      ],
      ['a\x1b]52;c;ZXZpbA==\x07b', 'x\x1b]52;c;cGF5\x1b\\y', big.length + 10, 'xy', 'xy', 'xyz'],
      "with clipboard writes allowed: the agent's copy passes (split, long), a clipboard read or a huge one never does, other strings stay dropped",
    );
    const plain = '\x1b]8;;https://a.b\x1b\\link\x1b]8;;\x1b\\ \x1b[31mred\x1b[0m é\xc2\xa0';
    t.equal(
      [through(plain), through('\x1b]9;9;macro\x07\x1b]9;4;1;50\x07')],
      [plain, '\x1b]9;4;1;50\x07'],
      'links, colours and UTF-8 pass unchanged; only the progress form of OSC 9 passes (ConEmu macros do not)',
    );
    await t.throws(
      () => new FrameReader().push(Buffer.concat([Buffer.from([16]), Buffer.from([0, 0, 0, 0x7f])])),
      'frame too large',
      'a frame announcing too much data is rejected instead of buffered',
    );
    {
      const cs = fs.readFileSync(path.join(t.packageRoot, 'sandbox', 'csharp', 'PtyHost.cs'), 'utf8');
      const limit = /public const int MaxPayload = (\d+) << (\d+);/.exec(cs);
      const chunk = /public const int ReplayChunk = (\d+) << (\d+);/.exec(cs);
      const bytes = (m: RegExpExecArray | null): number => (m ? Number(m[1]) * 2 ** Number(m[2]) : -1);
      t.check(
        bytes(limit) === MAX_FRAME_BYTES,
        'the frame limit is the same in PtyHost.cs and protocol.ts',
        'C# ' + bytes(limit) + ', TS ' + MAX_FRAME_BYTES,
      );
      t.check(
        // Each part (from any start offset) goes out in steps of ReplayChunk, each frame capped at ReplayChunk.
        bytes(chunk) === 64 * 1024 &&
          /for \(int at = \w+; at < \w+; at \+= Frame\.ReplayChunk\)\s*\{\s*int length = Math\.Min\(Frame\.ReplayChunk, \w+ - at\);/.test(
            cs,
          ),
        'a late viewer gets the replay in 64 KiB frames, never one frame over the limit',
      );
    }
    t.section('is a sandbox running: three answers');
    t.check(
      sandboxStateOf('') === 'unknown' &&
        sandboxStateOf('  \r\n') === 'unknown' &&
        sandboxStateOf('"System","4","Services","0","1 K"\r\n') === 'stopped' &&
        sandboxStateOf('"System","4","Services","0","1 K"\r\n"WindowsSandboxClient.exe","9","Console","1","1 K"') ===
          'running',
      'an empty process list is unknown, not "not running"',
    );
    t.section('the watcher pid file');
    {
      const same = (): string => '123';
      const text = JSON.stringify({ pid: process.pid, start: '123' });
      t.check(
        parseWatcherPid('42')?.pid === 42 &&
          parseWatcherPid(text)?.start === '123' &&
          parseWatcherPid('nonsense') === null &&
          pidFileIsLive(text, same) &&
          !pidFileIsLive(text, () => '999') &&
          !pidFileIsLive(text, () => '') &&
          !pidFileIsLive(JSON.stringify({ pid: 2147480000, start: '123' }), same),
        'a pid file counts only for a live process that started when the file says (a reused pid is stale)',
      );
    }
    const hello = new FrameReader().push(helloFrame('tok', 100, 30, 2))[0];
    t.check(
      new FrameReader().push(encodeFrame(16, Buffer.alloc(MAX_FRAME_BYTES))).length === 1 &&
        hello.type === FrameType.Hello &&
        hello.payload.readInt16LE(0) === 100 &&
        hello.payload.readInt16LE(2) === 30 &&
        hello.payload[4] === 2 &&
        hello.payload.subarray(5).toString() === 'tok',
      'a frame of exactly the maximum size is accepted; a hello frame carries size, flags and token',
    );
    t.equal(
      fixWindowsKeys(Buffer.from([0x61, 0x08, 0x7f, 0x1b])),
      Buffer.from([0x61, 0x7f, 0x08, 0x1b]),
      'Windows console Backspace (^H) reaches the agent as DEL, so it deletes one character, not a word',
    );
    {
      // Keys typed while the client is still turning VT input on are the terminal's own bytes once it is on: they wait
      // and are never swapped (a Backspace sent as DEL used to reach the agent as ^H, deleting a word).
      const keys = new KeyGate(true);
      const early = keys.push(Buffer.from([0x7f, 0x08]));
      const held = keys.decide(true);
      const later = keys.push(Buffer.from([0x7f]));
      const fallback = new KeyGate(true);
      fallback.push(Buffer.from([0x08]));
      const off = fallback.decide(false);
      const plain = new KeyGate(false).push(Buffer.from([0x7f, 0x08]));
      t.check(
        early.length === 0 &&
          held.equals(Buffer.from([0x7f, 0x08])) &&
          later.equals(Buffer.from([0x7f])) &&
          off.equals(Buffer.from([0x7f])) &&
          fallback.push(Buffer.from([0x7f])).equals(Buffer.from([0x08])) &&
          plain.equals(Buffer.from([0x7f, 0x08])),
        'keys typed before the console mode is known wait, then go unswapped with VT input (swapped only without it)',
      );
    }

    t.section('raw mouse input: motion and drag only while the agent asked for them');
    {
      const m = new MouseModes();
      const b = (text: string): Buffer => Buffer.from(text, 'latin1');
      const press = '\x1b[<0;10;5M';
      const release = '\x1b[<0;10;5m';
      const wheel = '\x1b[<64;10;5M';
      const drag = '\x1b[<32;11;5M';
      const ctrlDrag = '\x1b[<48;11;5M';
      const move = '\x1b[<35;12;6M';
      const all = 'a' + press + drag + move + release + wheel + 'b';
      const pass = (): string => m.filter(b(all)).toString('latin1');
      const none = pass();
      m.watch(b('\x1b[?10'));
      m.watch(b('00h\x1b[?1006h'));
      const normal = pass();
      m.watch(b('\x1b[?1002h'));
      const button = pass();
      const ctrl = m.filter(b(ctrlDrag)).toString('latin1');
      m.watch(b('\x1b[?1003;1015h'));
      const any = pass();
      const urxvt = m.filter(b('\x1b[67;3;4M\x1b[1;5C')).toString('latin1');
      t.check(
        none === 'ab' &&
          normal === 'a' + press + release + wheel + 'b' &&
          button === 'a' + press + drag + release + wheel + 'b' &&
          ctrl === ctrlDrag &&
          any === all &&
          urxvt === '\x1b[67;3;4M\x1b[1;5C' &&
          m.modes().join(',') === '1000,1002,1003,1006,1015',
        'no tracking: no reports; 1000: clicks and wheel; 1002: + drags (modifiers kept); 1003: + every move; mode ' +
          'changes split across chunks and lists (1003;1015) are followed; keys are never touched',
        JSON.stringify({ none, normal, button, ctrl, any, urxvt, modes: m.modes() }),
      );
      m.watch(b('\x1b[?1003l'));
      const afterOff = pass();
      m.watch(b('\x1b[?1015l\x1b[?1000l\x1b[?1002l'));
      const x10 = m.filter(b('k\x1b[M #%')).toString('latin1');
      m.watch(b('\x1b[?1000h'));
      const x10On = m.filter(b('k\x1b[M #%\x1b[MC#%')).toString('latin1');
      m.watch(b('\x1bc'));
      const ris = m.tracking();
      m.watch(b('\x1b[?1003h\x1b[!p'));
      const decstr = m.tracking();
      m.watch(b('\x1b[?1002h\x1b[?2004h'));
      const paste = m.has(2004);
      m.reset();
      t.check(
        afterOff === 'a' + press + drag + release + wheel + 'b' &&
          x10 === 'k' &&
          x10On === 'k\x1b[M #%' &&
          !ris &&
          !decstr &&
          paste &&
          !m.tracking() &&
          !m.has(2004),
        'turning 1003 off drops moves again; X10 reports follow the same rules; a full or soft reset (ESC c, ' +
          'ESC[!p) and a restart turn tracking off',
        JSON.stringify({ afterOff, x10, x10On, ris, decstr, paste }),
      );
    }

    t.section('Ctrl+C meant as "copy" does not reach the agent');
    const ctrlC = Buffer.from([3]);
    const g = new CtrlCGuard();
    const presses = [1000, 1000 + CTRL_C_CONFIRM_MS - 1, 5000, 5000 + CTRL_C_CONFIRM_MS + 1].map((at) =>
      g.push(ctrlC, at),
    );
    t.check(
      presses.every((r) => r.held && r.send.length === 0) &&
        !g.push(Buffer.from('a\x03'), 9000).send.toString().includes('\x03') &&
        !g.push(Buffer.from('x'), 9000).held,
      'a Ctrl+C that is not a copy is never sent, however often it is pressed; other input passes',
    );
    const burst = new CtrlCGuard().push(Buffer.from([3, 3]), 0);
    t.check(burst.held && burst.send.length === 0, 'two Ctrl+C in one chunk send nothing');
    const heldG = new CtrlCGuard();
    const heldKey = [];
    for (let at = 0; at <= 1000; at += 40) heldKey.push(heldG.push(ctrlC, at));
    t.check(
      heldKey.every((r) => r.send.length === 0 && r.held),
      'a held Ctrl+C (auto-repeat) sends nothing',
    );
    const mixed = new CtrlCGuard().push(Buffer.from('a\x03b'), 0);
    t.check(
      mixed.send.toString() === 'ab' && mixed.held,
      'a Ctrl+C inside typed text is taken out, the text goes through',
    );
    const paste = Buffer.from('\x1b[200~x\x03y\x1b[201~');
    t.check(new CtrlCGuard().push(paste, 0).send.equals(paste), 'a bracketed paste holding 0x03 is sent unchanged');
    const focusG = new CtrlCGuard();
    focusG.clipboardChanged();
    focusG.push(Buffer.from('\x1b[I'), 5);
    t.check(focusG.push(ctrlC, 15).copied, 'a focus report does not end copy mode');
    const otherKeys = [0x04, 0x1a, 0x1c].map((k) => {
      const one = new CtrlCGuard().push(Buffer.from([k]), 0);
      return one.held && one.hint === 'key' && one.send.length === 0;
    });
    t.check(otherKeys.every(Boolean), 'Ctrl+D, Ctrl+Z and Ctrl+\\ are swallowed with a hint');
    const editing = Buffer.from([0x01, 0x05, 0x12, 0x0f, 0x14, 0x17, 0x0b, 0x15, 0x0c]);
    const editG = new CtrlCGuard().push(editing, 0);
    t.check(editG.send.equals(editing) && !editG.held, 'Ctrl+A/E/R/O/T/W/K/U/L pass through unchanged');
    g.watchOutput('\x1b]0;claude: working\x07more \x1b]2;\u0001evil\x07');
    t.check(
      g.hintTitle().includes(CTRL_C_HINT) && g.restoreTitle() === '\x1b]0;evil\x07',
      "the hint shows in the title, and the program's last title comes back without control characters",
    );

    const drag = Buffer.from('\x1b[<32;10;5M');
    const release = Buffer.from('\x1b[<0;12;5m');
    const copyG = new CtrlCGuard();
    copyG.push(drag, 0);
    copyG.push(release, 10);
    const copies = [100, 200, 300].map((at) => copyG.push(ctrlC, at));
    t.check(
      copies.every((c) => c.send.length === 0 && c.copied && !c.held),
      'after a mouse drag in the program every Ctrl+C is copied and never sent, however often it is pressed',
    );
    copyG.push(Buffer.from('x'), 400);
    t.check(copyG.push(ctrlC, 500).held, 'after another key a lone Ctrl+C is held back again');
    const clickG = new CtrlCGuard();
    clickG.push(drag, 0);
    clickG.push(Buffer.from('\x1b[<0;3;3M'), 10);
    t.check(clickG.push(ctrlC, 20).held, 'a mouse click after a drag ends copy mode');
    const quietG = new CtrlCGuard();
    quietG.push(Buffer.from('\x1b[<64;3;3M'), 0);
    quietG.push(Buffer.from('\x1b[<35;3;3M'), 1);
    t.check(quietG.push(ctrlC, 2).held, 'mouse wheel and hover reports do not start copy mode');
    const clipG = new CtrlCGuard();
    clipG.watchClipboard('\x1b]52;c;aGk=');
    t.check(clipG.push(ctrlC, 0).copied, 'the program writing the clipboard (OSC 52) starts copy mode');
    const copiedG = new CtrlCGuard();
    copiedG.clipboardChanged();
    const afterCopy = copiedG.push(ctrlC, 0);
    copiedG.push(Buffer.from('x'), 1);
    t.check(
      afterCopy.copied && !afterCopy.held && afterCopy.send.length === 0 && copiedG.push(ctrlC, 2).held,
      'after the clipboard changed a lone Ctrl+C is copied (not sent, not held) until another key is pressed',
    );
    const noConfirm = new CtrlCGuard({ confirm: false });
    const sentAtOnce = noConfirm.push(ctrlC, 0);
    noConfirm.push(drag, 1);
    t.check(
      sentAtOnce.send.equals(ctrlC) && noConfirm.push(ctrlC, 2).copied,
      'without confirmation a lone Ctrl+C is sent at once, but after a drag it is still copied',
    );
    const noConfirm2 = new CtrlCGuard({ confirm: false });
    const lone = noConfirm2.push(ctrlC, 0);
    t.check(
      lone.send.equals(ctrlC) && noConfirm2.push(ctrlC, 40).send.length === 0,
      'without confirmation a press 40 ms later is a repeat and is not sent',
    );
    const x10 = classifyInput('\x1b[M' + String.fromCharCode(32 + 32) + '!!');
    const arrow = classifyInput('\x1b[A');
    t.check(
      x10.mouse === 'drag' && !x10.keys && arrow.mouse === null && arrow.keys,
      'an X10 drag is a drag without keys, and an arrow key is a key without a mouse report',
    );

    t.section('typed input keeps escape sequences whole');
    const joined = (...chunks: string[]): string[] => {
      const j = new InputJoiner();
      const out = chunks.map((c) => j.push(Buffer.from(c, 'latin1')).toString('latin1'));
      out.push(j.flush().toString('latin1'));
      return out.filter(Boolean);
    };
    t.equal(
      [
        joined('ab\x1b[', 'C'),
        joined('\x1b', '[<0;10;', '5M', 'x'),
        joined('a\x1b'),
        joined('\x1b[A\x1bx\x7f'),
        joined('\x1b[' + '1;'.repeat(40)),
      ],
      [['ab', '\x1b[C'], ['\x1b[<0;10;5M', 'x'], ['a', '\x1b'], ['\x1b[A\x1bx\x7f'], ['\x1b[' + '1;'.repeat(40)]],
      'split arrows and mouse reports are sent whole; a lone Esc is held then flushed; complete keys and endless sequences pass at once',
    );
    t.check(
      MOUSE_OFF.includes('\x1b[?1000l') && MOUSE_OFF.includes('\x1b[?1003l') && MOUSE_OFF.includes('\x1b[?1006l'),
      'leaving a session turns every mouse tracking mode off in your terminal',
    );
  },
};
