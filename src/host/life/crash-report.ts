// The crash report: what Windows logged when the sandbox ended and the last minutes of the sandbox's memory log, kept
// in <storage>\logs\crashes (the newest 20).
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks, safeText } from '../../core/util/index.js';
import { writeFileAtomic } from '../../shared/io/index.js';
import { vgpuWarning } from '../launch/risk-notes.js';
import { isStartMemoryFailure } from '../launch/start-retry.js';
import { beforeCrashLines, linesUntil } from './before-crash.js';
import { flightLogFile, flightVerdict, programLogFile } from './flight-watch.js';
import {
  driverListLines,
  guestCrashLines,
  guestStop,
  loadedDriversOf,
  unprovenStopLines,
  type GuestCrashEvidence,
} from './guest-crash.js';
import { readGuestDrivers } from './guest-drivers.js';
import type { GuestDump, SeenVm } from './guest-dump.js';
import { logTail } from './host-log.js';
import { hostMemoryLine, readHostMemory } from './host-memory.js';
import { LastStartRecord, type LastStart } from './last-start.js';
import { hostDataFolder, hostDataRoot } from '../storage/index.js';
import { heartbeatLine, readHeartbeat } from './last-end.js';
import {
  readWindowsVersion,
  windowsServicing,
  windowsVersionText,
  type WindowsVersion,
} from '../health/windows-release.js';
import { vmDumpFolder } from '../sandbox/vm-dumps.js';
import {
  adapterLine,
  dumpLines,
  isVmwpCrash,
  newestVmwpDump,
  readGraphicsAdapters,
  readMiniDump,
} from './crash-evidence.js';
import {
  bugcheckCode,
  explainStop,
  readStopEvents,
  isHyperV,
  namesVm,
  withoutOtherVms,
  type StopCause,
  type StopEvent,
} from './stop-events.js';

const KEEP_REPORTS = 20;
/** Copies kept in <data>\logs\crashes, where the next sandbox and its agents can read why the last one ended. */
const KEEP_DATA_COPIES = 10;
const MEMORY_TAIL_BYTES = 16 * 1024;
const FLIGHT_TAIL_BYTES = 512 * 1024;
/** A minute of a busy build's programs. */
const PROGRAM_TAIL_BYTES = 256 * 1024;
/** A heartbeat older than this at a blue screen says nothing about it; at a hang its age is part of the story. */
const HEARTBEAT_TELLS_MS = 2 * 60 * 1000;

/** A gap longer than this between "last seen running" and the restart means the PC stopped responding first. */
const FREEZE_GAP_MS = 5 * 60 * 1000;

/** A crash dump Windows left (name and time only; never read). */
export interface DumpFile {
  readonly name: string;
  readonly at: string;
}

/** Extra evidence for the report (all optional): this PC's own memory log lines and the dumps found. */
export interface CrashExtra {
  /** The name of the sandbox's data folder: whose report this is. */
  readonly data?: string;
  readonly hostMemoryLog?: string;
  /** The last lines this PC's watcher noted about the sandbox's flight recorder (host-flight log). */
  readonly flightLog?: string;
  /** flightVerdict of that log. */
  readonly flightVerdict?: readonly string[];
  readonly dumps?: readonly DumpFile[];
  readonly hostMemoryNow?: string;
  /** The frozen sandbox's launch had vGPU on (read from its .wsb). */
  readonly vgpu?: boolean;
  /** What the logs show right before the stop (beforeCrashLines). */
  readonly before?: readonly string[];
  /** A blue screen inside the sandbox: its stop code, dump and drivers. */
  readonly guest?: GuestCrashEvidence;
  /** The sandbox's VM, when it is proven which one that is: only its Hyper-V events are shown in full. */
  readonly vmId?: string;
  /** Instead of `guest`: a blue screen of a VM that is not proven to be the sandbox (unprovenStopLines). */
  readonly unproven?: readonly string[];
  /** The sandbox's last heartbeat as a line (see heartbeatLine): what it was doing inside. */
  readonly lastInside?: string;
  /** This PC's Windows (build, edition) as the OS reports it: the release decides whether a VM crash can be fixed. */
  readonly windows?: WindowsVersion;
  /** The graphics adapters and drivers as lines (given when vGPU was on). */
  readonly graphics?: readonly string[];
  /** What the crash dump of vmwp.exe shows (dumpLines), when one was kept. */
  readonly dumpShows?: readonly string[];
  /** What the launch asked for (last-start.json): the "did not start" report names it. */
  readonly start?: Pick<LastStart, 'askedMb' | 'freeMb' | 'version'>;
  /** The sandbox never started: a memory refusal right after its launch (see didNotStart). */
  readonly didNotStart?: boolean;
}

