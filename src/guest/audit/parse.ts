// Reading Windows process-creation events (Security log, 4688, as wevtutil prints them) into audit lines, and which
// agent session each program belongs to. Pure, so the self-test can check it on the PC side.
import path from 'node:path';

/** Background programs of Windows itself: never what an agent ran. */
export const NOISE = new Set([
  'conhost.exe',
  'svchost.exe',
  'backgroundtaskhost.exe',
  'runtimebroker.exe',
  'wmiprvse.exe',
  'dllhost.exe',
  'searchprotocolhost.exe',
  'searchfilterhost.exe',
  'taskhostw.exe',
  'sppsvc.exe',
  'wermgr.exe',
  'consent.exe',
  'smartscreen.exe',
  'mpcmdrun.exe',
  'compattelrunner.exe',
  'wevtutil.exe',
  'audiodg.exe',
  'ctfmon.exe',
  'sihost.exe',
  'werfault.exe',
  'msmpeng.exe',
  'nissrv.exe',
  'usoclient.exe',
  'musnotification.exe',
]);

/** The flight recorder's process-creation heartbeat (SandboxTools/Beats.cs): never runs, so it is not audited. */
const HEARTBEAT = 'cmd.exe /d /c rem sandbox-heartbeat';

/** A session's ptyhost: everything it starts (and what those start) is that session's. */
export interface SessionRoot {
  readonly session: string;
  readonly pid: number;
  /** When the ptyhost started and ended (ms); a reused process id outside this window is not the session's. */
  readonly from: number;
  readonly to?: number;
}

/** Windows' clocks and ours differ by a moment: a root counts this long around its window. */
const ROOT_SLACK_MS = 5000;
/** Most process ids remembered (the oldest are forgotten first). */
const MAX_KNOWN = 50000;

/**
 * Follows the process tree through the events themselves: a program belongs to a session when its parent is that
 * session's ptyhost, or a program that belongs to it. Every new process id is recorded (as no session's when its
 * parent is not one's), so an id Windows gives to another process later never inherits a session. A program whose
 * parent was never seen is no session's: nothing is guessed.
 */
export class Attributor {
  private readonly owner = new Map<number, string | null>();

  /** The session of a new process (pid, started by ppid at time t), or undefined. */
  attribute(
    e: { readonly pid: number; readonly ppid: number; readonly t: number },
    roots: readonly SessionRoot[],
  ): string | undefined {
    const root = roots.find(
      (r) => r.pid === e.ppid && e.t >= r.from - ROOT_SLACK_MS && (r.to === undefined || e.t <= r.to + ROOT_SLACK_MS),
    );
    const session = root?.session ?? this.owner.get(e.ppid) ?? undefined;
    this.owner.delete(e.pid);
    this.owner.set(e.pid, session ?? null);
    if (this.owner.size > MAX_KNOWN) this.owner.delete(this.owner.keys().next().value as number);
    return session;
  }
}

const decode = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
const field = (event: string, name: string): string =>
  decode(new RegExp("<Data Name='" + name + "'>([^<]*)</Data>").exec(event)?.[1] ?? '');
/** A process id as the event writes it (0x1a2c). */
const pidOf = (text: string): number => {
  const n = /^0x[0-9a-f]{1,8}$/i.test(text) ? parseInt(text, 16) : /^\d{1,10}$/.test(text) ? Number(text) : 0;
  return Number.isSafeInteger(n) ? n : 0;
};

/**
 * The events in wevtutil's XML output as audit lines, with the newest record id seen. With an attributor and the
 * sessions' roots, each line says which session started it (s), when that is known. Every event goes through the
 * attributor, Windows' own background programs too (they are left out of the lines only afterwards).
 */
