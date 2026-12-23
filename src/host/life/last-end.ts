// What the sandbox did in its last seconds and how it ended, for the status page and the crash report. The sandbox's
// daemon writes run\heartbeat.json every 10 seconds; when the sandbox vanishes, the last one is the best evidence.
// The guest wrote it, so it is read through the schema, never through a link, and printed through safeText.
import fs from 'node:fs';
import os from 'node:os';
import { assertNoLinks, safeText } from '../../core/util/index.js';
import { RunDir, type Heartbeat, HeartbeatSchema } from '../../shared/channel/index.js';
import { readValid } from '../../shared/io/index.js';
import { hostDataRoot } from '../storage/index.js';
import type { Life } from './life-record.js';
import { UNPROVEN_STOP, type StopCause } from './stop-events.js';

/** How the last sandbox ended, when nobody closed it. */
export interface LastEnd {
  /** "ended unexpectedly 21:31: this PC's disks were overloaded (queue 40)". */
  readonly text: string;
  readonly at: string;
  /** False for a window closed on this PC, a restart or sleep: nothing went wrong. */
  readonly crashed: boolean;
}

/** The sandbox's last heartbeat, or null (none written, damaged, or reached through a link). */
export function readHeartbeat(dataPath: string): Heartbeat | null {
  try {
    const root = hostDataRoot(dataPath);
    const file = new RunDir(root).heartbeatFile;
    assertNoLinks(root, file);
    return readValid(HeartbeatSchema, file);
  } catch {
    // A link or an unreadable folder: no evidence, never an error.
    return null;
  }
}

/** The daemon beats every 10 seconds: after three missed beats it no longer counts as answering. */
export const BEAT_STALE_MS = 30000;

/**
 * How long ago (ms) the daemon of the sandbox that started at `startedAt` (ms, null: unknown) last beat, from the time
 * of its heartbeat file; null when that sandbox has not beaten yet. The file is not opened, so a look never gets in the
 * way of the sandbox replacing it.
 */
export function lastBeatAge(dataPath: string, startedAt: number | null, nowMs = Date.now()): number | null {
  try {
    const root = hostDataRoot(dataPath);
    const file = new RunDir(root).heartbeatFile;
    assertNoLinks(root, file);
    const stat = fs.lstatSync(file);
    const at = stat.mtimeMs;
    // From an earlier sandbox, or a time that cannot be (the sandbox can set it): no beat.
    if (!stat.isFile() || at < (startedAt ?? 0) || at > nowMs + BEAT_STALE_MS) return null;
    return Math.max(0, nowMs - at);
  } catch {
    // No heartbeat yet, or a link in its place.
    return null;
  }
}

const clock = (iso: string): string => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? iso
    : at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
};

/** One line of what the sandbox was doing at its last heartbeat (pure; guest text goes through safeText). */
export function heartbeatLine(hb: Heartbeat): string {
  const top = hb.topProcesses.map((p) => safeText(p.name) + ' ' + p.privateMb + ' MB').join(', ');
  return (
    'last seen inside at ' +
    clock(hb.at) +
    ': up ' +
    Math.round(hb.uptimeS / 60) +
    ' min, ' +
    hb.ramFreePct +
    '% RAM free, ' +
    hb.commitPct +
    '% commit used, builds at step ' +
    hb.step +
    (hb.hostStep > 0 ? ' (this PC asked for step ' + hb.hostStep + ')' : '') +
    (hb.diskQueueReported !== undefined ? ', this PC disk queue ' + hb.diskQueueReported : '') +
    (hb.held ? ', ' + hb.held + ' builds held by the memory gate' : '') +
    (top ? '; biggest: ' + top : '')
  );
}

/** The likeliest reason, from the last heartbeat (pure). */
export function guessReason(hb: Heartbeat | null): string {
  if (hb && hb.diskQueueReported !== undefined && hb.hostStep > 0)
    return "this PC's disks were overloaded (queue " + hb.diskQueueReported + ')';
  if (hb && (hb.ramFreePct < 8 || hb.commitPct > 92)) return 'the sandbox was running out of memory';
  return 'Windows stopped it (no reason was logged)';
}

/** A heartbeat older than this before the end is not "it was working when it went". */
const FRESH_MS = 2 * 60 * 1000;

