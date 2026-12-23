// `exec` requests: a command run for the host in the workspace.
import { spawn, type ChildProcess } from 'node:child_process';
import { stat } from 'node:fs/promises';
import type { GuestRequest } from '../../core/types.js';
import { SYSTEM } from '../../shared/system.js';
import { exists } from '../runtime/fs.js';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { execResultAsync } from '../runtime/process.js';
import { isWin } from '../runtime/paths.js';
import { session } from '../runtime/session.js';
import { CMD_LINE_MAX, commandLine, programFile } from '../sessions/cmdline.js';
import { withRegistryPathAsync } from '../setup/environment.js';
import { errMsg } from '../../core/util/errors.js';
import { closeTidy } from './close-tidy.js';
import { provisioner } from './project-provisioner.js';
import { insideWorkspace, respond } from './state.js';

const MAX_OUTPUT = 1024 * 1024;
const TASKKILL_MS = 15000;

let running = 0;
/** How many exec commands run now (the idle shutdown waits for them). */
export function runningExecs(): number {
  return running;
}

function quoteForCmd(a: string): string {
  return /[\s"&|<>^]/.test(a) ? '"' + a.replace(/"/g, '""') + '"' : a;
}

/** Without blocking the daemon: PATH holds mapped folders, which can be slow to answer. */
async function isFile(file: string): Promise<boolean> {
  // Not there, or a folder that cannot be read: cmd would pass it by too.
  return stat(file).then(
    (s) => s.isFile(),
    () => false,
  );
}

function cap(s: string): string {
  return s.length > MAX_OUTPUT ? s.slice(0, MAX_OUTPUT) + '\n[output truncated]' : s;
}

/**
 * Starts the command under cmd.exe. A line longer than cmd accepts starts its program without it, so it arrives whole;
 * one only cmd can run (a builtin, a batch file) goes to cmd, which answers as it does anywhere. With memory protection
 * on it goes through jobrun, which puts it into the agents' job (governor, gate and backstop then cover it); without
 * jobrun it is a plain child of the daemon.
 */
async function startCommand(command: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  // chcp 65001 first: console programs then write UTF-8 (not the OEM code page) into the pipes.
  const line = 'chcp 65001>nul & ' + command.map(quoteForCmd).join(' ');
  const long = line.length > CMD_LINE_MAX;
  const [name = '', ...args] = command;
  const program = long ? await programFile(name, cwd, env, isFile) : null;
  const options = { cwd, env, windowsHide: true, windowsVerbatimArguments: true };
  const jobrun =
    isWin && session.pressureResponse !== false ? await ensureCompiledAsync('jobrun').catch(() => null) : null;
  if (program) {
    if (jobrun) return spawn(jobrun, ['--utf8 ' + commandLine(program, args)], options);
    return spawn(program, args, { cwd, env, windowsHide: true });
  }
  // cmd refuses the whole line, so it never gets to chcp; the line reaches it whole all the same.
  if (jobrun) return spawn(jobrun, ['"' + SYSTEM.cmd() + '" /d /s /c "' + line + '"'], options);
  return spawn(SYSTEM.cmd(), ['/d', '/s', '/c', '"' + line + '"'], options);
}

/** Runs a command for the host without blocking the daemon (other requests and pings keep being answered). */
export async function execCommand(req: Extract<GuestRequest, { kind: 'exec' }>): Promise<void> {
  if (!insideWorkspace(req.cwd) || !exists(req.cwd)) {
    respond(req.id, { ok: false, message: 'Folder is not inside the sandbox workspace: ' + req.cwd });
    return;
  }
  closeTidy.noteCwd(req.cwd);
  // In a project registered after boot, its own environment (its Node, Python, database variables).
  const env = await withRegistryPathAsync(provisioner.provisionedFor(req.cwd)?.env ?? process.env);
  let child: ChildProcess;
  try {
    child = await startCommand(req.command, req.cwd, env);
  } catch (e) {
    respond(req.id, { ok: false, message: 'Could not run the command: ' + errMsg(e) });
    return;
  }
  running++;
  const output = { stdout: '', stderr: '' };
  // setEncoding decodes across chunks: a multi-byte character split between two reads is not mangled.
  const collect =
    (key: 'stdout' | 'stderr') =>
    (d: string): void => {
      if (output[key].length < MAX_OUTPUT) output[key] += d;
    };
  child.stdout?.setEncoding('utf8').on('data', collect('stdout'));
  child.stderr?.setEncoding('utf8').on('data', collect('stderr'));
  // One answer per request: whichever of the end, the error and the timeout comes first.
  let answered = false;
  const finish = (result: { ok: boolean; message: string; exitCode?: number }): void => {
    if (answered) return;
    answered = true;
    clearTimeout(timer);
    running--;
    respond(req.id, { ...result, stdout: cap(output.stdout), stderr: cap(output.stderr) });
  };
  // The timeout ends the whole tree (a grandchild would hold the pipes open and `close` would never fire) and answers.
  let timedOut = false;
  const stopTree = async (): Promise<void> => {
    timedOut = true; // ending the tree also ends the child: its `close` must not answer with the kill's exit code
    if (child.pid)
      await execResultAsync(SYSTEM.taskkill(), ['/T', '/F', '/PID', String(child.pid)], { timeout: TASKKILL_MS });
    child.stdout?.destroy();
    child.stderr?.destroy();
    finish({ ok: false, message: 'stopped after ' + req.timeoutSeconds + ' s', exitCode: -1 });
  };
  const timer = setTimeout(() => void stopTree(), Math.min(req.timeoutSeconds, 3600) * 1000);
  child.on('error', (e) => finish({ ok: false, message: 'Could not run the command: ' + errMsg(e) }));
  child.on('close', (code) =>
    finish(
      timedOut
        ? { ok: false, message: 'stopped after ' + req.timeoutSeconds + ' s', exitCode: -1 }
        : { ok: code === 0, message: code === null ? 'stopped' : 'exit ' + code, exitCode: code ?? -1 },
    ),
  );
}