/** Events later than this after the last sighting are not the sandbox's end (a 12-17 report blamed one 14 h later). */
const RELATED_AFTER_MS = 10 * 60 * 1000;

/** The events that can belong to a sandbox last seen at `lastSeen` (pure); an unreadable time is kept. */
export function relatedEvents(events: readonly StopEvent[], lastSeen: string): StopEvent[] {
  const seen = Date.parse(lastSeen);
  return events.filter((e) => {
    const at = Date.parse(e.at);
    return !Number.isFinite(seen) || !Number.isFinite(at) || at <= seen + RELATED_AFTER_MS;
  });
}

/**
 * The "last seen" stamp of this sandbox (pure): a stamp from before its own launch belongs to an earlier sandbox
 * (the one that ended just before a failed start), so the launch time stands in for it.
 */
export function trustedLastSeen(lastSeen: string, launchAtMs: number | null): string {
  const seen = Date.parse(lastSeen);
  if (launchAtMs === null || !Number.isFinite(seen) || seen >= launchAtMs) return lastSeen;
  return new Date(launchAtMs).toISOString();
}

/** A memory refusal counts as "did not start" only this long after the launch it belongs to. */
const START_REFUSAL_MS = 2 * 60 * 1000;

/**
 * Did this sandbox never start? (pure) Only a 3275/3122 within about 2 minutes of its own launch counts, and only when
 * `launch` (last-start.json) is the launch being reported: a sandbox that ran for hours and died near such an event
 * is a crash.
 */
export function didNotStart(
  events: readonly StopEvent[],
  launch: LastStart | null,
  launchId: string | undefined,
): boolean {
  if (!launch || !launchId || launch.launchId !== launchId) return false;
  return isStartMemoryFailure(
    events.filter((e) => {
      const gap = Date.parse(e.at) - launch.at;
      return Number.isFinite(gap) && gap >= -5000 && gap <= START_REFUSAL_MS;
    }),
  );
}

/** The "what happened" sentence of a sandbox that never started because Windows refused its memory (pure). */
export function didNotStartText(start: CrashExtra['start'], at: string): string {
  return (
    'the sandbox did not start: Windows could not give its VM the memory it asked for' +
    (start
      ? ' (' +
        Math.floor(start.askedMb / 1024) +
        ' GB asked, ' +
        Math.floor(start.freeMb / 1024) +
        ' GB free on this PC before the start, version ' +
        safeText(start.version) +
        ')'
      : '') +
    ' at ' +
    at
  );
}

/** The ends that a graphics driver causes: it was reset, or this PC froze. No other end gets advice about vGPU. */
const GRAPHICS_SUSPECT: readonly StopCause['kind'][] = ['gpu', 'crash'];

/** The ends that get a crash report (not updates, restarts and sleep: those are plain). */
const REPORTED: readonly StopCause['kind'][] = ['sandboxCrash', 'crash', 'memory', 'gpu', 'hyperv', 'vanished', 'hung'];

function crashDir(storageRoot: string): string {
  return path.join(storageRoot, 'logs', 'crashes');
}

/** "This PC stopped responding at X and was restarted at Y (n minutes later)", or null when there was no long gap. */
export function freezeLine(cause: StopCause, lastSeen: string): string | null {
  if (cause.kind !== 'crash') return null;
  const gap = Date.parse(cause.at) - Date.parse(lastSeen);
  if (!Number.isFinite(gap) || gap <= FREEZE_GAP_MS) return null;
  return (
    'This PC stopped responding at ' +
    lastSeen +
    ' (the last time anything was seen running) and was restarted at ' +
    cause.at +
    ' (' +
    Math.round(gap / 60000) +
    ' minutes later).'
  );
}