/**
 * The sandbox went and nothing was logged (pure): its last heartbeat is fresh, from this run, says it was working
 * (a session running, or builds slowed down) and does not say it was shutting down in order, and nobody stopped it on
 * purpose (`sandbox stop`, a restart). The guest cannot tell a closed window from a crash, so the wording says both.
 */
export function vanishedCause(
  hb: Heartbeat | null,
  startedIso: string,
  closedOnPurpose: boolean,
  endedAtMs: number,
): StopCause | null {
  if (!hb || closedOnPurpose || hb.phase === 'ending') return null;
  const seen = Date.parse(hb.at);
  if (!Number.isFinite(seen) || seen < Date.parse(startedIso) - 60000 || endedAtMs - seen > FRESH_MS) return null;
  if (hb.phase !== 'working' && hb.step === 0 && hb.hostStep === 0) return null;
  return {
    kind: 'vanished',
    at: new Date(endedAtMs).toISOString(),
    text: 'the sandbox ended suddenly while it was working (its window was closed, or it crashed: Windows logged nothing)',
  };
}

/** Ends that are this PC's doing or the owner's, not a crash. */
const NOT_A_CRASH: readonly StopCause['kind'][] = ['closed', 'restart', 'updates', 'sleep'];
/** Ends that are a crash for sure (the others, "vanished" and "hung", are unexplained). */
const CRASHES: readonly StopCause['kind'][] = ['crash', 'memory', 'sandboxCrash', 'gpu', 'hyperv'];

const two = (n: number): string => String(n).padStart(2, '0');

/** "12-18 03:16" in this PC's time zone; the raw text when it is not a date. */
function stamp(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? iso
    : two(at.getMonth() + 1) + '-' + two(at.getDate()) + ' ' + two(at.getHours()) + ':' + two(at.getMinutes());
}

/** "50 h" or "12 min", or '' when either time is not a date (pure). */
export function lasted(startIso: string, endIso: string): string {
  const ms = Date.parse(endIso) - Date.parse(startIso);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const min = Math.round(ms / 60000);
  return min < 60 ? min + ' min' : Math.round(min / 60) + ' h';
}

/**
 * How the last sandbox ended (pure): null when it is still running or never ran. Every ending gets a reason, e.g.
 * "ended 12-18 03:16 after 50 h, closed on this PC (not a crash)". `heartbeat` only counts when it was written during
 * that run; `pcBootAt` is when this PC booted (a record with no end, from before it, means this PC restarted).
 */
export function lastEndOf(
  life: Life | null,
  heartbeat: Heartbeat | null,
  running: boolean,
  pcBootAt: string | null = null,
): LastEnd | null {
  if (!life || running) return null;
  const hb = heartbeat && Date.parse(heartbeat.at) >= Date.parse(life.started) - 60000 ? heartbeat : null;
  const at = life.ended?.at ?? life.lastSeen;
  const head = 'ended ' + stamp(at) + (lasted(life.started, at) ? ' after ' + lasted(life.started, at) : '') + ', ';
  const ended = life.ended;
  if (ended && !ended.cause)
    return { at, crashed: false, text: head + safeText(ended.closed ?? 'closed on this PC (not a crash)') };
  if (ended?.cause) {
    const kind = ended.cause.kind;
    const text = safeText(ended.cause.text);
    const where = ended.dump
      ? ' (dump kept: ' + safeText(ended.dump) + ')'
      : ended.report
        ? ' (report: ' + safeText(ended.report) + ')'
        : '';
    if (NOT_A_CRASH.includes(kind)) return { at, crashed: false, text: head + text + ' (not a crash)' };
    return {
      at,
      crashed: true,
      text: head + (CRASHES.includes(kind) && ended.cause.text !== UNPROVEN_STOP ? 'crashed: ' : '') + text + where,
    };
  }
  const boot = pcBootAt ? Date.parse(pcBootAt) : NaN;
  if (Number.isFinite(boot) && boot > Date.parse(life.lastSeen))
    return { at, crashed: false, text: head + 'this PC restarted while the sandbox ran (not a crash by the sandbox)' };
  return { at, crashed: true, text: head + guessReason(hb) };
}

/** The status page's "Last sandbox" fact for this data folder. */
export function readLastEnd(lifeRead: () => Life | null, dataPath: string, running: boolean): LastEnd | null {
  const life = lifeRead();
  const bootAt = new Date(Date.now() - os.uptime() * 1000).toISOString();
  return lastEndOf(life, life && !running ? readHeartbeat(dataPath) : null, running, bootAt);
}
