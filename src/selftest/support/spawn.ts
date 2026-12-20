// Starting processes from a test without blocking it: a PowerShell start costs 1-2 s, so checks start them
// concurrently (inParallel) instead of one after another with spawnSync.
import { spawn } from 'node:child_process';
import { SYSTEM } from '../../shared/system.js';

export interface ProcResult {
  readonly status: number | null;
  readonly out: string;
  readonly err: string;
  readonly ms: number;
}

export interface ProcOptions {
  readonly input?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

/** How many PowerShell starts at once: 8 at once already slow each other down. */
export const PS_AT_ONCE = 6;

/** Runs a program and collects its output. Never throws: a start error goes into `err`. */
export function runProcess(exe: string, args: readonly string[], options: ProcOptions = {}): Promise<ProcResult> {
  const started = Date.now();
  return new Promise<ProcResult>((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (status: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status, out, err, ms: Date.now() - started });
    };
    try {
      const child = spawn(exe, [...args], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      timer = setTimeout(() => {
        err += '\ntimed out after ' + Math.round((options.timeoutMs ?? 120000) / 1000) + ' s';
        child.kill();
        finish(null);
      }, options.timeoutMs ?? 120000);
      child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
      child.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
      child.stdin.on('error', () => undefined); // the program may exit before reading its input
      child.on('error', (e) => {
        err += String(e.message);
        finish(null);
      });
      child.on('close', (code) => finish(code));
      child.stdin.end(options.input ?? '');
    } catch (e) {
      err += e instanceof Error ? e.message : String(e);
      finish(null);
    }
  });
}

/** powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <script> ...args */
export function runPowerShellFile(
  script: string,
  args: readonly string[],
  options: { readonly timeoutMs?: number } = {},
): Promise<ProcResult> {
  return runProcess(
    SYSTEM.powershell(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
    options,
  );
}

/** Runs fn over items, at most `limit` at a time; results in the order of `items`. */
export async function inParallel<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}
