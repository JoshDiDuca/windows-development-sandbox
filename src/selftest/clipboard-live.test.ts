// Live: the clipboard helpers (ClipboardBridge.exe built from sandbox\csharp, HostTools clipboard-link) on two real
// Windows clipboards with the connection between them: what a paste gives after every order of copies, also when the
// connection is slow or stops, and that nothing enters while the sandbox window is not in front. Each side runs in a
// PRIVATE window station and desktop (support/ClipboardHarness.cs): the clipboard of that station is its own, so the
// real one (the owner's, another agent's) is never read or written, and the suite also runs inside our sandboxes.
import fs from 'node:fs';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { hostToolsSources } from '../host/native.js';
import { SYSTEM } from '../shared/system.js';
import { CSC } from './support/live.js';
import type { Suite } from './support/suite.js';

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
/** A pasting program waits at most this long for the PC (AnswerMs in ClipboardBridge.cs), with room for a busy PC. */
const PASTE_LIMIT_MS = 2000;
const MAX_BYTES = 1024 * 1024;
/**
 * Before every copy. Windows keeps a pasted text until the promise is renewed (a timer, 10 ms or more), so a copy and
 * paste within that time still gives the text before it: without this pause these tests fail. Hands are far slower.
 */
const HANDS_MS = 60;
/** How slow the PC's answers are (ms), and how many random copies and pastes are tried at that speed. */
const TRIALS: readonly (readonly [number, number])[] = [
  [0, 24],
  [100, 12],
  [500, 6],
  [3000, 3],
  [Infinity, 3],
];

interface Line {
  readonly line: string;
  /** performance.now() when the line was read. */
  readonly at: number;
}

/** The stdout lines of a harness (with a helper inside it): waits for a line that starts with something, at once. */
class Wire {
  private queue: Line[] = [];
  private waiters: (() => void)[] = [];
  private buffer = '';
  readonly exited: Promise<number | null>;

  constructor(private readonly child: ChildProcess) {
    child.stdout?.on('data', (d: Buffer) => {
      this.buffer += d.toString('utf8');
      const parts = this.buffer.split(/\r?\n/);
      this.buffer = parts.pop() ?? '';
      const at = performance.now();
      for (const line of parts) this.queue.push({ line, at });
      this.waiters.splice(0).forEach((w) => w());
    });
    this.exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  }

  /** The first unread line starting with `prefix` (other lines stay), or null after `ms`. */
  async take(prefix: string, ms = 15000): Promise<Line | null> {
    const end = Date.now() + ms;
    for (;;) {
      const at = this.queue.findIndex((l) => l.line.startsWith(prefix));
      if (at >= 0) return this.queue.splice(at, 1)[0]!;
      const left = end - Date.now();
      if (left <= 0) return null;
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, left);
        this.waiters.push(done);
      });
    }
  }

  async nextWith(prefix: string, ms = 15000): Promise<string | null> {
    return (await this.take(prefix, ms))?.line ?? null;
  }

  /** True when no line starting with `prefix` arrives within `ms`. */
  async none(prefix: string, ms: number): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return !this.queue.some((l) => l.line.startsWith(prefix));
  }

  /** Forgets everything that arrived so far. */
  drain(): void {
    this.queue = [];
  }

  send(line: string): void {
    this.child.stdin?.write(line + '\n');
  }

  close(): void {
    this.child.stdin?.end();
  }

  kill(): void {
    this.child.kill();
  }
}

/** The connection between the two helpers, with the PC's lines held back for `delayMs` (Infinity: for good). */
class SlowLink {
  delayMs = 0;
  /** Everything the PC sent, to look for text that should not be there. */
  fromPc = '';
  private readonly sockets = new Set<net.Socket>();
  private constructor(
    private readonly server: net.Server,
    readonly port: number,
  ) {}

