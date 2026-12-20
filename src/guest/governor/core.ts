// The governor's logic over a port (pure of the guest runtime: no session.json, no log folder, so tests can load it):
// feed it memory samples, it decides the edge level (decide.ts), applies the actions through the port and grows the
// paging file when free commit runs low. governor.ts wires it to memgov.exe and the sandbox's files.
import type { PressureStatus } from '../../shared/channel/schema.js';
import { now } from '../../shared/channel/run-dir.js';
import { z } from 'zod';
import { pageFileGrowth, EDGE } from '../../shared/memory/index.js';
import { errMsg } from '../../core/util/errors.js';
import {
  decide,
  GATE_NAMES,
  HOLD_MS,
  INITIAL_STATE,
  type Action,
  type GovernorState,
  type MemSample,
} from './decide.js';

/** memgov.exe's arguments: samples every 2 s; the edge rule's program names unless it only observes. */
export function memgovArgs(observe: boolean): string[] {
  return ['serve', '--interval', '2', ...(observe ? ['--observe'] : ['--gate-names', GATE_NAMES.join(',')])];
}

const GateBase = { event: z.literal('gate'), at: z.number() } as const;
const GateName = z.string().max(128);
const GateCount = z.number().int().min(0);

/** What the edge rule in memgov reports on its stdout (one JSON line each). */
export const GateEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...GateBase, kind: z.literal('ready'), mode: z.literal('edge') }),
  z.strictObject({ ...GateBase, kind: z.literal('off'), reason: z.string().max(200) }),
  z.strictObject({
    ...GateBase,
    kind: z.literal('level'),
    level: z.enum(['ok', 'hold']),
    freePercent: z.number().min(0).max(100),
    jobMb: GateCount,
    held: GateName.optional(),
  }),
  z.strictObject({ ...GateBase, kind: z.literal('limit'), limitMb: GateCount, jobMb: GateCount }),
  z.strictObject({
    ...GateBase,
    kind: z.literal('release'),
    pid: z.number().int(),
    name: GateName,
    heldMs: GateCount,
  }),
]);
export type GateEvent = z.output<typeof GateEventSchema>;

/** The one line shown in the agents' terminals for a level change, or null when nothing needs saying. */
export function levelNotice(e: GateEvent): string | null {
  if (e.kind !== 'level') return null;
  if (e.level === 'ok') return 'Memory has recovered: waiting builds go on one at a time.';
  return e.held
    ? 'Memory is almost out (' + e.freePercent + '% free): ' + e.held.slice(0, 64) + ' waits until it recovers.'
    : null;
}

/** One memory-log line for an edge event (names cut to 64 characters). */
export function gateLine(e: GateEvent): string {
  const cut = (s: string): string => s.slice(0, 64);
  switch (e.kind) {
    case 'ready':
      return 'edge: on: builds run at full speed; at the very edge of memory the biggest growing build waits';
    case 'off':
      return 'edge: off (' + e.reason + ')';
    case 'level':
      return (
        'edge: free commit ' +
        e.freePercent +
        '% (' +
        e.level +
        ')' +
        (e.held ? '; holding ' + cut(e.held) + ' until memory recovers' : '')
      );
    case 'limit':
      return "edge: the agents' memory limit is now " + e.limitMb + ' MB (they use ' + e.jobMb + ' MB)';
    case 'release':
      return 'edge: ' + cut(e.name) + ' (' + e.pid + ') goes on after ' + (e.heldMs / 1000).toFixed(1) + ' s';
  }
}

/** The newest numbers the governor saw (for the heartbeat file). */
export interface GovernorSnapshot {
  readonly ramFreePercent: number;
  readonly commitPercent: number;
  /** 0 ok, 1 hint, 3 hold (the heartbeat's old dial scale). */
  readonly step: number;
  readonly hostStep: number;
  /** Build programs held now. */
  readonly held: number;
  readonly diskQueue: number | null;
  readonly top: readonly { readonly name: string; readonly mb: number }[];
  /** When the sample was taken (ms since 1970). */
  readonly at: number;
}