export function parseProcessEvents(
  xml: string,
  attribution?: { readonly attributor: Attributor; readonly roots: readonly SessionRoot[] },
): { lines: string[]; last: number } {
  const lines: string[] = [];
  let last = 0;
  for (const event of xml.split('</Event>')) {
    const id = Number(/<EventRecordID>(\d+)<\/EventRecordID>/.exec(event)?.[1] ?? 0);
    if (!id) continue;
    last = Math.max(last, id);
    const program = field(event, 'NewProcessName');
    const t = /SystemTime='([^']+)'/.exec(event)?.[1] ?? new Date().toISOString();
    const pid = pidOf(field(event, 'NewProcessId'));
    const ppid = pidOf(field(event, 'ProcessId'));
    const session =
      attribution && pid && ppid
        ? attribution.attributor.attribute({ pid, ppid, t: Date.parse(t) || Date.now() }, attribution.roots)
        : undefined;
    const command = field(event, 'CommandLine');
    if (!program || NOISE.has(path.win32.basename(program).toLowerCase()) || command === HEARTBEAT) continue;
    lines.push(
      JSON.stringify({
        t,
        k: 'proc',
        p: program.slice(0, 1024),
        c: command.slice(0, 2000),
        pp: field(event, 'ParentProcessName').slice(0, 1024),
        ...(session ? { s: session } : {}),
      }),
    );
  }
  return { lines, last };
}

/** One record of the System or Application event log, as the event tail keeps it. */
export interface TailRecord {
  readonly recordId: number;
  readonly eventId: number;
  readonly log: string;
  readonly provider: string;
  readonly at: string;
  readonly detail: string;
}

const TAIL_MAX_EVENTS = 100;
const TAIL_XML_LIMIT = 4 * 1024 * 1024;

const xmlText = (s: string): string =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();

/** What an event says in one short phrase: the crashing program and code for app crashes and hangs, else its data. */
function tailDetail(eventId: number, provider: string, data: readonly string[]): string {
  if (/^application error$/i.test(provider) && eventId === 1000 && data.length >= 7)
    return 'program ' + data[0] + ' crashed in ' + data[3] + ' code ' + data[6];
  if (/^application hang$/i.test(provider) && eventId === 1002 && data.length >= 1)
    return 'program ' + data[0] + ' stopped responding';
  return data.slice(0, 3).join(' | ').slice(0, 240);
}

/**
 * Reads the events of `wevtutil qe <log> /f:xml` (pure, bounded): the records newer than `afterId`, oldest
 * first, and the newest record id seen (`afterId` when none are newer). Anything else is skipped.
 */
export function parseEventTail(xml: string, log: string, afterId: number): { records: TailRecord[]; newest: number } {
  const records: TailRecord[] = [];
  let newest = afterId;
  for (const chunk of xml.slice(0, TAIL_XML_LIMIT).split('</Event>').slice(0, TAIL_MAX_EVENTS)) {
    const recordId = Number(/<EventRecordID>(\d{1,12})<\/EventRecordID>/.exec(chunk)?.[1]);
    const eventId = Number(/<EventID(?: [^>]{0,100})?>(\d{1,6})<\/EventID>/.exec(chunk)?.[1]);
    if (!Number.isFinite(recordId) || !Number.isFinite(eventId) || recordId <= afterId) continue;
    const provider = xmlText(/<Provider Name=['"]([^'"]{1,100})['"]/.exec(chunk)?.[1] ?? '?');
    const at = /SystemTime=['"]([^'"]{1,40})['"]/.exec(chunk)?.[1] ?? '';
    const data = [...chunk.matchAll(/<Data(?: Name=['"][^'"]{0,60}['"])?>([^<]{0,300})<\/Data>/g)]
      .slice(0, 12)
      .map((m) => xmlText(m[1] ?? ''));
    records.push({ recordId, eventId, log, provider, at, detail: tailDetail(eventId, provider, data) });
    if (recordId > newest) newest = recordId;
  }
  return { records: records.sort((a, b) => a.recordId - b.recordId), newest };
}

/** One log line for a record (pure). */
export function tailLine(r: TailRecord): string {
  return r.at + ' ' + r.log + ' ' + r.provider + ' ' + r.eventId + (r.detail ? ' ' + r.detail : '');
}

/** The lines that still fit under `capBytes` when the file holds `currentBytes` (pure; keeps the oldest). */
export function fitToCap(currentBytes: number, lines: readonly string[], capBytes: number): string[] {
  const fit: string[] = [];
  let size = currentBytes;
  for (const line of lines) {
    size += Buffer.byteLength(line, 'utf8') + 1;
    if (size > capBytes) break;
    fit.push(line);
  }
  return fit;
}