/** What each kind of event usually means, one line per kind that appears (pure). */
export function findingLines(events: readonly StopEvent[]): string[] {
  const lines: string[] = [];
  const has = (pred: (e: StopEvent) => boolean): StopEvent | undefined => events.find(pred);
  const lower = (e: StopEvent): string => e.provider.toLowerCase();
  const resource = has((e) => e.id === 2004 && lower(e).includes('resource-exhaustion'));
  if (resource)
    lines.push(
      'Resource-Exhaustion-Detector 2004: memory ran out (RAM plus paging file). Programs were using too much at once.',
    );
  const bug = has((e) => e.id === 1001 && lower(e).includes('systemerrorreporting'));
  const bugCode = bug ? /bugcheck was:\s*(0x[0-9a-f]{1,8})/i.exec(bug.process)?.[1] : undefined;
  const power = has((e) => e.id === 41 && lower(e).includes('kernel-power'));
  const powerCode = power ? bugcheckCode(power.process) : null;
  if (bug || powerCode)
    lines.push(
      'Blue screen with stop code ' +
        (bugCode ?? powerCode) +
        ': search that code on Microsoft Learn; drivers, memory or hardware are the usual causes.',
    );
  else if (power)
    lines.push(
      'Kernel-Power 41 without a stop code: the PC froze, lost power or was reset by hand, with no blue screen.',
    );
  if (has((e) => lower(e).includes('whea-logger')))
    lines.push(
      'WHEA-Logger: Windows reported a hardware error (CPU, memory, a bus or a disk): heat or failing hardware.',
    );
  const guestStopped = has((e) => e.id === 18590 && lower(e).includes('hyper-v-worker'));
  if (guestStopped)
    lines.push(
      'Hyper-V 18590: Windows inside the virtual machine stopped with a blue screen of its own. This PC did not crash.',
    );
  if (has((e) => lower(e).includes('hyper-v') && e.id !== 18590 && e.id !== 40001))
    lines.push("Hyper-V events: the sandbox's virtual machine (or the service that runs it) reported a problem.");
  if (
    has(
      (e) =>
        lower(e).includes('hyper-v-worker') &&
        ((e.id === 3275 && /direct map allocation/i.test(e.process)) ||
          (e.id === 3122 && /not enough memory in the system/i.test(e.process))),
    )
  )
    lines.push(
      'Windows could not give the sandbox VM the memory it asked for. With vGPU the sandbox is retried with less memory by itself; to stop the retries, lower sandbox.maxMemoryMb or turn vGPU off.',
    );
  const isAppCrash = (e: StopEvent): boolean => /^(application error|windows error reporting)$/i.test(e.provider);
  if (has((e) => isAppCrash(e) && /vmwp\.exe/i.test(e.process)))
    lines.push(
      "vmwp.exe, the Windows program that runs the sandbox's VM, crashed. That is a fault in Windows' Hyper-V code or a driver it uses, not a program inside the sandbox running out of memory.",
    );
  else if (has(isAppCrash))
    lines.push("A crash report names vmwp.exe or vmmem, the programs that hold the sandbox's VM.");
  return lines;
}

/** Crash dumps in these folders newer than `since`: names and times only. */
export function findDumps(dirs: readonly string[], since: Date): DumpFile[] {
  const found: DumpFile[] = [];
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/\.dmp$/i.test(name)) continue;
        const stat = fs.lstatSync(path.join(dir, name));
        if (stat.isFile() && stat.mtime >= since)
          found.push({ name: path.join(dir, name), at: stat.mtime.toISOString() });
      }
    } catch {
      // No such folder, or no access: no dumps to list.
    }
  }
  return found.sort((a, b) => a.at.localeCompare(b.at)).slice(0, 10);
}

/** Whether the newest launch started at or before `lastSeen` had vGPU on (host-only .wsb in <storage>\launches). */
export function launchHadVgpu(storageRoot: string, lastSeen: string): boolean {
  try {
    const root = path.join(storageRoot, 'launches');
    const limit = Date.parse(lastSeen) + 60 * 1000;
    const newest = fs
      .readdirSync(root)
      .map((name) => ({ name, at: fs.lstatSync(path.join(root, name)).mtimeMs }))
      .filter((l) => l.at <= limit)
      .sort((a, b) => b.at - a.at)[0];
    if (!newest) return false;
    const dir = path.join(root, newest.name);
    const wsb = fs.readdirSync(dir).find((f) => f.endsWith('.wsb'));
    return wsb
      ? /<VGpu>\s*Enable\s*<\/VGpu>/i.test(fs.readFileSync(path.join(dir, wsb), 'utf8').slice(0, 65536))
      : false;
  } catch {
    // No launch folder to read: unknown, so nothing is claimed.
    return false;
  }
}

