// audit.processes, sandbox side: Windows records every program started (Security log, event 4688, with its command
// line and process ids); the daemon reads the new events every 15 s, links each to the agent session whose ptyhost
// started it (directly or further down), and leaves them in run\audit\ as small .jsonl files, which the host takes
// into its own log (and deletes). Windows' own background programs are left out. The host treats all of it as
// untrusted (it is checked line by line there, and a session it does not know is dropped).
import fs from 'node:fs';
import path from 'node:path';
import { execResultAsync } from '../runtime/process.js';
import { SYSTEM } from '../../shared/system.js';
import { spawnAsync } from '../../shared/download/index.js';
import { Attributor, parseProcessEvents, type SessionRoot } from './parse.js';
import { dryRun, isWin, run } from '../runtime/paths.js';
import { log, warn } from '../runtime/log.js';
import { session } from '../runtime/session.js';
import { errMsg } from '../../core/util/errors.js';

/** The "Process Creation" audit subcategory (a GUID, so it works in every Windows language). */
const PROCESS_CREATION = '{0CCE922B-69AE-11D9-BED3-505054503030}';
const MAX_PER_PASS = 2000;

const auditOn = (): boolean => Boolean(session.auditProcesses) && isWin && !dryRun;

/** Turns on process-creation auditing with command lines (the registry is new every boot). */
export async function enableProcessAudit(): Promise<void> {
  if (!auditOn()) return;
  // In series; a program that cannot start is ignored, as the synchronous calls did.
  const quiet = async (file: string, args: string[]): Promise<void> => {
    try {
      await spawnAsync(file, args, { windowsHide: true, stdio: 'ignore' });
    } catch {
      // Auditing is best effort: the boot goes on without it.
    }
  };
  await quiet(path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'auditpol.exe'), [
    '/set',
    '/subcategory:' + PROCESS_CREATION,
    '/success:enable',
  ]);
  await quiet(SYSTEM.reg(), [
    'add',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\System\\Audit',
    '/v',
    'ProcessCreationIncludeCmdLine_Enabled',
    '/t',
    'REG_DWORD',
    '/d',
    '1',
    '/f',
  ]);
  log('Audit: programs started in the sandbox are recorded (audit.processes).');
}

const wevtutil = (): string => path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'wevtutil.exe');
const newestRecord = async (): Promise<number> => {
  const r = await execResultAsync(
    wevtutil(),
    ['qe', 'Security', '/q:*[System[(EventID=4688)]]', '/f:xml', '/c:1', '/rd:true'],
    { maxBytes: 64 * 1024 * 1024 },
  );
  return parseProcessEvents(r.stdout).last;
};

/**
 * Reads new process events every 15 s for the daemon's life (from the moment it started: older ones are boot noise).
 * `roots` gives the sessions' ptyhosts, so each program is linked to the session that started it (parse.ts).
 */
export function startProcessCollector(roots: () => readonly SessionRoot[] = () => []): void {
  if (!auditOn()) return;
  let last = 0;
  let busy = true; // the first read (the starting point) runs now; a tick that finds it still running is skipped
  const attributor = new Attributor();
  void newestRecord()
    .then((n) => {
      last = n;
    })
    .catch((e) => warn('audit: ' + errMsg(e)))
    .finally(() => {
      busy = false;
    });
  const pass = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      const r = await execResultAsync(
        wevtutil(),
        [
          'qe',
          'Security',
          '/q:*[System[(EventID=4688) and (EventRecordID>' + last + ')]]',
          '/f:xml',
          '/c:' + MAX_PER_PASS,
        ],
        { maxBytes: 64 * 1024 * 1024 },
      );
      const { lines, last: newest } = parseProcessEvents(r.stdout, { attributor, roots: roots() });
      if (newest) last = newest;
      if (lines.length) {
        await fs.promises.mkdir(run.auditDir, { recursive: true });
        await fs.promises.writeFile(
          path.join(run.auditDir, Date.now() + '-' + process.pid + '.jsonl'),
          lines.join('\n') + '\n',
        );
      }
    } catch (e) {
      warn('audit: ' + errMsg(e));
    } finally {
      busy = false;
    }
  };
  setInterval(() => void pass(), 15000).unref?.();
}
