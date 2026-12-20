// The memory governor's decisions (pure): given a memory sample and what it did before, what to do about the build
// programs in the agents' job. Builds run at full speed; only at the very edge of memory (EDGE in policy.ts) do they
// get a lower priority (the hint) and, last of all, the biggest growing one waits (the hold; memgov.exe carries the
// hold out with the same numbers). Agents, shells and Windows are never touched. Nothing here touches Windows;
// governor.ts carries the actions out through a port.
import { edgeLevel, EDGE, pickGrowing, type EdgeLevel } from '../../shared/memory/index.js';

export type Priority = 'idle' | 'below' | 'normal';
/** I/O priority of a process (NtSetInformationProcess ProcessIoPriority): its disk requests queue behind the rest. */
export type IoPriority = 'verylow' | 'low' | 'normal';

export interface ProcSample {
  readonly pid: number;
  readonly name: string;
  /** Private memory in MB. */
  readonly mb: number;
  readonly prio: Priority;
}

export interface MemSample {
  readonly ramTotalMb: number;
  readonly ramAvailMb: number;
  readonly commitLimitMb: number;
  readonly commitAvailMb: number;
  /** Only the processes in the agents' job. */
  readonly procs: readonly ProcSample[];
  /** Build programs the memory gate holds now (memgov). */
  readonly gateHeld?: number;
}

/** Programs that compile or link: they may be lowered in priority and, at the very edge, held. */
const COMPILERS = new Set([
  'rustc',
  'clippy-driver',
  'rustdoc',
  'cc1',
  'cc1plus',
  'cc1obj',
  'collect2',
  'gcc',
  'g++',
  'c++',
  'cc',
  'clang',
  'clang++',
  'clang-cl',
  'cl',
  'link',
  'lld',
  'lld-link',
  'ld',
  'ld.lld',
  'as',
  'tsc',
  'javac',
]);
/** Build tools and workers: lowered at the edge but never held (a node process may be a dev server or an agent). */
// Not node: agents such as Codex and Gemini run as node.exe, and the agents are never slowed down.
const BUILD_TOOLS = new Set([
  'dotnet',
  'msbuild',
  'vbcscompiler',
  'ninja',
  'make',
  'mingw32-make',
  'cmake',
  'cargo',
  'go',
  'java',
  'gradle',
  'python',
]);
/** Never touched: the agents themselves, shells, terminals, this tool's own programs, Windows. */
const NEVER = new Set([
  'claude',
  'codex',
  'gemini',
  'opencode',
  'aider',
  'cursor-agent',
  'cmd',
  'powershell',
  'pwsh',
  'bash',
  'sh',
  'zsh',
  'git',
  'conhost',
  'openconsole',
  'windowsterminal',
  'wt',
  'ptyhost',
  'memgov',
  'sandboxtools',
  'sbx-db',
  'explorer',
  'csrss',
  'wininit',
  'winlogon',
  'services',
  'svchost',
  'lsass',
  'system',
  'smss',
  'dwm',
]);

const key = (name: string): string => name.toLowerCase().replace(/\.exe$/, '');

export const isNeverTouched = (name: string): boolean => NEVER.has(key(name));
export const canLower = (name: string): boolean =>
  !isNeverTouched(name) && (COMPILERS.has(key(name)) || BUILD_TOOLS.has(key(name)));
/** The heavy ones the concurrency cap counts (drivers like gcc and collect2 only wait for these). */
const HEAVY = new Set([
  'rustc',
  'clippy-driver',
  'rustdoc',
  'cc1',
  'cc1plus',
  'clang',
  'clang++',
  'clang-cl',
  'cl',
  'link',
  'lld',
  'lld-link',
  'ld',
  'ld.lld',
]);
/** Linkers: the biggest memory and disk users of a build (the link gate in the guest counts them). */
const LINKERS = new Set(['link', 'lld', 'lld-link', 'ld', 'ld.lld']);
export const isLinker = (name: string): boolean => !isNeverTouched(name) && LINKERS.has(key(name));
/** Links that may run at once ("auto"): one per 6 GB of RAM, 1 to 4 (never more than the processors). */
export function linkerSlots(totalMb: number, cpus: number): number {
  return Math.max(1, Math.min(4, Math.max(1, Math.floor(cpus)), Math.floor(totalMb / 6144)));
}
export const isHeavyCompiler = (name: string): boolean => !isNeverTouched(name) && HEAVY.has(key(name));
export const canPause = (name: string): boolean => !isNeverTouched(name) && COMPILERS.has(key(name));
/** What memgov may hold at the edge (compilers, linkers, Unreal's shader workers); passed as --gate-names. */
export const GATE_NAMES: readonly string[] = [...COMPILERS, 'shadercompileworker'].filter((n) => !NEVER.has(n)).sort();

export type Level = EdgeLevel;

export interface GovernorState {
  /** The edge level now. */
  readonly level: EdgeLevel;
  /** Samples in a row under EDGE.hintBelow percent free commit. */
  readonly lowSamples: number;
  /** What was lowered and to what, by pid. */
  readonly lowered: Readonly<Record<number, Priority>>;
  /** Pids whose memory priority is low. */
  readonly memLow: readonly number[];
  /** Pids whose I/O priority was lowered, and to what. */
  readonly ioLowered: Readonly<Record<number, IoPriority>>;
  /** Private memory (MB) of each build program at the last sample: how much each one grew. */
  readonly lastMb: Readonly<Record<number, number>>;
  /** The program held now (0 = none). */
  readonly holdPid: number;
  /** The PC asked for a level until this time (ms). */
  readonly hostUntil: number;
  /** What the PC asked for: 'hint' (its disks are busy) or 'hold' (it is nearly out of memory). */
  readonly hostLevel: EdgeLevel;
}