/**
 * "This PC still had ..." from the last line of its memory log up to `at`, when RAM and commit were both 4 GB or more
 * free (pure). Later lines do not count: the sandbox's own memory is free again by then.
 */
export function memoryWasFineLine(hostMemoryLog: string, at: string): string | null {
  const last = linesUntil(hostMemoryLog, at)
    .filter((l) => l.includes('RAM free/total MB'))
    .pop();
  if (!last) return null;
  const ram = /RAM free\/total MB (\d{1,9})\/(\d{1,9})/.exec(last);
  const commit = /commit free\/limit MB (\d{1,9})\/(\d{1,9})/.exec(last);
  if (!ram || !commit) return null;
  const freeRam = Number(ram[1]);
  const freeCommit = Number(commit[1]);
  if (freeRam < 4096 || freeCommit < 4096) return null;
  return (
    'This PC still had ' +
    Math.floor(freeRam / 1024) +
    ' GB of RAM and ' +
    Math.floor(freeCommit / 1024) +
    ' GB of memory (RAM plus paging file) free just before, so it did not run out of memory.'
  );
}

const reportHead = (data?: string): string =>
  'Sandbox crash report' + (data === undefined ? '' : ' (data folder ' + data + ')') + ', written ';

/** Whether a report is about the sandbox of this data folder; one from before reports said so is not known to be. */
export function isReportOf(report: string, data: string): boolean {
  return report.startsWith(reportHead(data));
}

/**
 * The report text (pure): what happened (the sandbox's or this PC's stop code, where the dump is) and the memory log's
 * last lines. `memoryLog` is the sandbox's own file, so it is shown through safeText.
 */
