// audit.processes, sandbox side: Windows records every program started (Security log, event 4688, with its command
// line and process ids); the daemon is told of the new events (event-feed.ts), links each to the agent session whose
// ptyhost started it (directly or further down), and every 15 s leaves them in run\audit\ as .jsonl files, which the
// host takes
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
import type { Subscription } from './event-feed.js';
import { AuditLines } from './audit-lines.js';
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
const PREDICATE = '(EventID=4688)';
const FLUSH_MS = 15000;

async function query(extra: readonly string[]): Promise<string> {
  const r = await execResultAsync(wevtutil(), ['qe', 'Security', ...extra, '/f:xml'], {
    maxBytes: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(r.stderr.trim().slice(0, 400) || 'wevtutil exit code ' + r.status);
  return r.stdout;
}

/**
 * The new process events, from the moment the daemon started (older ones are boot noise). `roots` gives the sessions'
 * ptyhosts, so each program is linked to the session that started it (parse.ts).
 */
export function processSubscriptions(roots: () => readonly SessionRoot[] = () => []): Subscription[] {
  if (!auditOn()) return [];
  const attributor = new Attributor();
  let files = 0;
  const lines = new AuditLines({
    async write(text) {
      await fs.promises.mkdir(run.auditDir, { recursive: true });
      const name = Date.now() + '-' + process.pid + '-' + ++files + '.jsonl';
      await fs.promises.writeFile(path.join(run.auditDir, name), text);
    },
    warn: (e) => warn('audit: ' + errMsg(e)),
    later: (work) => void setTimeout(work, FLUSH_MS).unref(),
  });
  const take = async (xml: string, lost: number): Promise<number> => {
    if (lost) warn('audit: ' + lost + ' event log records were overwritten before they could be read');
    const parsed = parseProcessEvents(xml, { attributor, roots: roots() });
    await lines.add(parsed.lines);
    return parsed.last;
  };
  return [
    {
      name: 'audit',
      log: 'Security',
      predicate: PREDICATE,
      start: 'new',
      pollMs: FLUSH_MS,
      take: async (xml, lost) => void (await take(xml, lost)),
      async poll(after) {
        if (after === undefined) {
          const newest = await query(['/q:*[System[' + PREDICATE + ']]', '/c:1', '/rd:true']);
          return parseProcessEvents(newest).last;
        }
        const q = '/q:*[System[' + PREDICATE + ' and (EventRecordID>' + after + ')]]';
        return (await take(await query([q, '/c:' + MAX_PER_PASS]), 0)) || after;
      },
    },
  ];
}
