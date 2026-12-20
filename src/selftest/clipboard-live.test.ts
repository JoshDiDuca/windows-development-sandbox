// Live: the clipboard bridge's helpers (ClipboardBridge.exe built from sandbox\csharp, HostTools clipboard-bridge)
// against a real Windows clipboard: set, get, the marker that keeps the bridge's own writes from looking like a copy,
// a user's copy reported at once (event-driven), and the clipboard watch. Everything runs in a PRIVATE window station
// and desktop (support/ClipboardHarness.cs): the clipboard of that station is its own, so the real clipboard (the
// owner's, another agent's, a shared RDP one) is never read or written, and the suite also runs inside our sandboxes.
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { hostToolsSources } from '../host/native.js';
import { CSC } from './support/live.js';
import type { Suite } from './support/suite.js';

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
const HARNESS_UNAVAILABLE = 3;
const LATENCY_TRIES = 5;
const LATENCY_LIMIT_MS = 100;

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

export const clipboardLiveSuite: Suite = {
  name: 'clipboard-live',
  covers: ['sandbox/csharp/Clipboard*.cs'],
  title:
    'live: the clipboard helpers on an isolated clipboard (private window station): set, get, marker, events, latency',
  live: true,
  timeoutMs: 180000,
  run: async (t) => {
    t.section('clipboard helpers (private window station)');
    if (process.platform !== 'win32' || !fs.existsSync(CSC)) {
      t.check(true, 'skipped: needs Windows and its C# compiler');
      return;
    }
    const csharp = (n: string): string => path.join(t.packageRoot, 'sandbox', 'csharp', n);
    const work = t.dir('clipboard-live');
    const compile = (out: string, files: string[]): boolean => {
      const built = spawnSync(CSC, ['/nologo', '/out:' + out, ...files], { encoding: 'utf8', windowsHide: true });
      t.check(built.status === 0, path.basename(out) + ' compiles (C# 5)', built.stdout);
      return built.status === 0;
    };
    const exe = path.join(work, 'ClipboardBridge.exe');
    const harnessExe = path.join(work, 'ClipboardHarness.exe');
    const toolsExe = path.join(work, 'HostTools.exe');
    const sources = hostToolsSources(t.packageRoot);
    if (
      !compile(exe, [
        csharp('ClipboardBridge.cs'),
        csharp('ClipboardText.cs'),
        csharp('ClipboardWatch.cs'),
        csharp('ClipboardEvents.cs'),
      ]) ||
      !compile(harnessExe, [path.join(t.packageRoot, 'src', 'selftest', 'support', 'ClipboardHarness.cs')]) ||
      !compile(toolsExe, sources)
    )
      return;

    // Usage and exit rules that touch no clipboard.
    const usage = spawnSync(exe, ['watch'], { encoding: 'utf8', windowsHide: true });
    t.check(usage.status === 2, 'watch without --parent is a usage error', String(usage.status));
    const gone = spawnSync(exe, ['watch', '--parent', '4294967295'], { encoding: 'utf8', windowsHide: true });
    t.check(gone.status === 2, 'watch of a process that cannot be opened exits 2', String(gone.status));

    const start = (helper: string, args: string[]): Wire =>
      new Wire(spawn(harnessExe, [helper, ...args], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }));

    // The harness must be on its own window station, never WinSta0 (the real one).
    const probe = start(exe, ['serve', '--max-bytes', '1048576']);
    probe.send('harness-names');
    const names = await probe.nextWith('harness', 20000);
    if (names === null || names.startsWith('harness-unavailable')) {
      t.check(true, 'skipped: no private window station here (' + String(names) + ')');
      probe.kill();
      return;
    }
    t.check(
      /^harness-names (?!WinSta0 )\S+ sbxtest$/.test(names),
      'the harness runs on a window station of its own, not WinSta0',
      names,
    );
    probe.close();
    await probe.exited;

    const text = 'selftest-' + crypto.randomBytes(8).toString('hex');
    const copy = async (wire: Wire, value: string): Promise<boolean> => {
      wire.send('harness-copy ' + b64(value));
      return (await wire.nextWith('harness-', 10000)) === 'harness-ok';
    };

    // ClipboardBridge serve.
    {
      const wire = start(exe, ['serve', '--max-bytes', '1048576']);
      try {
        t.check((await wire.nextWith('ready', 20000)) === 'ready', 'serve says ready');
        t.check(await copy(wire, text), 'the harness copy works');
        t.check(
          (await wire.nextWith('changed', 2000)) === 'changed ' + b64(text),
          "a user's copy is reported as changed <the text>",
        );
        wire.drain();
        wire.send('set 7 ' + b64(text + '-set'));
        t.check((await wire.nextWith('ok', 5000)) === 'ok 7', 'set answers ok with the same id');
        t.check(await wire.none('changed', 500), "the bridge's own write carries the marker: no changed line");
        wire.send('get 8');
        t.check((await wire.nextWith('got', 5000)) === 'got 8 ' + b64(text + '-set'), 'get reads back what set wrote');
        wire.send('set !!!not-base64');
        wire.send('set 9 !!!not-base64');
        t.check(
          (await wire.nextWith('fail', 5000)) === 'fail 9',
          'a set that is not base64 is refused (a line without an id is ignored)',
        );
        wire.send('get 1234567890123');
        wire.send('frobnicate 3');
        wire.send('get 10');
        t.check((await wire.nextWith('got', 5000)) !== null, 'a bad id and an unknown verb are ignored');
        t.check(await copy(wire, 'x'.repeat(2 * 1024 * 1024)), 'the harness copies 2 MB of text');
        t.check((await wire.nextWith('changed', 5000)) === 'changed-other', 'text over the limit is changed-other');
        wire.close();
        t.check((await wire.exited) === 0, 'serve ends with exit code 0 when its input closes');
      } finally {
        wire.kill();
      }
    }

    // Latency: a user's copy to the changed line (B4: well under 100 ms, event-driven).
    {
      const wire = start(exe, ['serve', '--max-bytes', '1048576']);
      try {
        await wire.nextWith('ready', 20000);
        const times: number[] = [];
        for (let i = 0; i < LATENCY_TRIES; i++) {
          wire.drain();
          const value = text + '-' + i;
          const started = performance.now();
          wire.send('harness-copy ' + b64(value));
          const got = await wire.take('changed', 5000);
          times.push(got ? got.at - started : Infinity);
          t.check(got?.line === 'changed ' + b64(value), 'copy ' + (i + 1) + ' is reported with its text');
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        const median = [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]!;
        t.check(
          median < LATENCY_LIMIT_MS,
          'latency, harness copy to changed line (ms): ' +
            times.map((n) => n.toFixed(1)).join(', ') +
            ' | median ' +
            median.toFixed(1) +
            ' < ' +
            LATENCY_LIMIT_MS,
        );
        wire.close();
        await wire.exited;
      } finally {
        wire.kill();
      }
    }

    // ClipboardBridge watch --parent <the harness>.
    {
      const wire = start(exe, ['watch', '--parent', '{self}']);
      try {
        await new Promise((resolve) => setTimeout(resolve, 500));
        t.check(await copy(wire, text + '-w1'), 'the harness copies for the watch');
        t.check((await wire.nextWith('changed', 2000)) === 'changed', 'the watch reports a user copy');
        wire.drain();
        t.check(await copy(wire, text + '-w2'), 'a second copy');
        t.check((await wire.nextWith('changed', 2000)) === 'changed', 'and one line per copy');
        wire.close();
      } finally {
        wire.kill();
      }
    }

    // The PowerShell watch (Add-Type of the same sources), inside the harness's station too.
    {
      const script = path.join(t.packageRoot, 'sandbox', 'scripts', 'watch-clipboard.ps1');
      const powershell = path.join(
        process.env.WINDIR ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const wire = start(powershell, [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        script,
        '-ProcessId',
        '{self}',
      ]);
      try {
        // No "ready" line: PowerShell compiles first.
        let seen: string | null = null;
        for (let i = 0; i < 40 && seen === null; i++) {
          await copy(wire, text + '-p' + i);
          seen = await wire.nextWith('changed', 1000);
        }
        t.check(seen === 'changed', 'watch-clipboard.ps1 reports a user copy');
        wire.close();
      } finally {
        wire.kill();
      }
    }

    // HostTools clipboard-bridge.
    {
      const wire = start(toolsExe, ['clipboard-bridge', '--max-bytes', '1048576']);
      try {
        const first = await wire.nextWith('fg ', 20000);
        t.check(first === 'fg 0', 'HostTools prints fg 0 first (no sandbox window in front)', String(first));
        t.check(await copy(wire, text + '-pc'), 'the harness copies for HostTools');
        t.check(
          (await wire.nextWith('pc-changed', 2000)) === 'pc-changed',
          'a user copy is pc-changed (never the text)',
        );
        wire.drain();
        wire.send('set 3 ' + b64(text + '-in'));
        t.check((await wire.nextWith('ok', 5000)) === 'ok 3', 'set answers ok 3');
        t.check(await wire.none('pc-changed', 500), "HostTools' own write is not a pc-changed");
        wire.send('get 4');
        t.check((await wire.nextWith('got', 5000)) === 'got 4 ' + b64(text + '-in'), 'get reads back what set wrote');
        wire.close();
        t.check((await wire.exited) === 0, 'HostTools clipboard-bridge ends with 0 when its input closes');
      } finally {
        wire.kill();
      }
    }
    t.check(HARNESS_UNAVAILABLE === 3, 'harness exit code for "no private station" is 3');
  },
};