export function crashReportText(
  cause: StopCause,
  events: readonly StopEvent[],
  memoryLog: string,
  lastSeen: string,
  extra: CrashExtra = {},
): string {
  const seen = new Set<string>();
  const unique = events.filter((e) => {
    const key = e.at + '|' + e.id + '|' + e.provider;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const eventLines = unique.length
    ? unique.map((e) => '  ' + e.at + '  ' + e.provider + ' ' + e.id + eventText(e, extra.vmId))
    : ['  (none)'];
  const memoryLines = memoryLog
    ? memoryLog
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-30)
        .map((l) => '  ' + safeText(l))
    : ['  (none found)'];
  const hostLines = (extra.hostMemoryLog ?? '')
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-20)
    .map((l) => '  ' + safeText(l));
  const freeze = freezeLine(cause, lastSeen);
  const meaning = findingLines(unique);
  // A sandbox that never started did not run out of memory while running: no such line then.
  const refused = extra.didNotStart === true;
  const fine = refused ? null : memoryWasFineLine(extra.hostMemoryLog ?? '', cause.at);
  const dumps = extra.dumps ?? [];
  const vgpu = extra.vgpu
    ? [
        'vGPU was on for this sandbox.' +
          (GRAPHICS_SUSPECT.includes(cause.kind) ? ' ' + vgpuWarning('its launch settings') : ''),
        ...(extra.graphics ?? []).map((g) => 'Graphics adapter: ' + g),
        '',
      ]
    : [];
  const guest = extra.guest;
  const guestDrivers = guest ? loadedDriversOf(guest) : [];
  const servicing =
    extra.windows && isVmwpCrash(cause) ? windowsServicing(extra.windows.build, extra.windows.edition) : null;
  return [
    reportHead(extra.data) + new Date().toISOString(),
    refused
      ? 'What happened: ' + didNotStartText(extra.start, cause.at) + '.'
      : 'What happened: ' +
        cause.text +
        ' at ' +
        cause.at +
        ' (the sandbox was last seen running at ' +
        lastSeen +
        ').',
    ...(freeze ? [freeze] : []),
    ...(extra.windows ? ['This PC runs ' + windowsVersionText(extra.windows) + '.'] : []),
    ...(servicing?.line ? [servicing.line] : []),
    '',
    ...(guest ? ['The blue screen inside the sandbox:', ...guestCrashLines(guest).map((l) => '  ' + l), ''] : []),
    ...(extra.unproven?.length ? ['Whose blue screen it was:', ...extra.unproven.map((l) => '  ' + l), ''] : []),
    ...(extra.before?.length ? ['Right before it:', ...extra.before.map((l) => '  ' + l), ''] : []),
    'Windows events around then:',
    ...eventLines,
    '',
    ...vgpu,
    'What that usually means:',
    ...(meaning.length ? meaning.map((l) => '  ' + l) : ['  (no memory, blue screen or hardware event was logged)']),
    ...(fine ? ['  ' + fine] : []),
    '',
    'Crash dumps of this PC and its programs (C:\\Windows\\Minidump, MEMORY.DMP):',
    ...(dumps.length ? dumps.map((d) => '  ' + d.name + '  ' + d.at) : ['  (none from that time)']),
    ...(extra.dumpShows ?? []).map((l) => '  ' + l),
    ...(isVmwpCrash(cause) && !extra.dumpShows?.length
      ? [
          '  No crash dump of vmwp.exe was kept. Turn it on (sandbox vm-dumps on) so the next crash says which part of Windows failed.',
        ]
      : []),
    '',
    "This PC's memory while the sandbox ran (host-memory log):",
    ...(hostLines.length ? hostLines : ['  (none: the background sync was not running)']),
    ...(extra.hostMemoryNow ? ['  when this report was written: ' + extra.hostMemoryNow] : []),
    '',
    ...(extra.flightVerdict?.length
      ? ['Did the sandbox still answer this PC?', ...extra.flightVerdict.map((l) => '  ' + safeText(l)), '']
      : []),
    ...(extra.flightLog
      ? [
          "The sandbox's flight recorder as this PC saw it, last lines (host-flight log):",
          ...extra.flightLog
            .split(/\r?\n/)
            .filter(Boolean)
            .slice(-40)
            .map((l) => '  ' + safeText(l)),
          '',
        ]
      : []),
    ...(extra.lastInside ? [safeText(extra.lastInside), ''] : []),
    "The sandbox's memory log, last lines (C:\\AgentData\\logs\\memory-*.log inside it):",
    ...memoryLines,
    '',
    ...(guestDrivers.length
      ? [
          'Drivers loaded in the sandbox (name, address, size, link time stamp when known, version):',
          ...driverListLines(guestDrivers).map((l) => '  ' + l),
          '',
        ]
      : []),
  ].join('\n');
}

/** What the dump shows, for a report that was written without it. */
function dumpAddition(guest: GuestCrashEvidence): string[] {
  return [
    '',
    "Added later, from the sandbox's dump (this counts, not what is said about the dump above):",
    ...guestCrashLines(guest).map((l) => '  ' + l),
    ...driverListLines(loadedDriversOf(guest)).map((l) => '  ' + l),
    '',
  ];
}

/**
 * Completes a report on this PC: `ours`, as this program wrote it, becomes `complete`. Any other text there is the next
 * launch's report of the same crash, which knows more about the start and memory: it stays, and gets `added`.
 */
export function addToReport(file: string, ours: string, complete: string, added: readonly string[]): void {
  const there = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ours;
  if (there === ours) fs.writeFileSync(file, complete);
  else fs.appendFileSync(file, added.join('\n'));
}

/** What an event says. Hyper-V's about a VM not proven to be the sandbox may be about another: left out. */
function eventText(e: StopEvent, vmId: string | undefined): string {
  if (isHyperV(e) && !(vmId && namesVm(e, vmId))) return ': (not proven to be about the sandbox: text left out)';
  return e.process ? ': ' + e.process.replace(/\s+/g, ' ') : '';
}

/** The newest crash report in <storage>\logs\crashes (at most 64 KB of it), or null. */
export function newestCrashReport(storageRoot: string): { file: string; text: string } | null {
  try {
    const dir = crashDir(storageRoot);
    const newest = fs
      .readdirSync(dir)
      .filter((f) => /^crash-.*\.txt$/.test(f))
      .sort()
      .pop();
    if (!newest) return null;
    const file = path.join(dir, newest);
    return { file, text: safeText(fs.readFileSync(file, 'utf8').slice(0, 64 * 1024)) };
  } catch {
    // No reports folder: none yet.
    return null;
  }
}