  static async open(target: number): Promise<SlowLink> {
    const server = net.createServer((pc) => {
      const sandbox = net.connect(target, '127.0.0.1');
      for (const [one, other] of [
        [pc, sandbox],
        [sandbox, pc],
      ] as const) {
        link.sockets.add(one);
        one.on('error', () => undefined);
        one.on('close', () => {
          other.destroy();
          link.sockets.delete(one);
        });
      }
      sandbox.pipe(pc);
      const waiting: Buffer[] = [];
      let stuck = false;
      pc.on('data', (chunk: Buffer) => {
        link.fromPc += chunk.toString('latin1');
        stuck ||= link.delayMs === Infinity;
        if (stuck) return;
        waiting.push(chunk);
        // Each timer sends the oldest chunk, so the order stays also when the delay changes.
        setTimeout(() => {
          const next = waiting.shift();
          if (next && !stuck && !sandbox.destroyed) sandbox.write(next);
        }, link.delayMs).unref();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const link: SlowLink = new SlowLink(server, (server.address() as net.AddressInfo).port);
    return link;
  }

  /** Ends the connections, not the way to make new ones. */
  cut(): void {
    this.sockets.forEach((s) => s.destroy());
  }

  close(): void {
    this.cut();
    this.server.close();
  }
}

/** One clipboard with its helper. */
class Side extends Wire {
  async ask(line: string, answer: string): Promise<string> {
    this.send(line);
    return (await this.nextWith(answer, 20000)) ?? '';
  }
  async copy(text: string): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, HANDS_MS));
    return (await this.ask('harness-copy ' + b64(text), 'harness-')) === 'harness-ok';
  }
  async copyOther(): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, HANDS_MS));
    return (await this.ask('harness-other', 'harness-')) === 'harness-ok';
  }
  /** What a program gets when it pastes (null: nothing), and how long it waited. */
  async paste(): Promise<{ readonly text: string | null; readonly ms: number }> {
    const [, ms, value] = (await this.ask('harness-paste', 'harness-pasted')).split(' ');
    return { text: !value || value === '-' ? null : Buffer.from(value, 'base64').toString('utf8'), ms: Number(ms) };
  }
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export const clipboardLiveSuite: Suite = {
  name: 'clipboard-live',
  covers: ['sandbox/csharp/Clipboard*.cs', 'native/csharp/HostTools/HostClipboard.cs'],
  title: 'live: copy and paste between two isolated clipboards, over a fast, slow and stopped connection',
  live: true,
  timeoutMs: 240000,
  run: async (t) => {
    t.section('clipboard helpers (private window stations)');
    if (process.platform !== 'win32' || !fs.existsSync(CSC)) {
      t.check(true, 'skipped: needs Windows and its C# compiler');
      return;
    }
    const csharp = (n: string): string => path.join(t.packageRoot, 'sandbox', 'csharp', n);
    const work = t.dir('clipboard-live');
    const compile = (out: string, files: string[]): string => {
      const exe = path.join(work, out);
      // SBX_TEST: the test says whether the sandbox window is in front.
      const args = ['/nologo', '/define:SBX_TEST', '/out:' + exe, ...files];
      const built = spawnSync(CSC, args, { encoding: 'utf8', windowsHide: true });
      t.check(built.status === 0, out + ' compiles (C# 5)', built.stdout);
      return exe;
    };
    const parts = ['Bridge', 'Text', 'Watch', 'Events', 'Link', 'Offer'].map((n) => csharp('Clipboard' + n + '.cs'));
    const bridgeExe = compile('ClipboardBridge.exe', parts);
    const harness = path.join(t.packageRoot, 'src', 'selftest', 'support', 'ClipboardHarness.cs');
    const harnessExe = compile('ClipboardHarness.exe', [harness]);
    const toolsExe = compile('HostTools.exe', hostToolsSources(t.packageRoot));

    const usage = spawnSync(bridgeExe, ['watch'], { encoding: 'utf8', windowsHide: true });
    t.check(usage.status === 2, 'watch without --parent is a usage error', String(usage.status));

    const sides: Side[] = [];
    const start = (helper: string, args: string[]): Side => {
      const side = new Side(
        spawn(harnessExe, [helper, ...args], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }),
      );
      sides.push(side);
      return side;
    };
    const token = crypto.randomBytes(32).toString('hex');
    const startSandbox = (port: number, which = 'both'): Side => {
      const bytes = String(MAX_BYTES);
      const args = ['serve', '--max-bytes', bytes, '--sides', which, '--listen', 'loopback', '--port', String(port)];
      const side = start(bridgeExe, args);
      side.send('token ' + token);
      return side;
    };
    const startPc = (which = '1 1'): Side => {
      const side = start(toolsExe, ['clipboard-link', '--max-bytes', String(MAX_BYTES)]);
      side.send('sides ' + which);
      return side;
    };
    const front = async (pc: Side, inFront: boolean): Promise<void> => {
      await pc.ask('test-front ' + (inFront ? 1 : 0), 'test-front-ok');
    };
    const connect = async (pc: Side, sandbox: Side, link: SlowLink): Promise<boolean> => {
      sandbox.drain();
      const pcSays = await pc.ask('link 127.0.0.1 ' + link.port + ' ' + token, 'linked');
      return pcSays === 'linked' && (await sandbox.nextWith('linked', 10000)) === 'linked';
    };
    const seed = 'selftest-' + crypto.randomBytes(4).toString('hex');
    let made = 0;
    const text = (): string => seed + '-' + ++made;
    const links: SlowLink[] = [];

    try {
      const port = await freePort();
      const sandbox = startSandbox(port);
      const names = await sandbox.ask('harness-names', 'harness');
      if (!names.startsWith('harness-names')) {
        t.check(true, 'skipped: no private window station here (' + names + ')');
        return;
      }
      const pc = startPc();
      const pcNames = await pc.ask('harness-names', 'harness');
      t.check(
        !names.includes('WinSta0') && !pcNames.includes('WinSta0') && names !== pcNames,
        'each side has a window station of its own, not WinSta0',
        names + ' / ' + pcNames,
      );
      t.check((await sandbox.nextWith('ready')) === 'ready' && (await pc.nextWith('ready')) === 'ready', 'both ready');
      const link = await SlowLink.open(port);
      links.push(link);

      t.section('no PC helper');
      {
        const own = text();
        await sandbox.copy(own);
        t.equal((await sandbox.paste()).text, own, 'copy and paste inside the sandbox works without the PC');
        await pc.copy(text());
        await front(pc, true);
        t.check(await connect(pc, sandbox, link), 'the PC connects');
        await pc.copy(own + '-pc');
        t.equal((await sandbox.paste()).text, own + '-pc', 'and from then on the newest copy counts');
      }

      t.section('the reported orders');
      {
        const first = text();
        await front(pc, false);
        await pc.copy(first);
        await front(pc, true);
        t.equal((await sandbox.paste()).text, first, 'copy on the PC, switch, paste at once: the first paste has it');
        const second = text();
        await front(pc, false);
        await pc.copy(second);
        await front(pc, true);
        t.equal((await sandbox.paste()).text, second, 'a new copy, switch, paste at once: not the one before');
        const inside = text();
        await sandbox.copy(inside);
        t.equal((await sandbox.paste()).text, inside, 'a copy made in the sandbox after that is what it pastes');
        const third = text();
        await pc.copy(third);
        t.equal((await sandbox.paste()).text, third, 'then a new one on the PC: the older ones do not come back');
        t.equal((await sandbox.paste()).text, third, 'pasted a second time: the same');
        await pc.copy(text());
        const quick = text();
        await pc.copy(quick);
        t.equal((await sandbox.paste()).text, quick, 'two quick copies: the second');
      }

      t.section('sizes and kinds');
      {
        const big = 'ä'.repeat(MAX_BYTES / 2 - 100) + text();
        await pc.copy(big);
        const pasted = await sandbox.paste();
        t.check(pasted.text === big && pasted.ms < PASTE_LIMIT_MS, 'a 1 MB text arrives (' + pasted.ms + ' ms)');
        await pc.copy('x'.repeat(MAX_BYTES + 1));
        t.equal((await sandbox.paste()).text, null, 'over 1 MB: nothing, not the text before');
        await pc.copy(text());
        await sandbox.paste();
        await pc.copyOther();
        t.equal((await sandbox.paste()).text, null, 'a copy on the PC that is not text: nothing, not the text before');
        await pc.copy(text());
        await sandbox.paste();
        await sandbox.copyOther();
        t.equal((await sandbox.paste()).text, null, 'the same for such a copy in the sandbox');
      }

      t.section('from the sandbox to the PC');
      {
        const value = text();
        await sandbox.copy(value);
        t.check(
          (await t.waitFor(async () => (await pc.paste()).text === value, 5000, 20)) === true,
          'a copy reaches the PC',
        );
      }

      t.section('not in front');
      {
        // Longer than the 2 seconds a copy may still arrive after you left the window.
        await front(pc, false);
        const secret = crypto.randomBytes(24).toString('hex');
        await pc.copy(secret);
        const got = (await sandbox.paste()).text;
        t.check(got !== null && !got.startsWith(secret), "a program in the sandbox gets the sandbox's own copy");
        t.check(!link.fromPc.includes(b64(secret)), 'the PC sent nothing of the text');
        await new Promise((resolve) => setTimeout(resolve, 2100));
        pc.drain();
        await sandbox.copy(text());
        t.equal(await pc.nextWith('stat refused', 5000), 'stat refused', 'a copy from the sandbox is refused');
        t.equal((await pc.paste()).text, secret, "and this PC's clipboard is untouched");
        await pc.copy(secret + '-2');
        await front(pc, true);
        t.equal((await sandbox.paste()).text, secret + '-2', 'back in front: the text of the PC');
      }

      t.section('random orders on a slow connection');
      const waits: number[] = [];
      for (const [delay, count] of TRIALS) {
        link.delayMs = delay;
        const wrong: string[] = [];
        let nothing = 0;
        let longest = 0;
        for (let i = 0; i < count; i++) {
          const newest = text();
          // On a connection slower than the longest wait the sandbox may not know of the PC's last copy yet: a copy
          // there would cross with it, and then the PC's wins.
          const inSandbox = delay < PASTE_LIMIT_MS && crypto.randomInt(3) === 0;
          if (inSandbox) await sandbox.copy(newest);
          else {
            await front(pc, false);
            if (crypto.randomInt(2) === 0) await pc.copy(text());
            await pc.copy(newest);
            await front(pc, true);
          }
          const pasted = await sandbox.paste();
          longest = Math.max(longest, pasted.ms);
          if (delay === 0) waits.push(pasted.ms);
          if (pasted.text === null) nothing++;
          else if (pasted.text !== newest) wrong.push('#' + i);
        }
        t.check(
          wrong.length === 0 && (delay >= PASTE_LIMIT_MS || nothing === 0) && longest < PASTE_LIMIT_MS,
          `answers after ${delay} ms: ${count} pastes, 0 old, ${nothing} empty, longest wait ${longest} ms`,
          'old: ' + wrong.join(' ') + ', empty: ' + nothing + ', longest: ' + longest,
        );
      }

      t.section('connection lost');
      {
        link.delayMs = 0;
        link.cut();
        await pc.nextWith('unlinked', 10000);
        await sandbox.nextWith('unlinked', 10000);
        await connect(pc, sandbox, link);
        const before = text();
        await pc.copy(before);
        t.equal((await sandbox.paste()).text, before, 'a new connection replaces a stopped one');
        link.cut();
        t.equal(await pc.nextWith('unlinked', 10000), 'unlinked', 'the PC notices');
        await sandbox.nextWith('unlinked', 10000);
        await pc.copy(text());
        t.equal((await sandbox.paste()).text, null, "the PC's copy cannot arrive: nothing, not an older one");
        t.equal(await sandbox.nextWith('stat nolink', 5000), 'stat nolink', 'and the sandbox says why');
        const own = text();
        await sandbox.copy(own);
        t.equal((await sandbox.paste()).text, own, 'copy and paste inside the sandbox goes on');
        t.check(await connect(pc, sandbox, link), 'connected again');
        const last = text();
        await pc.copy(last);
        t.equal((await sandbox.paste()).text, last, 'and the newest copy counts again');
      }

      t.section('refusals and directions');
      {
        pc.drain();
        const wrong = await pc.ask('link 127.0.0.1 ' + port + ' ' + 'f'.repeat(64), 'refused');
        t.equal(wrong, 'refused', 'a wrong token is refused');
        const oneWayPort = await freePort();
        const oneWay = startSandbox(oneWayPort, 'toPc');
        const oneWayPc = startPc('1 0');
        await oneWay.nextWith('ready');
        const direct = await SlowLink.open(oneWayPort);
        links.push(direct);
        await front(oneWayPc, true);
        t.check(await connect(oneWayPc, oneWay, direct), 'a sandbox that may only copy out connects');
        const kept = text();
        await oneWayPc.copy(kept);
        t.equal((await oneWay.paste()).text, null, "the PC's text does not enter");
        const out = text();
        await oneWay.copy(out);
        t.check(
          (await t.waitFor(async () => (await oneWayPc.paste()).text === out, 5000, 20)) === true,
          'its own copy goes out',
        );
        t.check(!direct.fromPc.includes(b64(kept)), 'and nothing of the text was sent');
      }
      sandbox.close();
      t.check((await sandbox.exited) === 0, 'the sandbox helper ends when its input closes');
      pc.close();
      t.check((await pc.exited) === 0, 'and so does the PC helper');

      t.section("the terminal's copy watch");
      const powershell = SYSTEM.powershell();
      const script = path.join(t.packageRoot, 'sandbox', 'scripts', 'watch-clipboard.ps1');
      for (const [name, watch] of [
        ['ClipboardBridge watch', start(bridgeExe, ['watch', '--parent', '{self}'])],
        [
          'watch-clipboard.ps1',
          start(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-ProcessId', '{self}']),
        ],
      ] as const) {
        // It says nothing when it is ready (PowerShell compiles first), so copies go on until one is reported.
        const seen = await t.waitFor(async () => {
          await watch.copy(text());
          return watch.nextWith('changed', 500);
        }, 40000);
        t.equal(seen, 'changed', name + ' reports a copy');
      }
    } finally {
      links.forEach((l) => l.close());
      sides.forEach((s) => s.kill());
    }
  },
};