export const INITIAL_STATE: GovernorState = {
  level: 'ok',
  lowSamples: 0,
  lowered: {},
  memLow: [],
  ioLowered: {},
  lastMb: {},
  holdPid: 0,
  hostUntil: 0,
  hostLevel: 'ok',
};

export type Action =
  | { readonly kind: 'priority'; readonly pid: number; readonly name: string; readonly to: Priority }
  /** Disk requests of a compiler or linker queue behind everything else (the PC's disks are the scarce thing). */
  | { readonly kind: 'io'; readonly pid: number; readonly name: string; readonly to: IoPriority }
  | { readonly kind: 'memory'; readonly pid: number; readonly name: string; readonly low: boolean }
  /** The one program that waits at the edge (memgov holds it; it goes on when memory is back). */
  | { readonly kind: 'hold'; readonly pid: number; readonly name: string };

/** How long a held program is shown as waiting (status only; memgov lets it go when memory allows). */
export const HOLD_MS = 3000;

export interface Decision {
  readonly state: GovernorState;
  readonly actions: readonly Action[];
  readonly level: EdgeLevel;
  readonly ramFreePercent: number;
  readonly commitPercent: number;
  /** Free commit in percent of the limit. */
  readonly freeCommitPercent: number;
}

const RANK: Readonly<Record<EdgeLevel, number>> = { ok: 0, hint: 1, hold: 2 };

/** One step of the governor. Never slower than Windows at ordinary load: only the edge level changes anything. */
export function decide(prev: GovernorState, sample: MemSample, nowMs: number): Decision {
  const ramFree = (sample.ramAvailMb / Math.max(1, sample.ramTotalMb)) * 100;
  const free = (sample.commitAvailMb / Math.max(1, sample.commitLimitMb)) * 100;
  const lowSamples = free < EDGE.hintBelow ? prev.lowSamples + 1 : 0;
  const own = edgeLevel(free, prev.level, lowSamples);
  const pcAsked = nowMs < prev.hostUntil ? prev.hostLevel : 'ok';
  const level: EdgeLevel = RANK[pcAsked] > RANK[own] ? pcAsked : own;

  const actions: Action[] = [];
  const present = new Set(sample.procs.map((p) => p.pid));
  const lowered: Record<number, Priority> = {};
  for (const [pid, to] of Object.entries(prev.lowered)) if (present.has(Number(pid))) lowered[Number(pid)] = to;
  const memLow = new Set(prev.memLow.filter((pid) => present.has(pid)));
  const ioLowered: Record<number, IoPriority> = {};
  for (const [pid, to] of Object.entries(prev.ioLowered)) if (present.has(Number(pid))) ioLowered[Number(pid)] = to;

  const lowering = level !== 'ok';
  for (const p of sample.procs) {
    if (!canLower(p.name)) continue;
    // CPU priority: below normal at the edge, normal otherwise. Only changes are sent.
    const target: Priority = lowering ? 'below' : 'normal';
    const was = lowered[p.pid];
    if ((was !== undefined || target !== 'normal') && was !== target && p.prio !== target)
      actions.push({ kind: 'priority', pid: p.pid, name: p.name, to: target });
    if (target === 'normal') delete lowered[p.pid];
    else lowered[p.pid] = target;
    // Memory priority: low at the edge, so Windows trims the builds' pages before the agents'.
    if (lowering !== memLow.has(p.pid)) {
      actions.push({ kind: 'memory', pid: p.pid, name: p.name, low: lowering });
      if (lowering) memLow.add(p.pid);
      else memLow.delete(p.pid);
    }
    // Disk queue priority of compilers and linkers: low at the edge.
    if (canPause(p.name)) {
      const io: IoPriority = lowering ? 'low' : 'normal';
      if ((ioLowered[p.pid] ?? 'normal') !== io) actions.push({ kind: 'io', pid: p.pid, name: p.name, to: io });
      if (io === 'normal') delete ioLowered[p.pid];
      else ioLowered[p.pid] = io;
    }
  }

  // The hold: one program at a time, the biggest of those still growing; kept while it runs and the level stays.
  const lastMb: Record<number, number> = {};
  const candidates = [];
  for (const p of sample.procs) {
    if (!canPause(p.name)) continue;
    lastMb[p.pid] = p.mb;
    const before = prev.lastMb[p.pid];
    candidates.push({ pid: p.pid, privateMb: p.mb, grewMb: before === undefined ? 0 : p.mb - before });
  }
  let holdPid = level === 'hold' && present.has(prev.holdPid) ? prev.holdPid : 0;
  if (level === 'hold' && holdPid === 0) {
    const pick = pickGrowing(candidates);
    if (pick !== null) {
      holdPid = pick;
      const proc = sample.procs.find((p) => p.pid === pick);
      if (proc) actions.push({ kind: 'hold', pid: pick, name: proc.name });
    }
  }

  return {
    state: {
      // Only commit's own level is kept: the PC's request must not feed the hysteresis.
      level: own,
      lowSamples,
      lowered,
      memLow: [...memLow],
      ioLowered,
      lastMb,
      holdPid,
      hostUntil: prev.hostUntil,
      hostLevel: prev.hostLevel,
    },
    actions,
    level,
    ramFreePercent: Math.round(ramFree),
    commitPercent: Math.round(100 - free),
    freeCommitPercent: free,
  };
}