/** The newest memory log the sandbox wrote, last 16 KB at most, without following links in the data folder. */
function memoryLogTail(dataPath: string): string {
  try {
    const logs = hostDataFolder(dataPath, 'logs');
    assertNoLinks(hostDataRoot(dataPath), logs);
    const newest = fs
      .readdirSync(logs)
      .filter((f) => /^memory-\d{8}-\d{6}\.log$/.test(f))
      .sort()
      .pop();
    if (!newest) return '';
    const file = path.join(logs, newest);
    if (!fs.lstatSync(file).isFile()) return '';
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    try {
      const length = Math.min(size, MEMORY_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      return buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** A file name for a time ("2026-12-18T03-16-00-000Z"). */
const stampName = (iso: string): string => iso.replace(/[:.]/g, '-');

/**
 * Puts a copy of the report in <data>\logs\crashes\<time>.txt (the newest 10 stay) so the next sandbox
 * sees why the last one ended; the data folder survives the wipe. The text is this PC's own (guest strings already went
 * through safeText); the folder is checked for links first. Returns the copy's path, or null.
 */
export function copyReportToData(dataPath: string, at: string, text: string): string | null {
  try {
    const root = hostDataRoot(dataPath);
    const dir = path.join(hostDataFolder(dataPath, 'logs'), 'crashes');
    assertNoLinks(root, dir);
    fs.mkdirSync(dir, { recursive: true });
    assertNoLinks(root, dir);
    const file = path.join(dir, stampName(at) + '.txt');
    writeFileAtomic(file, text);
    const old = fs
      .readdirSync(dir)
      .filter((f) => /^[\w.-]+\.txt$/.test(f))
      .sort()
      .slice(0, -KEEP_DATA_COPIES);
    for (const name of old) {
      const target = path.join(dir, name);
      if (fs.lstatSync(target).isFile()) fs.rmSync(target, { force: true });
    }
    return file;
  } catch {
    // The data folder is the guest's: a link or a locked file means no copy, never a failed report.
    return null;
  }
}

/** A saved report: its path on this PC, and the VM crash dump it names (when one was kept). */
export interface SavedReport {
  readonly file: string;
  /** Writes it again with what the sandbox's dump says, on this PC or in the data folder. */
  readonly addDump: (dump: GuestDump, where: 'pc' | 'data') => void;
  readonly dump: string | null;
}

/**
 * When the sandbox ended in a crash (its own, this PC's, power, low memory): writes the report and returns its path.
 */
export function saveCrashReport(
  storageRoot: string,
  dataPath: string,
  lastSeen: string,
  known: StopCause | null = null,
  launchId?: string,
  vmId?: string,
): string | null {
  const vm = vmId ? { vmId } : {};
  return saveCrashReportFull(storageRoot, dataPath, lastSeen, known, launchId, vm)?.file ?? null;
}

/**
 * saveCrashReport, also naming the VM dump. `vm`: what the helper saw of the sandbox's VM (GuestDumpWatch).
 * The report is copied to the data folder as well (copyReportToData), unless a newer launch has it (`replaced`).
 */
export function saveCrashReportFull(
  storageRoot: string,
  dataPath: string,
  lastSeenStamp: string,
  known: StopCause | null = null,
  launchId?: string,
  vm: SeenVm = {},
  replaced = false,
): SavedReport | null {
  const launch = replaced ? null : new LastStartRecord(storageRoot).read();
  const lastSeen = trustedLastSeen(lastSeenStamp, launch?.at ?? null);
  const logged = readStopEvents(new Date(Date.parse(lastSeen) - 2 * 60 * 1000), storageRoot);
  const events = withoutOtherVms(relatedEvents(logged, lastSeen), vm.vmId);
  const cause = explainStop(events, vm.vmId) ?? known;
  if (!cause || !REPORTED.includes(cause.kind)) return null;
  const dir = crashDir(storageRoot);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'crash-' + stampName(cause.at) + '.txt');
  const since = new Date(Date.parse(lastSeen) - 10 * 60 * 1000);
  const windir = process.env.SystemRoot ?? 'C:\\Windows';
  const memoryNow = readHostMemory(storageRoot);
  const heartbeat = readHeartbeat(dataPath);
  const heartbeatTells =
    heartbeat &&
    (cause.kind !== 'sandboxCrash' || Math.abs(Date.parse(cause.at) - Date.parse(heartbeat.at)) <= HEARTBEAT_TELLS_MS);
  const stop = vm.vmId ? guestStop(events, vm.vmId) : null;
  const unproven = vm.vmId ? [] : unprovenStopLines(events, vm.why);
  const flightLog = logTail(flightLogFile(storageRoot, dataPath), FLIGHT_TAIL_BYTES);
  const vgpu = launchHadVgpu(storageRoot, lastSeen);
  const dumps = findDumps([path.join(windir, 'Minidump'), windir, vmDumpFolder()], since);
  const windows = readWindowsVersion();
  const graphics = vgpu ? readGraphicsAdapters().map(adapterLine) : [];
  const vmwpDump = isVmwpCrash(cause) ? newestVmwpDump(dumps) : null;
  const info = vmwpDump ? readMiniDump(storageRoot, vmwpDump) : null;
  const dumpShows = info ? dumpLines(info) : [];
  const memoryLog = replaced ? '' : memoryLogTail(dataPath);
  const extra: CrashExtra = {
    ...(vm.vmId ? { vmId: vm.vmId } : {}),
    data: path.basename(dataPath),
    hostMemoryLog: logTail(
      path.join(storageRoot, 'logs', 'host-memory-' + path.basename(dataPath) + '.log'),
      MEMORY_TAIL_BYTES,
    ),
    flightLog: logTail(flightLogFile(storageRoot, dataPath), MEMORY_TAIL_BYTES),
    // A snapshot can follow the verdict by hundreds of lines.
    flightVerdict: flightVerdict(flightLog),
    before: beforeCrashLines(flightLog, logTail(programLogFile(storageRoot, dataPath), PROGRAM_TAIL_BYTES), cause.at),
    ...(stop
      ? {
          guest: {
            stop,
            ...(vm.dump ? { dump: vm.dump } : {}),
            ...(vm.writing ? { writing: true } : {}),
            drivers: readGuestDrivers(storageRoot, dataPath, launchId),
          },
        }
      : {}),
    ...(unproven.length ? { unproven } : {}),
    vgpu,
    ...(heartbeatTells ? { lastInside: heartbeatLine(heartbeat) } : {}),
    dumps,
    ...(windows ? { windows } : {}),
    ...(graphics.length ? { graphics } : {}),
    ...(dumpShows.length ? { dumpShows } : {}),
    ...(memoryNow ? { hostMemoryNow: hostMemoryLine(memoryNow) } : {}),
    ...(didNotStart(events, launch, launchId) ? { didNotStart: true } : {}),
    ...(launch ? { start: { askedMb: launch.askedMb, freeMb: launch.freeMb, version: launch.version } } : {}),
  };
  const textWith = (dump?: GuestDump): string => {
    const guest = extra.guest && dump ? { stop: extra.guest.stop, drivers: extra.guest.drivers, dump } : extra.guest;
    return crashReportText(cause, events, memoryLog, lastSeen, { ...extra, ...(guest ? { guest } : {}) });
  };
  const text = textWith();
  const later = (dump: GuestDump): string[] =>
    extra.guest ? dumpAddition({ stop: extra.guest.stop, drivers: extra.guest.drivers, dump }) : [];
  if (!replaced) {
    fs.writeFileSync(file, text);
    copyReportToData(dataPath, cause.at, text);
  } else if (!fs.existsSync(file)) {
    fs.writeFileSync(file, text);
  } else if (vm.dump) {
    addToReport(file, text, text, later(vm.dump));
  }
  for (const old of fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('crash-'))
    .sort()
    .slice(0, -KEEP_REPORTS))
    fs.rmSync(path.join(dir, old), { force: true });
  return {
    file,
    dump: vmwpDump,
    addDump: (dump, where) => {
      if (where === 'pc') addToReport(file, text, textWith(dump), later(dump));
      else copyReportToData(dataPath, cause.at, textWith(dump));
    },
  };
}
