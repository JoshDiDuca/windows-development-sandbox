// A program run to its end, described in plain data, so that the daemon can have it started on another thread:
// spawn() holds the calling thread for as long as CreateProcess takes (seconds, on a busy sandbox).
import os from 'node:os';
import { spawn } from 'node:child_process';
import type { MessagePort } from 'node:worker_threads';

export interface ProgramRequest {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Given to the program on its standard input. */
  readonly input?: string;
  readonly timeout?: number;
  readonly windowsHide?: boolean;
  /** Keep what it prints, up to this much of each stream; absent: its output is not read. */
  readonly maxBytes?: number;
  /** os.constants.priority, set right after the start. */
  readonly priority?: number;
}

export interface ProgramResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Why it could not be started at all. */
  readonly failed?: string;
}

/** Messages from the thread that serves. */
export type StarterMessage = { readonly ready: true } | { readonly id: number; readonly result: ProgramResult };

export function runProgram(r: ProgramRequest): Promise<ProgramResult> {
  return new Promise((resolve) => {
    const fail = (why: string): void => resolve({ status: -1, stdout: '', stderr: why, failed: why });
    let stdout = '';
    let stderr = '';
    try {
      const out = r.maxBytes === undefined ? 'ignore' : 'pipe';
      const child = spawn(r.file, [...r.args], {
        stdio: [r.input === undefined ? 'ignore' : 'pipe', out, out],
        windowsHide: r.windowsHide ?? true,
        ...(r.cwd !== undefined ? { cwd: r.cwd } : {}),
        ...(r.env !== undefined ? { env: r.env } : {}),
        ...(r.timeout !== undefined ? { timeout: r.timeout } : {}),
      });
      if (r.priority !== undefined && child.pid !== undefined) {
        try {
          os.setPriority(child.pid, r.priority);
        } catch {
          // It has ended already, or keeps the normal priority.
        }
      }
      const max = r.maxBytes ?? 0;
      child.stdout?.setEncoding('utf8').on('data', (c: string) => {
        if (stdout.length < max) stdout += c;
      });
      child.stderr?.setEncoding('utf8').on('data', (c: string) => {
        if (stderr.length < max) stderr += c;
      });
      child.stdin?.on('error', () => undefined); // it ended without reading: its exit code says so
      child.stdin?.end(r.input);
      child.once('error', (e) => fail(e.message));
      child.once('close', (code) => resolve({ status: code ?? -1, stdout, stderr }));
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    }
  });
}

/** The serving side, on the starter thread: each request is run as it arrives. */
export function servePrograms(port: MessagePort, run: typeof runProgram = runProgram): void {
  port.on('message', (m: { id: number; request: ProgramRequest }) => {
    void run(m.request).then((result) => port.postMessage({ id: m.id, result } satisfies StarterMessage));
  });
  port.postMessage({ ready: true } satisfies StarterMessage);
}