/** What the governor needs from Windows (injectable: the tests use a fake). */
export interface GovernorPort {
  setPriority(pid: number, to: 'idle' | 'below' | 'normal'): void;
  setMemoryPriority(pid: number, low: boolean): void;
  /** The disk queue priority (very low, low, normal). */
  setIoPriority(pid: number, to: 'verylow' | 'low' | 'normal'): void;
}

/** Everything a step changes outside the decision, behind injectable functions. */
export interface GovernorDeps {
  readonly port: GovernorPort;
  /** Only measure and report: no priorities, no holds, no paging-file growth (sandbox.pressureResponse is off). */
  readonly observe?: boolean;
  readonly now: () => number;
  /** A line in the memory log. */
  readonly logLine: (line: string) => void;
  /** run\pressure.json. */
  readonly saveStatus: (status: PressureStatus) => void;
  /** A problem worth the guest log (an action Windows refused). */
  readonly warn: (text: string) => void;
  /** One line for the agents' terminals (low memory: what is held and why). */
  readonly notify?: (text: string) => void;
  /** Free MB on C: (null when unknown). Set only when the paging file may grow (sandbox.pageFileMb auto). */
  readonly diskFreeMb?: () => Promise<number | null>;
  /** Grows the paging file to this size in MB (SandboxTools page-file-grow); resolves with the new size or null. */
  readonly growPageFile?: (mb: number) => Promise<number | null>;
}

const LEVEL_TEXT = {
  ok: 'builds back to normal',
  hint: 'build programs at lower priority',
  hold: 'the biggest growing build waits',
} as const;

/** pressure.json's old dial scale. */
const STEP = { ok: 0, hint: 1, hold: 3 } as const;
const STATUS_LEVEL = { ok: 'ok', hint: 'throttled', hold: 'suspending' } as const;

/** The governor's logic over a port: feed it samples; the host's requests go to hostPressure. */
export class GovernorCore {
  private state: GovernorState = INITIAL_STATE;
  private lastAction = '';
  private latest: GovernorSnapshot | null = null;
  private diskQueue: number | null = null;
  private lastGrowAt = 0;
  private growing = false;

  constructor(private readonly deps: GovernorDeps) {}

  /** The PC asks for relief: 'slow' (disks or memory busy) = the hint, 'severe' (nearly out of memory) = the hold. */
  hostPressure(seconds: number, reason: string, level: 'slow' | 'severe' = 'slow', diskQueue?: number): void {
    if (diskQueue !== undefined) this.diskQueue = diskQueue;
    if (this.deps.observe) return;
    const nowMs = this.deps.now();
    const until = nowMs + seconds * 1000;
    const active = this.state.hostUntil > nowMs;
    const asked = level === 'severe' ? 'hold' : 'hint';
    const hostLevel = active && this.state.hostLevel === 'hold' ? 'hold' : asked;
    if (!active || hostLevel !== this.state.hostLevel)
      this.deps.logLine(
        'governor: this PC is ' +
          (level === 'severe' ? 'nearly out of memory' : 'busy') +
          ' (' +
          reason +
          '): ' +
          LEVEL_TEXT[hostLevel],
      );
    this.state = { ...this.state, hostUntil: Math.max(until, this.state.hostUntil), hostLevel };
  }

  /** The newest numbers, null before the first sample. */
  get snapshot(): GovernorSnapshot | null {
    return this.latest ? { ...this.latest, diskQueue: this.diskQueue } : null;
  }

  get current(): GovernorState {
    return this.state;
  }

