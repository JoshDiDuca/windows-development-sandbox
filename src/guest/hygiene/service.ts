// Starts hygiene.exe (sandbox\csharp\Hygiene*.cs) once for the daemon's life: it ends processes an agent left hung
// (rule 1), reports the ones it forgot (rule 2) and watches the free space of C:. The daemon only starts it and keeps
// it running; it never waits on it. State: <ProgramData>\AgentSandboxDaemon\hygiene (config, status), log in the
// data folder. Design: docs/design/agent-hygiene-2026-12.md.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HygieneStatusSchema, hygieneDir, hygieneStatusFile } from '../../shared/hygiene/status.js';
import { readGuestValidAsync } from '../../shared/io/bounded.js';
import { errMsg } from '../../core/util/errors.js';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { isWin, logsDir, run, testMode } from '../runtime/paths.js';
import { session } from '../runtime/session.js';
import { log, warn } from '../runtime/log.js';

/** The defaults of the hygiene settings, for launch folders without session.hygiene (core/config has them). */
const DEFAULT_STRAY_MINUTES = 60;
const DEFAULT_NOTICE_MINUTES = 120;
const DEFAULT_WARN_GB = 8;
const DEFAULT_CLEAN_GB = 4;
const SCAN_SECONDS = 60;
const MAX_RESTARTS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

export function hygieneStateDir(): string {
  return (
    process.env.AGENT_DAEMON_STATE_DIR ?? path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'AgentSandboxDaemon')
  );
}

/** The watch's settings as it reads them; null = that rule is off. */
export function hygieneConfig(stateDir: string): Record<string, unknown> {
  const h = session.hygiene;
  return {
    jobsDir: process.env.PTYHOST_JOBS_DIR ?? path.join(stateDir, 'jobs'),
    statusFile: hygieneStatusFile(stateDir),
    logFile: path.join(logsDir, 'hygiene.log'),
    noticeFile: run.noticeFile,
    strayMinutes: h ? h.strayMinutes : DEFAULT_STRAY_MINUTES,
    noticeMinutes: h ? h.noticeMinutes : DEFAULT_NOTICE_MINUTES,
    diskWarnGb: h ? h.diskWarnGb : DEFAULT_WARN_GB,
    diskCleanGb: h ? h.diskCleanGb : DEFAULT_CLEAN_GB,
    scanSeconds: SCAN_SECONDS,
  };
}

/** The status file is read at most this often by the idle check. */
const STATUS_CACHE_MS = 60 * 1000;
/** A status older than this means the watch is not running: it says nothing about live agents. */
const STATUS_MAX_AGE_MS = 3 * 60 * 1000;
let cached: { at: number; ids: string[] } | null = null;

/**
 * True when an agent runs in this sandbox that the daemon did not start (a Claude in a Windows Terminal tab): it keeps
 * a headless sandbox up. `own` are the ids of the daemon's own sessions. Read at most once a minute, without blocking.
 */
export async function agentOutsideDaemon(own: ReadonlySet<string>): Promise<boolean> {
  if (!isWin || testMode) return false;
  const now = Date.now();
  if (!cached || now - cached.at >= STATUS_CACHE_MS) {
    const status = await readGuestValidAsync(HygieneStatusSchema, hygieneStatusFile(hygieneStateDir()), 256 * 1024);
    const fresh = status && now - Date.parse(status.updatedAt) <= STATUS_MAX_AGE_MS ? status : null;
    cached = { at: now, ids: (fresh?.sessions ?? []).filter((s) => s.kind === 'agent').map((s) => s.session) };
  }
  return cached.ids.some((id) => !own.has(id));
}

/** Compiles and starts the watch; restarts it when it dies (at most 5 times an hour). Never throws, never blocks. */
export async function startHygiene(): Promise<void> {
  if (!isWin || testMode) return;
  const stateDir = hygieneStateDir();
  const dir = hygieneDir(stateDir);
  await fs.promises.mkdir(dir, { recursive: true });
  const configFile = path.join(dir, 'config.json');
  await fs.promises.writeFile(configFile, JSON.stringify(hygieneConfig(stateDir)));
  const exe = await ensureCompiledAsync('hygiene');
  const starts: number[] = [];
  const launch = (): void => {
    const now = Date.now();
    while (starts.length && now - (starts[0] as number) > HOUR_MS) starts.shift();
    if (starts.length >= MAX_RESTARTS_PER_HOUR) {
      warn('hygiene watch stopped ' + MAX_RESTARTS_PER_HOUR + ' times in an hour; not restarting it');
      return;
    }
    starts.push(now);
    try {
      const child = spawn(exe, ['--config', configFile], { detached: true, windowsHide: true, stdio: 'ignore' });
      child.on('error', (e) => warn('hygiene watch could not start: ' + errMsg(e)));
      child.on('exit', (code) => {
        // 0: another copy holds the single-instance mutex (or it was told to stop): nothing to restart.
        if (code === 0) return;
        warn('hygiene watch ended (exit ' + String(code) + '); starting it again');
        setTimeout(launch, 5000).unref();
      });
      child.unref();
    } catch (e) {
      warn('hygiene watch could not start: ' + errMsg(e));
    }
  };
  launch();
  log('Hygiene watch started (stray programs, disk space); log: ' + path.join(logsDir, 'hygiene.log'));
}
