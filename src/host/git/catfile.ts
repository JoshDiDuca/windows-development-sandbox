// One long-lived `git cat-file --batch` per repository: objects (a commit, a tree) are read through it instead of a new
// git process each time (process start is the cost on this PC). It runs in the same hardened environment as every other
// call (shadow git dir, hooks off, no system or global config), asks only for full object ids, restarts after any
// error and ends after 60 s without a request.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { SYSTEM } from '../../shared/system.js';
import { assertRev, type GitRunner } from './runner.js';

const IDLE_MS = 60_000;
const MAX_OBJECT = 4 * 1024 * 1024;

export class CatFile {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private failed = false;
  private idle: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly runner: GitRunner,
    private readonly gitDir: string,
  ) {}

  private start(): ChildProcessWithoutNullStreams {
    const spec = this.runner.longRunning(['--git-dir=' + this.gitDir, 'cat-file', '--batch']);
    const child = spawn(spec.exe, spec.args, {
      shell: false,
      windowsHide: true,
      env: spec.env,
      cwd: spec.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.failed = false;
    this.buffer = Buffer.alloc(0);
    child.stdout.on('data', (d: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, d]);
      if (this.buffer.length > MAX_OBJECT * 2) this.failed = true;
      this.waiter?.();
    });
    child.stderr.on('data', () => undefined);
    child.stdin.on('error', () => {
      this.failed = true;
      this.waiter?.();
    });
    child.on('error', () => {
      this.failed = true;
      this.waiter?.();
    });
    child.on('close', () => {
      if (this.child === child) this.child = null;
      this.failed = true;
      this.waiter?.();
    });
    this.child = child;
    this.runner.started++;
    return child;
  }

  /** The object's bytes, or null when it is not there. Requests are answered one at a time. */
  read(oid: string): Promise<Buffer | null> {
    const run = this.chain.then(
      () => this.readNow(assertRev(oid)),
      () => this.readNow(assertRev(oid)),
    );
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async readNow(oid: string): Promise<Buffer | null> {
    if (this.idle) clearTimeout(this.idle);
    try {
      const child = this.child ?? this.start();
      child.stdin.write(oid + '\n');
      const answer = await this.answer();
      return answer;
    } catch (e) {
      this.close();
      throw e;
    } finally {
      this.idle = setTimeout(() => this.close(), IDLE_MS);
      this.idle.unref();
    }
  }

  private async answer(): Promise<Buffer | null> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      if (this.failed) throw new Error('git cat-file stopped');
      const nl = this.buffer.indexOf(0x0a);
      if (nl >= 0) {
        const head = this.buffer.subarray(0, nl).toString('utf8');
        if (/ missing$/.test(head)) {
          this.buffer = this.buffer.subarray(nl + 1);
          return null;
        }
        const m = /^[0-9a-f]{40,64} \w+ (\d+)$/.exec(head);
        if (!m) throw new Error('git cat-file answered something unexpected');
        const size = Number(m[1]);
        if (size > MAX_OBJECT) throw new Error('object too large');
        if (this.buffer.length >= nl + 1 + size + 1) {
          const body = Buffer.from(this.buffer.subarray(nl + 1, nl + 1 + size));
          this.buffer = this.buffer.subarray(nl + 1 + size + 1);
          return body;
        }
      }
      if (Date.now() > deadline) throw new Error('git cat-file took too long');
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
        setTimeout(resolve, 200).unref();
      });
      this.waiter = null;
    }
  }

  close(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const child = this.child;
    this.child = null;
    if (child?.pid !== undefined)
      spawn(SYSTEM.taskkill(), ['/T', '/F', '/PID', String(child.pid)], { shell: false, windowsHide: true });
  }
}