  onSample(sample: MemSample): void {
    const nowMs = this.deps.now();
    const before = this.state.level;
    const d = decide(this.state, sample, nowMs);
    const observe = this.deps.observe === true;
    this.state = observe ? { ...d.state, lowered: {}, memLow: [], ioLowered: {}, holdPid: 0 } : d.state;
    const level = observe ? 'ok' : d.level;
    const pcAsked = !observe && nowMs < this.state.hostUntil;
    this.latest = {
      ramFreePercent: d.ramFreePercent,
      commitPercent: d.commitPercent,
      step: STEP[d.state.level],
      hostStep: pcAsked ? STEP[this.state.hostLevel] : 0,
      held: sample.gateHeld ?? 0,
      diskQueue: null,
      top: [...sample.procs]
        .sort((a, b) => b.mb - a.mb)
        .slice(0, 5)
        .map((p) => ({ name: p.name.slice(0, 64), mb: Math.round(p.mb) })),
      at: nowMs,
    };
    const waiting = new Map<number, string>();
    if (!observe)
      for (const action of d.actions) {
        if (action.kind === 'hold') waiting.set(action.pid, action.name);
        this.apply(action);
      }
    if (!observe && this.state.holdPid > 0 && !waiting.has(this.state.holdPid)) {
      const held = sample.procs.find((p) => p.pid === this.state.holdPid);
      if (held) waiting.set(held.pid, held.name);
    }
    if (d.state.level !== before)
      this.deps.logLine(
        'governor: ' +
          d.state.level +
          ' (free commit ' +
          Math.round(d.freeCommitPercent) +
          '%, ' +
          d.ramFreePercent +
          '% RAM free): ' +
          LEVEL_TEXT[d.state.level],
      );
    void this.maybeGrow(d.freeCommitPercent, sample);
    const status: PressureStatus = {
      level: STATUS_LEVEL[level],
      step: STEP[level],
      profile: 'normal',
      ramFreePercent: Math.max(0, Math.min(100, d.ramFreePercent)),
      commitPercent: Math.max(0, Math.min(100, d.commitPercent)),
      lowered: Object.keys(this.state.lowered).length,
      paused: [...waiting]
        .slice(0, 8)
        .map(([pid, name]) => ({ name: name.slice(0, 64), pid, seconds: HOLD_MS / 1000 })),
      held: sample.gateHeld ?? 0,
      pcLow: pcAsked,
      lastAction: this.lastAction.slice(0, 300),
      updatedAt: now(),
    };
    this.deps.saveStatus(status);
  }

  /** An event from the edge rule in memgov: goes to the memory log. */
  onGate(event: GateEvent): void {
    this.note(gateLine(event));
    const notice = levelNotice(event);
    if (notice) this.deps.notify?.(notice);
  }

  /** Grows the paging file one step when free commit is low (one growth at a time, never while only observing). */
  private async maybeGrow(freeCommitPercent: number, sample: MemSample): Promise<void> {
    const { diskFreeMb, growPageFile } = this.deps;
    if (this.deps.observe || this.growing || !diskFreeMb || !growPageFile) return;
    if (freeCommitPercent >= EDGE.growBelow || this.deps.now() - this.lastGrowAt < EDGE.growEveryMs) return;
    // The paging file is what the commit limit has above the RAM (close enough: Windows keeps a small part back).
    const pageFileMb = Math.max(0, sample.commitLimitMb - sample.ramTotalMb);
    this.growing = true;
    try {
      const free = await diskFreeMb();
      if (free === null) return;
      const size = pageFileGrowth({
        freeCommitPercent,
        pageFileMb,
        ramMb: sample.ramTotalMb,
        diskFreeMb: free,
        lastGrowAt: this.lastGrowAt,
        now: this.deps.now(),
      });
      if (size === null) return;
      this.lastGrowAt = this.deps.now();
      const grown = await growPageFile(size);
      if (grown !== null)
        this.note('memory: paging file grown to ' + grown + ' MB (free commit ' + Math.round(freeCommitPercent) + '%)');
    } catch (e) {
      this.deps.warn('governor: paging file growth failed: ' + errMsg(e));
    } finally {
      this.growing = false;
    }
  }

  private apply(action: Action): void {
    const port = this.deps.port;
    try {
      switch (action.kind) {
        case 'hold':
          // memgov holds it (the same numbers, see policy.ts EDGE); here it only shows in the status.
          this.note(action.name + ' (' + action.pid + ') waits: memory is almost out');
          return;
        case 'priority':
          port.setPriority(action.pid, action.to);
          this.note(action.name + ' (' + action.pid + ') priority ' + action.to);
          return;
        case 'io':
          port.setIoPriority(action.pid, action.to);
          return;
        case 'memory':
          port.setMemoryPriority(action.pid, action.low);
          return;
      }
    } catch (e) {
      this.deps.warn('governor: ' + errMsg(e));
    }
  }

  private note(text: string): void {
    this.lastAction = text;
    this.deps.logLine('governor: ' + text);
  }
}
