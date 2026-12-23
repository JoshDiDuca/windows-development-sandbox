// Starts one ptyhost (the ConPTY bridge, sandbox/csharp/PtyHost.cs) per agent session and waits for it to listen.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { portOpen } from '../runtime/ports.js';
import { execResultAsync } from '../runtime/process.js';
import { logsDir, run, toolsDir } from '../runtime/paths.js';
import { session } from '../runtime/session.js';
import { ptyHostInput } from './cmdline.js';

export function ensurePtyHostAsync(): Promise<string> {
  return ensureCompiledAsync('ptyhost');
}

/** Resolves when ptyhost listens; rejects early if it exits first (e.g. the agent could not be started). */
export async function waitForPtyHost(child: ChildProcess, port: number, timeoutMs: number): Promise<void> {
  let exitCode: number | null | undefined;
  child.once('exit', (code) => {
    exitCode = code;
  });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exitCode !== undefined) throw new Error('the session host stopped right away (exit ' + exitCode + ')');
    if (await portOpen(port)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the session host did not start listening on port ' + port);
}

export function ptyHostLog(id: string): string {
  return path.join(logsDir, 'ptyhost-' + id + '.log');
}

/** The last lines of a session's ptyhost log (the agent's final output is written there when it exits). */
export function ptyHostLogTail(id: string, lines = 12): string {
  try {
    return fs.readFileSync(ptyHostLog(id), 'utf8').trim().split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

export interface PtyHostOptions {
  exe: string;
  port: number;
  token: string;
  cols: number;
  rows: number;
  command: string;
  restartCommand: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  id: string;
  /** A shell is the user's: only the session's end ends what it started. */
  kind: 'agent' | 'shell';
  remote: boolean;
}

/**
 * conpty.dll (+ OpenConsole.exe) the host downloaded, when provisioning.conpty is on; ptyhost falls back to Windows'
 * own.
 */
const present = (file: string): Promise<boolean> =>
  fs.promises.access(file).then(
    () => true,
    () => false,
  );

const conptyDll = async (): Promise<string | null> => {
  const dll = path.join(toolsDir, 'conpty', 'conpty.dll');
  return session.provisioning.conpty?.enabled !== false &&
    (await present(dll)) &&
    (await present(path.join(toolsDir, 'conpty', 'OpenConsole.exe')))
    ? dll
    : null;
};

/**
 * Build servers are reused inside one session and never across sessions (the session's job ends them, which would
 * break another session's build): MSBuild nodes get a handshake salt of the session's id, and Gradle's daemon registry
 * is a folder of the session's own (`jobrun --session` does the same for a terminal tab).
 */
export function sessionBuildEnv(id: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const daemons = env.SBX_GRADLE_DAEMONS;
  return {
    MSBUILDNODEHANDSHAKESALT: id,
    ...(daemons
      ? {
          GRADLE_OPTS: [env.GRADLE_OPTS, '-Dorg.gradle.daemon.registry.base=' + path.join(daemons, id)]
            .filter(Boolean)
            .join(' '),
        }
      : {}),
  };
}

/**
 * Starts ptyhost detached, so closing a terminal tab never kills the agent; when the agent exits, ptyhost closes the
 * session's job and everything it started ends. The command lines go through stdin: an agent's can be nearly as long
 * as Windows allows, and quoted again as arguments they would make ptyhost's own longer still.
 */
export async function startPtyHost(o: PtyHostOptions): Promise<ChildProcess> {
  await fs.promises.mkdir(run.treesDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...o.env,
    PTYHOST_BIND: o.remote ? 'any' : 'loopback',
    PTYHOST_TREE_FILE: run.treeFile(o.id),
    PTYHOST_NOTICE_FILE: run.noticeFile,
    PTYHOST_SESSION_ID: o.id,
    PTYHOST_SESSION_KIND: o.kind,
    // The flight recorder (SandboxTools) reads who connected from this file.
    PTYHOST_VIEWER_LOG: path.join(os.tmpdir(), 'agent-sandbox', 'flight', 'viewers.log'),
    PTYHOST_END_PROCESSES: session.hygiene?.endSessionProcesses === false ? '0' : '1',
  };
  Object.assign(env, sessionBuildEnv(o.id, env));
  delete env.PTYHOST_CONPTY;
  const dll = await conptyDll();
  if (dll) env.PTYHOST_CONPTY = dll;
  const input = ptyHostInput(o.command, o.restartCommand);
  const child = spawn(o.exe, [String(o.port), o.token, String(o.cols), String(o.rows), ptyHostLog(o.id)], {
    cwd: o.cwd,
    env,
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  });
  // A ptyhost that could not start or ended at once: waitForPtyHost reports it, the broken pipe says nothing more.
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(input);
  return child;
}

/** How long `ptyhost --end-tree` may take (a process snapshot and a few TerminateProcess calls). */
const END_TREE_MS = 30000;

/**
 * Ends what a session's ptyhost left running when it was itself ended (Task Manager, a crash): its program and what
 * that started, from the tree it recorded in run/trees (PTYHOST_TREE_FILE). ptyhost deletes the record when it ends the
 * tree itself, so a record left behind is the sign. `ptyhost --end-tree` checks every process by id and start time (a
 * reused id is never ended), spares the shared ones (databases, sccache ...) and does nothing while the ptyhost that
 * wrote it still runs. Resolves with what it did, or null when there was nothing to do.
 */
export async function endLeftoverTree(id: string, exe?: string): Promise<string | null> {
  const file = run.treeFile(id);
  if (!(await present(file))) return null;
  const helper = exe ?? (await ensurePtyHostAsync());
  const r = await execResultAsync(helper, ['--end-tree', file], { timeout: END_TREE_MS });
  // 3: the ptyhost that wrote it still runs (its session goes on): the record stays.
  if (r.status === 3) return null;
  try {
    await fs.promises.rm(file, { force: true });
  } catch {
    /* removed by the next sweep (or the host's reset at the next launch) */
  }
  return r.status === 0 ? r.stdout.trim().slice(0, 200) : 'could not end them (code ' + r.status + ')';
}

/** Session ids with a process tree recorded (running sessions, and any whose ptyhost was ended). */
export async function recordedTrees(): Promise<string[]> {
  try {
    return (await fs.promises.readdir(run.treesDir))
      .filter((n) => /^[A-Za-z0-9_-]{1,64}\.json$/.test(n))
      .map((n) => n.slice(0, -'.json'.length));
  } catch {
    return [];
  }
}
