// Heavy load must slow builds down, not close the sandbox: memory sizing with the PC's commit, the agents' memory
// limit, the guest governor (thresholds, hysteresis, which programs), the host watchdog, the crash report and the C#
// helpers behind them.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULTS } from '../core/config/index.js';
import { isWin } from '../core/util/index.js';
import { robocopyAsync } from '../guest/runtime/process.js';
import { MAX_UNSAVED_MS, shouldSave } from '../guest/setup/save-schedule.js';
import { hostToolsSources } from '../host/native.js';
import { SYSTEM } from '../shared/system.js';
import { GuestRequestSchema, PressureStatusSchema } from '../shared/channel/index.js';
import {
  BURST_GATE,
  compilersAllowed,
  DIAL_CALM_SAMPLES,
  DIAL_STEPS,
  HOST_THRESHOLDS,
  buildJobs,
  cargoJobs,
  linkSlotsFor,
  usableCpus,
  effectiveCpuLimit,
  gentleCpuLimit,
  maxCompilers,
  chooseTargetDir,
  cargoLinkerVar,
  COMMIT_LEVELS,
  commitLevel,
  pickGrowing,
  backstopLimitMb,
  memoryProtectionWarning,
  MEMORY_PROTECTION_OFF,
} from '../shared/memory/index.js';
import { HeartbeatSchema } from '../shared/channel/index.js';
import { heartbeatLine, lastEndOf, vanishedCause, stopWarning, type Life } from '../host/life/index.js';
import {
  cappedMemoryMb,
  decideMemory,
  memoryNote,
  residentCapMb,
  residentNote,
  resolveMemoryMb,
} from '../host/launch/index.js';
import { vgpuWarning, GENTLE_NOTE } from '../host/launch/risk-notes.js';
import { judgeSandbox, type SandboxFacts } from '../host/health/index.js';
import { cleanUpLeftovers, cleanupQuestion, killArgs, type CleanupDeps } from '../host/sandbox/index.js';
import { parseTasklist } from '../host/sharing/index.js';
import {
  bugcheckCode,
  cpuPercentBetween,
  explainStop,
  findDumps,
  findingLines,
  freezeLine,
  hostPressure,
  lowReason,
  memoryWasFineLine,
  severeHost,
  pageFileRisk,
  parseHostMemory,
  crashReportText,
  watchdogStep,
  WATCHDOG_START,
  type HostMemory,
  type StopEvent,
} from '../host/life/index.js';
// The pure governor files only: governor.ts loads the guest runtime (session.json), which exists only in a sandbox.
import {
  canLower,
  canPause,
  decide,
  GATE_NAMES,
  INITIAL_STATE,
  isLinker,
  isNeverTouched,
  linkerSlots,
  ROTATE_MS,
  type Action,
  type MemSample,
  type ProcSample,
} from '../guest/governor/decide.js';
import {
  GateEventSchema,
  GovernorCore,
  levelNotice,
  gateLine,
  memgovArgs,
  type GovernorPort,
} from '../guest/governor/core.js';
import type { Suite } from './support/suite.js';

const GB = 1024;
const MB_SANDBOX = DEFAULTS.sandbox;

const proc = (pid: number, name: string, mb: number, prio: ProcSample['prio'] = 'normal'): ProcSample => ({
  pid,
  name,
  mb,
  prio,
});
const sample = (ramFreePercent: number, commitPercent: number, procs: ProcSample[]): MemSample => ({
  ramTotalMb: 10000,
  ramAvailMb: ramFreePercent * 100,
  commitLimitMb: 10000,
  commitAvailMb: (100 - commitPercent) * 100,
  procs,
});
const pc = (over: Partial<HostMemory> = {}): HostMemory => ({
  totalMb: 32768,
  availableMb: 20000,
  commitLimitMb: 49152,
  commitAvailableMb: 40000,
  pageFile: 'auto',
  pageFileMaxMb: 0,
  ...over,
});

export const heavyLoadSuite: Suite = {
  name: 'heavy-load',
  title: 'heavy load: memory sizing, agent memory limit, governor, watchdog, crash report',
  run: async (t, f) => {
    t.section('auto memory is stable across free-memory variation and respects total limits');
    const base = decideMemory(MB_SANDBOX, 20 * GB, 32 * GB, null, 48 * GB);
    t.check(
      base.mb === 24 * GB && base.limitedBy === 'resident',
      'resident cap sets a stable bound',
      JSON.stringify(base),
    );
    const same = decideMemory(MB_SANDBOX, 3 * GB, 32 * GB, 30 * GB, 48 * GB);
    t.check(same.mb === base.mb, 'momentary free RAM and available commit do not shrink the selected ceiling');
    const commitCapped = decideMemory(MB_SANDBOX, 3 * GB, 32 * GB, 30 * GB, 18 * GB);
    t.check(
      commitCapped.mb === 10 * GB && commitCapped.limitedBy === 'commit-limit',
      'total commit limit caps the stable ceiling',
    );
    t.check(
      resolveMemoryMb(MB_SANDBOX, 3 * GB * 1048576, 32 * GB * 1048576, 30 * GB, 48 * GB) === base.mb,
      'resolver ignores free-memory variation',
    );
    t.check(
      memoryNote(commitCapped)?.includes('10 GB of memory instead of 24 GB') === true,
      'the launch note explains the total commit ceiling',
    );
    t.check(memoryNote(base) === null, 'no note when commit does not materially change the stable ceiling');
    let refused = '';
    try {
      resolveMemoryMb(MB_SANDBOX, 20 * GB * 1048576, 32 * GB * 1048576, 10 * GB, 48 * GB);
    } catch (e) {
      refused = String(e instanceof Error ? e.message : e);
    }
    t.check(
      refused.includes('RAM plus paging file'),
      'critically low available commit refuses with the real reason',
      refused,
    );
    t.check(
      resolveMemoryMb({ ...MB_SANDBOX, memoryMb: 5000 }, 1, 1, 1) === 5000,
      'a fixed memoryMb is taken as asked (the resident cap below is the only limit on it)',
    );
    t.check(
      residentCapMb({ ...MB_SANDBOX, vGpu: false }, 32768) === 24576 &&
        residentCapMb({ ...MB_SANDBOX, vGpu: true }, 32768) === 20480 &&
        residentCapMb({ ...MB_SANDBOX, vGpu: false }, 65536) === 49152,
      'what this PC can keep in RAM for the sandbox: its RAM minus max(reserve, 25 %), 4 GB more with vGPU',
    );
    t.check(
      cappedMemoryMb(32768, { ...MB_SANDBOX, vGpu: true }, 32768) === 20480 &&
        cappedMemoryMb(16384, { ...MB_SANDBOX, vGpu: true }, 32768) === 16384 &&
        cappedMemoryMb(8192, MB_SANDBOX, 6144) === 8192,
      'a fixed memoryMb above it is lowered to it (never on a PC too small to keep 4 GB)',
    );
    t.check(
      residentNote(32768, 22528)?.includes('gets 22528 MB') === true && residentNote(16384, 16384) === null,
      'and the launch says so',
    );
    t.check(
      decideMemory(
        { ...MB_SANDBOX, maxMemoryPercent: 100, maxMemoryMb: 65536, reserveHostMb: 1024 },
        32000,
        32768,
        null,
      ).limitedBy === 'resident',
      '"auto" never goes above it either',
    );

    t.section("the agents' job backstop");
    const gen = await f.launch({}, { args: ['--version'] });
    const session = JSON.parse(fs.readFileSync(gen.sessionPath, 'utf8')) as Record<string, unknown>;
    t.check(
      session.agentBackstop === 'auto' &&
        session.agentMemoryLimitMb === undefined &&
        session.pressureResponse === true &&
        session.loadProfile === 'normal',
      'session.json carries the backstop setting (no limit from RAM any more), the governor switch and the profile',
      JSON.stringify(session.agentBackstop),
    );
    const vgpuConfig = f.makeConfig();
    vgpuConfig.sandbox.vGpu = true;
    const gentle = await f.launch({}, { args: ['--version'], config: vgpuConfig });
    const gs = JSON.parse(fs.readFileSync(gentle.sessionPath, 'utf8')) as Record<string, unknown>;
    t.check(
      gs.loadProfile === 'gentle' && gs.cpuLimitPercent === 65,
      'vGPU on: the gentle profile and a CPU cap 15 points lower (80 -> 65)',
      JSON.stringify([gs.loadProfile, gs.cpuLimitPercent]),
    );
    t.check(gentleCpuLimit(60) === 50 && gentleCpuLimit('none') === 85, 'the gentle cap never goes below 50 %');
    t.check(
      effectiveCpuLimit('none', 'normal') === null && effectiveCpuLimit(80, 'normal') === 80,
      'normal profile: unchanged',
    );
    t.check(
      vgpuWarning('your settings').includes('can freeze the whole PC') && GENTLE_NOTE.includes('gentler'),
      'the vGPU texts',
    );

    t.section('cargo jobs fit the memory and the sessions');
    t.check(cargoJobs(16, 32, 1) === 4, '16 CPUs, 32 GB: 4 jobs');
    t.check(cargoJobs(16, 8, 1) === 2 && cargoJobs(16, 3, 1) === 1, 'about 4 GB per job');
    t.check(cargoJobs(16, 32, 3) === 2 && cargoJobs(16, 32, 8) === 1, 'fewer when several sessions build');
    t.check(cargoJobs(32, 32, 1) === 8, '32 processors, 32 GB: 8 jobs for one session');
    t.check(
      buildJobs(32, 32) === 8 && buildJobs(32, 64) === 19 && buildJobs(4, 64) === 4 && buildJobs(16, 4) === 2,
      'the build budget: 3 GB per job after 6 GB, never more than the processors, at least 2',
    );
    t.check(
      linkSlotsFor(32) === 8 && linkSlotsFor(16) === 3 && linkSlotsFor(8) === 2 && linkSlotsFor(128) === 8,
      'links at once ("auto"): one per 3 GB after 6 GB, 2 to 8',
    );
    t.check(
      usableCpus(32, 80) === 25 && usableCpus(32, null) === 32 && usableCpus(4, 10) === 2 && usableCpus(8, 100) === 8,
      'the processors programs see follow the CPU cap (at least 2)',
    );

    t.section('the governor: which programs');
    t.check(
      canPause('rustc.exe') && canPause('link.exe') && canPause('ld.lld.exe'),
      'compilers and linkers may be paused',
    );
    t.check(
      !canPause('node.exe') && !canLower('node.exe') && canLower('MSBuild.exe'),
      'build tools are only slowed down',
    );
    t.check(
      [
        'claude.exe',
        'codex.exe',
        'cmd.exe',
        'powershell.exe',
        'ptyhost.exe',
        'git.exe',
        'svchost.exe',
        'memgov.exe',
      ].every((n) => !canLower(n) && !canPause(n)),
      'agents, shells, ptyhost, git and system programs are never touched',
    );

    t.section('the governor: the dial turns up in steps, down slowly');
    const procs = [
      proc(1, 'rustc.exe', 2800),
      proc(2, 'rustc.exe', 2000),
      proc(3, 'claude.exe', 900),
      proc(4, 'link.exe', 500),
    ];
    const of = (d: { actions: readonly Action[] }, kind: Action['kind']): Action[] =>
      d.actions.filter((a) => a.kind === kind);
    const pids = (actions: readonly Action[]): string =>
      actions
        .map((a) => ('pid' in a ? a.pid : 0))
        .sort()
        .join();
    const calm = decide(INITIAL_STATE, sample(50, 50, procs), 1000, 'normal');
    t.check(calm.state.step === 0 && calm.level === 'ok' && calm.actions.length === 0, '50 % free: nothing happens');
    t.check(
      decide(INITIAL_STATE, sample(16, 79, procs), 1000, 'normal').state.step === 0,
      '16 % free and 79 % commit are fine (step 1 starts at 15 % and 80 %)',
    );
    const one = decide(INITIAL_STATE, sample(14, 50, procs), 1000, 'normal');
    t.check(
      one.state.step === 1 &&
        of(one, 'priority').every((a) => a.kind === 'priority' && a.to === 'below') &&
        pids(of(one, 'priority')) === '1,2,4' &&
        pids(of(one, 'memory')) === '1,2,4' &&
        of(one, 'hold').length === 0 &&
        of(one, 'cpu').length === 0,
      'step 1: build programs get lower CPU and memory priority, nothing waits, the agent is untouched',
    );
    const two = decide(INITIAL_STATE, sample(9, 50, procs), 1000, 'normal');
    t.check(
      two.state.step === 2 &&
        of(two, 'priority').every((a) => a.kind === 'priority' && a.to === 'idle') &&
        pids(of(two, 'throttle')) === '1,2,4' &&
        of(two, 'cpu').some((a) => a.kind === 'cpu' && a.percent === 60) &&
        of(two, 'hold').length === 1,
      'step 2: idle priority, compilers share 60 % of the CPU, 2 of 3 compilers go on',
    );
    const three = decide(INITIAL_STATE, sample(5, 50, procs), 1000, 'normal');
    t.check(
      three.state.step === 3 &&
        three.level === 'suspending' &&
        of(three, 'cpu').some((a) => a.kind === 'cpu' && a.percent === 35) &&
        of(three, 'hold').length === 2 &&
        pids(of(three, 'trim')) === pids(of(three, 'hold')),
      'step 3: 35 % CPU, one compiler goes on, the waiting ones are trimmed to the paging file',
    );
    t.check(
      decide(INITIAL_STATE, sample(50, 98, procs), 1000, 'normal').state.step === 4,
      'commit above 97 % is step 4',
    );
    // A build that grabs 2 GB in two seconds while most memory is free is normal: no false alarm (it paused compilers).
    const burst = decide({ ...INITIAL_STATE, lastCommitMb: 4000, lastAt: 1000 }, sample(50, 60, procs), 3000, 'normal');
    t.check(
      burst.state.step === 0,
      'a burst of commit while most memory is free does not turn the dial',
      'step ' + burst.state.step,
    );
    const growing = decide(
      { ...INITIAL_STATE, lastCommitMb: 8400, lastAt: 1000, growth: 200 },
      sample(50, 88, procs),
      3000,
      'normal',
    );
    t.check(
      growing.state.step === 4,
      'commit near its limit that keeps growing (about 6 s left) turns the dial up before it gets there',
      'step ' + growing.state.step,
    );
    const everything = [one, two, three, growing].flatMap((d) => d.actions);
    t.check(
      everything.every((a) => !('pid' in a) || a.pid !== 3),
      'the agent is never slowed, held or trimmed at any step',
    );

    // Hysteresis: step 2 holds while memory is between its entry (10 %) and its exit (15 %).
    let h = decide(INITIAL_STATE, sample(9, 50, procs), 0, 'normal').state;
    h = decide(h, sample(12, 50, procs), 2000, 'normal').state;
    t.check(h.step === 2, 'between the entry and the exit of a step it stays (no flapping)');
    const steps: number[] = [];
    for (let i = 0; i < 2 * DIAL_CALM_SAMPLES; i++) {
      h = decide(h, sample(40, 40, procs), 4000 + i * 2000, 'normal').state;
      steps.push(h.step);
    }
    t.check(
      steps.join() === '2,2,1,1,1,0',
      'it turns down one step after ' + DIAL_CALM_SAMPLES + ' calm samples: ' + steps.join(),
    );
    const back = decide(
      { ...INITIAL_STATE, step: 1, calm: DIAL_CALM_SAMPLES - 1, lowered: { 1: 'below' }, memLow: [1], cpuRate: 100 },
      sample(40, 40, [proc(1, 'rustc.exe', 2800, 'below')]),
      9000,
      'normal',
    );
    t.check(
      back.state.step === 0 &&
        of(back, 'priority').some((a) => a.kind === 'priority' && a.to === 'normal') &&
        of(back, 'memory').some((a) => a.kind === 'memory' && !a.low),
      'at step 0 the compilers get their normal CPU and memory priority back',
    );
    const uncapped = decide(
      { ...INITIAL_STATE, step: 2, calm: DIAL_CALM_SAMPLES - 1, cpuRate: 60 },
      sample(40, 40, procs),
      9000,
      'normal',
    );
    t.check(
      uncapped.state.step === 1 && of(uncapped, 'cpu').some((a) => a.kind === 'cpu' && a.percent === 100),
      'the CPU cap is lifted when the dial goes below step 2',
    );
    const hostAsked = decide({ ...INITIAL_STATE, hostUntil: 5000, hostStep: 2 }, sample(60, 40, procs), 1000, 'normal');
    t.check(hostAsked.state.step >= 2, 'the PC asking for it turns the dial to at least step 2 while it lasts');
    const turnA = of(decide(INITIAL_STATE, sample(5, 50, procs), 0, 'normal'), 'hold');
    const turnB = of(decide(INITIAL_STATE, sample(5, 50, procs), ROTATE_MS, 'normal'), 'hold');
    t.check(pids(turnA) !== pids(turnB), 'who waits changes over time, so no compiler waits for ever');
    t.check(
      compilersAllowed(2, 10) === 6 && compilersAllowed(3, 10) === 4 && compilersAllowed(4, 10) === 1,
      'how many compilers go on at steps 2, 3 and 4',
    );

    t.section('the gentle profile (vGPU on)');
    t.check(
      DIAL_STEPS.gentle[0].availablePercent > DIAL_STEPS.normal[0].availablePercent &&
        DIAL_STEPS.gentle[0].commitPercent < DIAL_STEPS.normal[0].commitPercent,
      'every step starts earlier',
    );
    const idle = [proc(3, 'claude.exe', 900), proc(5, 'modern_mohaa.exe', 4400), proc(6, 'cargo.exe', 50)];
    const g = decide(INITIAL_STATE, sample(50, 50, idle), 0, 'gentle');
    t.check(
      g.state.step === 0,
      'with vGPU on and no heavy compiler running the dial stays at 0 (a game alone is fine)',
    );
    const building = decide(INITIAL_STATE, sample(50, 50, [...procs, proc(5, 'modern_mohaa.exe', 4400)]), 0, 'gentle');
    t.check(
      building.state.step === 2 &&
        of(building, 'priority').length === 3 &&
        of(building, 'priority').every((a) => a.kind === 'priority' && a.to === 'idle' && a.pid !== 3 && a.pid !== 5),
      'vGPU on: while rustc or link runs the builds are at step 2 at least; the agent and the GPU game are never touched',
    );
    t.check(
      decide(INITIAL_STATE, sample(50, 50, procs), 0, 'normal').state.step === 0,
      'without vGPU the same build leaves the dial at 0',
    );
    t.check(
      decide(INITIAL_STATE, sample(19, 50, procs), 0, 'gentle').state.step === 2,
      '19 % free is step 1, lifted to 2 by the build',
    );
    const done = decide(building.state, sample(50, 50, idle), 1000, 'gentle').state;
    t.check(done.step === 2, 'when the build ends the dial turns down slowly, like any other');

    t.section('the compiler cap (vGPU on)');
    t.check(
      maxCompilers(16, 'gentle') === 4 &&
        maxCompilers(64, 'gentle') === 4 &&
        maxCompilers(4, 'gentle') === 2 &&
        maxCompilers(16, 'normal') === null,
      'at most 4 (and at least 2: cores / 4) with vGPU, none otherwise',
    );
    const many = [
      proc(10, 'rustc.exe', 800),
      proc(11, 'rustc.exe', 900),
      proc(12, 'clippy-driver.exe', 700),
      proc(13, 'link.exe', 100),
      proc(3, 'claude.exe', 500),
      proc(14, 'node.exe', 400),
    ];
    // With vGPU on a build runs at step 2 at least, so the cap holds even with memory to spare.
    const free = decide(INITIAL_STATE, sample(60, 40, many), 0, 'gentle', 2);
    t.check(
      free.state.step === 2 && of(free, 'hold').length === 2,
      'vGPU on: even with memory to spare compilers beyond the cap wait their turn',
    );
    t.check(
      of(decide(INITIAL_STATE, sample(60, 40, many), 0, 'normal', null), 'hold').length === 0,
      'without vGPU, with memory to spare, nothing waits',
    );
    const capped = decide(INITIAL_STATE, sample(14, 40, many), 0, 'gentle', 2);
    const holds = of(capped, 'hold').map((a) => ('pid' in a ? a.pid : 0));
    t.check(
      capped.state.step === 2 && holds.length === 2,
      'under memory pressure (step 2), compilers beyond the cap wait their turn',
      holds.join(','),
    );
    t.check(!holds.includes(3) && !holds.includes(14), 'agents (claude, and codex or gemini as node) are never held');
    t.check(
      of(decide(INITIAL_STATE, sample(60, 40, many.slice(0, 2)), 0, 'gentle', 2), 'hold').length === 0,
      'under the cap nothing waits',
    );

    t.section('I/O priority and linkers');
    const ioOf = (d: { actions: readonly Action[] }): string[] =>
      d.actions.flatMap((a) => (a.kind === 'io' ? [a.pid + ' ' + a.to] : []));
    const below = decide(INITIAL_STATE, sample(14, 50, procs), 0, 'normal');
    t.check(
      below.state.step === 1 && ioOf(below).join() === '1 low,2 low,4 low',
      'compilers and linkers at below-normal priority get low I/O (the agent does not)',
      ioOf(below).join(),
    );
    const hard = decide(INITIAL_STATE, sample(5, 60, procs), 0, 'normal');
    t.check(
      hard.state.step >= 3 && ioOf(hard).join() === '1 verylow,2 verylow,4 verylow',
      'from step 3 (a disk-severe PC asks for 4) their I/O is very low',
      ioOf(hard).join(),
    );
    const calmState = { ...hard.state, step: 0, calm: 0 };
    t.check(
      ioOf(decide(calmState, sample(90, 10, procs), 2000, 'normal')).join() === '1 normal,2 normal,4 normal',
      'released compilers get normal I/O again',
    );
    t.check(
      linkerSlots(32768, 16) === 4 &&
        linkerSlots(8192, 16) === 1 &&
        linkerSlots(65536, 2) === 2 &&
        linkerSlots(2048, 8) === 1,
      'link slots: one per 6 GB of RAM, 1 to 4, never more than the processors',
    );
    t.check(
      ['ld.exe', 'ld.lld.exe', 'lld-link.exe', 'link.exe'].every(isLinker) &&
        !isLinker('rustc.exe') &&
        !isLinker('claude.exe'),
      'ld, ld.lld, lld-link and link are linkers',
    );
    const links = [
      proc(20, 'ld.exe', 1600),
      proc(21, 'ld.exe', 1700),
      proc(22, 'ld.lld.exe', 1500),
      proc(3, 'claude.exe', 900),
    ];
    t.check(
      of(decide(INITIAL_STATE, sample(40, 40, links), 0, 'normal', null), 'hold').length === 0,
      'at step 0 several links may run',
    );
    const linkHolds = of(decide(INITIAL_STATE, sample(8, 40, links), 0, 'normal', null), 'hold');
    t.check(linkHolds.length === 2, 'at step 2 the linkers run one at a time', String(linkHolds.length));

    t.section('where Rust builds, the heartbeat and how the last sandbox ended');
    t.check(
      chooseTargetDir('auto', 30 * 1024 ** 3).targetDir === 'local' &&
        chooseTargetDir('auto', 10 * 1024 ** 3).targetDir === 'separate' &&
        Boolean(chooseTargetDir('auto', 10 * 1024 ** 3).warning) &&
        chooseTargetDir('shared', 1).targetDir === 'shared',
      'targetDir "auto": local with 25 GB free on C:, else separate with a warning; other values stay',
    );
    t.check(
      cargoLinkerVar('x86_64-pc-windows-msvc') === 'CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER' &&
        cargoLinkerVar('aarch64-pc-windows-msvc') === 'CARGO_TARGET_AARCH64_PC_WINDOWS_MSVC_LINKER',
      'cargo linker variable names the host triple (the msvc host links with lld, not link.exe)',
    );
    const beat = {
      at: '2026-11-02T21:31:00.000Z',
      uptimeS: 2800,
      ramFreePct: 30,
      commitPct: 40,
      step: 2,
      hostStep: 4,
      topProcesses: [{ name: 'rustc.exe', privateMb: 1700 }],
      diskQueueReported: 41,
      phase: 'working' as const,
    };
    t.check(HeartbeatSchema.safeParse(beat).success, 'a heartbeat matches its schema');
    t.check(
      !HeartbeatSchema.safeParse({ ...beat, topProcesses: Array.from({ length: 6 }, () => beat.topProcesses[0]) })
        .success &&
        !HeartbeatSchema.safeParse({ ...beat, topProcesses: [{ name: 'x'.repeat(500), privateMb: 1 }] }).success,
      'an oversize heartbeat is refused',
    );
    t.check(
      heartbeatLine({ ...beat, topProcesses: [{ name: 'a\u0007b', privateMb: 5 }] }).includes('\u0007') === false,
      'guest text in the heartbeat line goes through safeText',
    );
    const life: Life = { started: '2026-11-02T20:45:00.000Z', lastSeen: '2026-11-02T21:31:30.000Z', keepAwake: false };
    t.check(
      (lastEndOf(life, beat, false)?.text ?? '').includes('disks were overloaded') &&
        lastEndOf(life, beat, true) === null &&
        lastEndOf(null, beat, false) === null &&
        lastEndOf({ ...life, ended: { at: life.lastSeen, cause: null } }, beat, false)?.crashed === false,
      'last end: an unexpected end names the disks; running or no record say nothing; a normal close is "not a crash"',
    );

    t.section('Windows Sandbox programs left behind by a dead sandbox');
    const list = [
      '"explorer.exe","1200","Console","1","90,000 K"',
      '"WindowsSandboxClient.exe","4100","Console","1","30,000 K"',
      '"WindowsSandboxRemoteSession.exe","4200","Console","1","40,000 K"',
      '"vmwp.exe","4300","Services","0","50,000 K"',
      '"WindowsSandboxServer.exe","4400","Console","2","30,000 K"',
    ].join('\n');
    const baseFacts: SandboxFacts = {
      rows: parseTasklist(list),
      mySession: 1,
      heartbeatAgeMs: null,
      lifeEnded: false,
      startedAgeMs: 3_600_000,
      answers: null,
    };
    const judged = (patch: Partial<SandboxFacts>) => judgeSandbox({ ...baseFacts, ...patch });
    t.check(
      judged({ rows: parseTasklist('"explorer.exe","1200","Console","1","1 K"') }).state === 'none',
      'no Windows Sandbox program: none',
    );
    t.check(
      judged({ heartbeatAgeMs: 10_000 }).state === 'running' &&
        judged({ answers: true, lifeEnded: true }).state === 'running',
      'a fresh heartbeat, or a ping answered: the sandbox is ours and running',
    );
    t.check(judged({ startedAgeMs: 60_000 }).state === 'starting', 'started a minute ago, no heartbeat yet: starting');
    const leftoverJudged = judged({ lifeEnded: true });
    t.check(
      leftoverJudged.state === 'leftover' &&
        leftoverJudged.pids.join() === '4100,4200' &&
        leftoverJudged.images.join() === 'WindowsSandboxClient.exe,WindowsSandboxRemoteSession.exe',
      'the watcher saw it end but the programs remain: leftover; only this session, only the user programs (not vmwp.exe, not session 2)',
      leftoverJudged.pids.join(),
    );
    t.check(
      judged({ heartbeatAgeMs: 600_000 }).state === 'leftover',
      'a heartbeat that stopped ten minutes ago: leftover',
    );
    t.check(judged({ heartbeatAgeMs: 100_000 }).state === 'running', 'a heartbeat 100 seconds old is not yet "gone"');
    t.check(
      judged({}).state === 'running',
      'no heartbeat at all (an older sandbox) and no end: treated as running, never ended',
    );
    t.check(
      judged({ mySession: null, lifeEnded: true }).state === 'foreign' &&
        judged({ mySession: 3, lifeEnded: true }).pids.length === 0,
      "another session's sandbox is never touched",
    );
    t.check(
      killArgs([4100, 4200, 0, 2, -5, 1.5]).join(' ') === '/F /PID 4100 /PID 4200' &&
        cleanupQuestion(leftoverJudged).lines.join(' ').includes('Nothing else'),
      'taskkill gets only real process ids; the question names what is closed',
    );
    const run = async (facts: SandboxFacts[], answers: boolean[], over: Partial<CleanupDeps> = {}) => {
      const did: string[] = [];
      let n = 0;
      let asked = 0;
      const outcome = await cleanUpLeftovers({
        facts: () => Promise.resolve(facts[Math.min(n++, facts.length - 1)]),
        end: (pids) => {
          did.push('end ' + pids.join(','));
          return true;
        },
        restartService: () => {
          did.push('service');
          return true;
        },
        confirm: () => Promise.resolve(answers[asked++] ?? false),
        say: (line) => did.push('say ' + line),
        ...over,
      });
      return { outcome, did };
    };
    const noneLeft = { ...baseFacts, rows: [] };
    const asked = await run([{ ...baseFacts, lifeEnded: true }, noneLeft], [true]);
    t.check(
      asked.outcome === 'cleaned' && asked.did[0] === 'end 4100,4200' && !asked.did.includes('service'),
      'leftover, yes: they are closed and nothing else happens',
    );
    const declinedRun = await run([{ ...baseFacts, lifeEnded: true }], [false]);
    t.check(declinedRun.outcome === 'declined' && declinedRun.did.length === 0, 'leftover, no: nothing is closed');
    const live = await run([{ ...baseFacts, heartbeatAgeMs: 5000 }], [true]);
    t.check(
      live.outcome === 'alive' && !live.did.some((d) => d.startsWith('end')),
      'a sandbox that is alive is never closed, whatever the answer',
    );
    t.check((await run([noneLeft], [true])).outcome === 'nothing', 'nothing left: nothing to do');
    const stuck = { ...baseFacts, lifeEnded: true };
    const serviceYes = await run([stuck, stuck], [true, true]);
    t.check(
      serviceYes.outcome === 'service-restarted' && serviceYes.did.includes('service'),
      'programs that will not go: asks, then restarts the service (elevated)',
    );
    const serviceNo = await run([stuck, stuck], [true, false]);
    t.check(
      serviceNo.outcome === 'declined' && !serviceNo.did.includes('service'),
      'the service is only restarted when you say yes',
    );
    const forced = await run([stuck, noneLeft], [true], { alsoService: true });
    t.check(
      forced.outcome === 'service-restarted',
      'asked to restart the service as well: it does, without a second question',
    );

    t.section('the governor over a port (fake Windows)');
    const calls: string[] = [];
    const port: GovernorPort = {
      setPriority: (pid, to) => calls.push('prio ' + pid + ' ' + to),
      hold: (pid, ms) => calls.push('hold ' + pid + ' ' + ms),
      setMemoryPriority: (pid, low) => calls.push('mem ' + pid + ' ' + (low ? 'low' : 'normal')),
      setIoPriority: (pid, to) => calls.push('io ' + pid + ' ' + to),
      throttle: (pid) => calls.push('throttle ' + pid),
      setCpuRate: (percent) => calls.push('cpu ' + percent),
      trim: (pid) => calls.push('trim ' + pid),
    };
    const logs: string[] = [];
    const statuses: unknown[] = [];
    let clock = 0;
    const core = new GovernorCore({
      port,
      profile: 'normal',
      now: () => clock,
      logLine: (l) => logs.push(l),
      saveStatus: (s) => statuses.push(s),
      warn: (line) => logs.push(line),
    });
    for (let i = 0; i < 4; i++) {
      clock = i * 2000;
      core.onSample(sample(5, 60, procs));
    }
    t.check(
      calls.includes('prio 1 idle') &&
        calls.includes('mem 1 low') &&
        calls.includes('cpu 35') &&
        calls.some((c) => c.startsWith('hold ')) &&
        calls.some((c) => c.startsWith('trim ')) &&
        !calls.some((c) => / 3( |$)/.test(c)),
      'priority, memory priority, CPU cap, turns and trimming go through the port; the agent untouched',
      calls.join('; '),
    );
    t.check(
      logs.some((l) => l.includes('step 3')) && logs.some((l) => l.includes('waits its turn')),
      'what it did goes to the memory log',
    );
    const lastStatus = statuses[statuses.length - 1];
    t.check(
      statuses.length > 0 && PressureStatusSchema.safeParse(lastStatus).success,
      'its status file matches the schema the host reads',
      JSON.stringify(lastStatus),
    );
    core.hostPressure(60, 'test');
    t.check(core.current.hostStep === 2, 'the PC being low asks for step 2');
    core.hostPressure(60, 'test', 'severe');
    t.check(core.current.hostStep === 4, 'the PC nearly out of memory asks for step 4 at once');
    core.hostPressure(60, 'test');
    t.check(core.current.hostStep === 4, 'a later "low" does not lower a severe request while it lasts');
    t.check(
      decide({ ...INITIAL_STATE, hostUntil: clock + 60000, hostStep: 4 }, sample(60, 40, procs), clock, 'normal').state
        .step === 4,
      'with plenty of memory in the sandbox, a severe PC still turns the dial to 4',
    );
    t.check(core.current.hostUntil === clock + 60000, 'a host request is remembered for its seconds');

    t.section('the memory gate (rate of growth)');
    t.check(
      ['cl', 'link', 'rustc', 'clang-cl', 'lld-link', 'shadercompileworker'].every((n) => GATE_NAMES.includes(n)),
      'the gate may freeze compilers, linkers and Unreal shader workers',
      GATE_NAMES.join(','),
    );
    t.check(
      [
        'node',
        'claude',
        'codex',
        'opencode',
        'cmd',
        'pwsh',
        'powershell',
        'msbuild',
        'dotnet',
        'cargo',
        'ninja',
        'unrealbuildtool',
        'ubahost',
        'unrealeditor',
        'unrealeditor-cmd',
        'mspdbsrv',
        'ptyhost',
        'memgov',
      ].every((n) => !GATE_NAMES.includes(n)) &&
        GATE_NAMES.every((n) => (canPause(n) || n === 'shadercompileworker') && !isNeverTouched(n)),
      'agents, shells, build coordinators, the editor and the tools themselves are never frozen',
    );
    t.check(
      JSON.stringify(memgovArgs('normal')) ===
        JSON.stringify([
          'serve',
          '--interval',
          '2',
          '--gate',
          '4096:3000:1500:30000',
          '--gate-names',
          GATE_NAMES.join(','),
        ]) && memgovArgs('gentle').includes('3072:3000:2000:30000'),
      'memgov starts with the gate for the profile',
      memgovArgs('gentle').join(' '),
    );
    t.check(
      (['normal', 'gentle'] as const).every((p) => {
        const g = BURST_GATE[p];
        return g.growthMb >= 1024 && g.maxHoldMs <= 30000 && g.releaseMs < g.maxHoldMs && g.windowMs >= 1000;
      }) && BURST_GATE.gentle.growthMb <= BURST_GATE.normal.growthMb,
      'the gate is sane: a real burst size, every hold ends within 30 s, vGPU is not looser',
    );
    const gateExamples: unknown[] = [
      { event: 'gate', at: 1, kind: 'ready', mode: 'notify', growthMb: 4096, windowMs: 3000 },
      { event: 'gate', at: 1, kind: 'off', reason: 'bad --gate' },
      { event: 'gate', at: 1, kind: 'trip', grewMb: 4210, ms: 1800, jobMb: 23456, held: [{ pid: 101, name: 'cl' }] },
      { event: 'gate', at: 1, kind: 'hold', pid: 101, name: 'cl' },
      { event: 'gate', at: 1, kind: 'release', pid: 101, name: 'cl', heldMs: 1500, forced: false },
    ];
    t.section('the level rule and the live backstop');
    t.check(
      commitLevel(50, 'ok') === 'ok' &&
        commitLevel(9.9, 'ok') === 'hold' &&
        commitLevel(12, 'hold') === 'hold' &&
        commitLevel(12, 'ok') === 'ok' &&
        commitLevel(14, 'hold') === 'ok' &&
        commitLevel(3.9, 'ok') === 'refuse' &&
        commitLevel(5, 'refuse') === 'refuse' &&
        commitLevel(6, 'refuse') === 'hold' &&
        commitLevel(8, 'hold') === 'hold',
      'under 10% free commit builds are held until 14%; under 4% they are refused until 6%; no flapping in between',
    );
    t.check(
      pickGrowing([
        { pid: 1, privateMb: 9000, grewMb: 0 },
        { pid: 2, privateMb: 3000, grewMb: 400 },
        { pid: 3, privateMb: 5000, grewMb: 900 },
        { pid: 4, privateMb: 8000, grewMb: -50 },
      ]) === 3 &&
        pickGrowing([{ pid: 1, privateMb: 9000, grewMb: 2 }]) === null &&
        pickGrowing([]) === null,
      'the program held is the biggest one that is still growing, however old; none growing, none held',
    );
    const limitOf = (usedMb: number, jobMb: number, level?: 'refuse'): number =>
      backstopLimitMb({ commitLimitMb: 40000, commitUsedMb: usedMb, jobMb, ...(level ? { level } : {}) });
    t.check(
      limitOf(10000, 6000) === 40000 - 4000 - 1536 &&
        limitOf(36000, 6000) === 40000 - 30000 - 1536 &&
        limitOf(39000, 6000) === 6000 &&
        limitOf(10000, 6000, 'refuse') === 6000 &&
        backstopLimitMb({ commitLimitMb: 100000, commitUsedMb: 0, jobMb: 0 }) === 100000 - 3000,
      'the limit is the commit limit minus what the rest of the sandbox uses minus headroom, and never below the job itself',
    );
    {
      const cs = fs.readFileSync(path.join(t.packageRoot, 'sandbox', 'csharp', 'MemGov.cs'), 'utf8');
      const num = (name: string): number => Number(new RegExp('\\b' + name + ' = (\\d+)').exec(cs)?.[1] ?? -1);
      t.check(
        num('LevelHoldBelow') === COMMIT_LEVELS.holdBelow &&
          num('LevelHoldUntil') === COMMIT_LEVELS.holdUntil &&
          num('LevelRefuseBelow') === COMMIT_LEVELS.refuseBelow &&
          num('LevelRefuseUntil') === COMMIT_LEVELS.refuseUntil &&
          num('BackstopMinHeadroomMb') === 1536 &&
          num('BackstopHeadroomPercent') === 3,
        'memgov.exe uses the same level and headroom numbers as shared/memory/policy.ts',
      );
    }
    const levelEvent = {
      event: 'gate',
      at: 1,
      kind: 'level',
      level: 'hold',
      freePercent: 8,
      jobMb: 9000,
      held: 'rustc',
    };
    t.check(
      GateEventSchema.safeParse(levelEvent).success &&
        GateEventSchema.safeParse({ event: 'gate', at: 1, kind: 'limit', limitMb: 30000, jobMb: 9000 }).success &&
        !GateEventSchema.safeParse({ ...levelEvent, level: 'panic' }).success &&
        levelNotice(GateEventSchema.parse(levelEvent))?.includes('rustc is paused') === true &&
        levelNotice(GateEventSchema.parse({ ...levelEvent, held: undefined })) === null &&
        levelNotice(GateEventSchema.parse({ ...levelEvent, level: 'refuse' }))?.includes('cannot start or grow') ===
          true &&
        levelNotice(GateEventSchema.parse({ ...levelEvent, level: 'ok' }))?.includes('recovered') === true &&
        gateLine(GateEventSchema.parse(levelEvent)).includes('holding rustc'),
      'the level events are checked, logged, and tell the terminal in one line what is happening',
    );
    t.check(
      memoryProtectionWarning(true) === null &&
        memoryProtectionWarning(false) === MEMORY_PROTECTION_OFF &&
        MEMORY_PROTECTION_OFF === 'Memory protection is off (sandbox.pressureResponse)',
      'memory protection that is off is said plainly',
    );
    const heldOf = (n: number): unknown[] => Array.from({ length: n }, (_, i) => ({ pid: i, name: 'cl' }));
    t.check(
      gateExamples.every((e) => GateEventSchema.safeParse(e).success) &&
        !GateEventSchema.safeParse({ event: 'gate', at: 1, kind: 'hold', pid: 1, name: 'x'.repeat(129) }).success &&
        !GateEventSchema.safeParse({ event: 'gate', at: 1, kind: 'trip', grewMb: 1, ms: 1, jobMb: 1, held: heldOf(65) })
          .success &&
        !GateEventSchema.safeParse({ event: 'gate', at: 1, kind: 'boom' }).success &&
        !GateEventSchema.safeParse({ at: 1, kind: 'hold', pid: 1, name: 'cl' }).success,
      'gate events from memgov are checked: one of each kind passes; a long name, 65 held, a bad kind or no event fail',
    );
    {
      const gateLogs: string[] = [];
      const gateCore = new GovernorCore({
        port,
        profile: 'normal',
        now: () => 0,
        logLine: (l) => gateLogs.push(l),
        saveStatus: () => undefined,
        warn: (line) => gateLogs.push(line),
      });
      gateCore.onGate({
        event: 'gate',
        at: 1,
        kind: 'trip',
        grewMb: 4210,
        ms: 1800,
        jobMb: 23456,
        held: [{ pid: 101, name: 'cl' }],
      });
      gateCore.onGate({
        event: 'gate',
        at: 2,
        kind: 'release',
        pid: 101,
        name: 'cl',
        heldMs: 30000,
        forced: true,
      });
      t.check(
        gateLogs.some((l) =>
          l.includes("governor: gate: the agents' programs grew 4210 MB in 1.8 s (now 23456 MB); holding 1: cl (101)"),
        ) &&
          gateLogs.some((l) => l.endsWith('(the longest it may wait)')) &&
          gateCore.current.step === 0,
        'gate events go to the memory log and leave the dial alone',
        gateLogs.join('\n'),
      );
      const heldStatuses: unknown[] = [];
      const heldCore = new GovernorCore({
        port,
        profile: 'normal',
        now: () => 0,
        logLine: () => undefined,
        saveStatus: (s) => heldStatuses.push(s),
        warn: () => undefined,
      });
      heldCore.onSample({ ...sample(60, 40, procs), gateHeld: 3 });
      const heldStatus = heldStatuses[heldStatuses.length - 1];
      t.check(
        PressureStatusSchema.safeParse(heldStatus).success &&
          (heldStatus as { held?: number }).held === 3 &&
          heldCore.snapshot?.held === 3,
        'the number of held builds reaches the status file and the snapshot',
        JSON.stringify(heldStatus),
      );
      t.check(
        HeartbeatSchema.safeParse({ ...beat, held: 3 }).success &&
          heartbeatLine({ ...beat, held: 3 }).includes('3 builds held by the memory gate'),
        'the heartbeat carries the held builds into the crash report line',
      );
    }

    t.section("the PC's watchdog");
    const input = (
      memory: HostMemory | null,
      nowMs: number,
      cpu: number | null = 10,
      profile: 'normal' | 'gentle' = 'normal',
    ) => ({
      memory,
      cpuPercent: cpu,
      intervalSeconds: 10,
      nowMs,
      reserveHostMb: 8192,
      profile,
    });
    t.check(watchdogStep(WATCHDOG_START, input(pc(), 0)).state.low === false, 'plenty of memory: quiet');
    t.check(
      severeHost(pc({ availableMb: 1200 })) &&
        severeHost(pc({ commitAvailableMb: 1500 })) &&
        !severeHost(pc({ availableMb: 3000 })),
      'nearly out of memory: under 1.5 GB of RAM free, or commit within max(2 GB, 4 %) of its limit',
    );
    const lowState = watchdogStep(WATCHDOG_START, input(pc({ availableMb: 3000 }), 100000)).state;
    const severeNow = watchdogStep(lowState, input(pc({ availableMb: 1200 }), 105000));
    t.check(severeNow.severe && severeNow.send, 'getting severe is sent at once (not after the usual 30 seconds)');
    t.check(lowReason(pc({ availableMb: 3000 }), 8192, HOST_THRESHOLDS.normal, 1) !== '', 'under 4 GB of RAM: low');
    t.check(
      lowReason(pc({ availableMb: 5000 }), 8192, HOST_THRESHOLDS.normal, 1) === '',
      '5 GB free on a 32 GB PC is fine (limit max(4 GB, 12 % = 3.9 GB))',
    );
    t.check(
      lowReason(pc({ totalMb: 65536, availableMb: 7000 }), 8192, HOST_THRESHOLDS.normal, 1) !== '',
      '12 % of 64 GB = 7.7 GB: 7 GB is low',
    );
    t.check(
      lowReason(pc({ commitAvailableMb: 6000 }), 8192, HOST_THRESHOLDS.normal, 1) !== '',
      'commit under 15 % of the limit: low',
    );
    t.check(
      lowReason(pc({ availableMb: 5000 }), 8192, HOST_THRESHOLDS.gentle, 1) !== '',
      'the gentle profile acts at 6 GB',
    );
    const first = watchdogStep(WATCHDOG_START, input(pc({ availableMb: 2000 }), 100000));
    t.check(first.send && first.changed && first.state.low, 'low: asks the sandbox at once');
    const second = watchdogStep(first.state, input(pc({ availableMb: 2000 }), 110000));
    t.check(!second.send, 'and not again within 30 s');
    t.check(
      watchdogStep(second.state, input(pc({ availableMb: 2000 }), 131000)).send,
      'but repeats every 30 s while it lasts',
    );
    let w = first.state;
    w = watchdogStep(w, input(pc({ availableMb: 4500 }), 140000)).state;
    t.check(w.low, 'just above the limit is not recovered yet (needs 1.25 times)');
    for (let i = 0; i < 3; i++) w = watchdogStep(w, input(pc({ availableMb: 12000 }), 150000 + i * 10000)).state;
    t.check(!w.low, 'recovered after 3 good samples');
    let cpu = WATCHDOG_START;
    let sent = false;
    for (let i = 0; i < 7; i++) {
      const s = watchdogStep(cpu, input(pc(), i * 10000, 97));
      cpu = s.state;
      sent = sent || s.send;
    }
    t.check(sent && cpu.low, 'CPU above 95 % for 60 s: asks the sandbox to slow down');
    t.check(!watchdogStep(WATCHDOG_START, input(pc(), 0, 97)).state.low, 'a short CPU peak is nothing');
    let disk = WATCHDOG_START;
    let diskSent = false;
    for (let i = 0; i < 5; i++) {
      const st = watchdogStep(disk, input(pc({ diskQueue: 40 }), i * 10000));
      disk = st.state;
      diskSent = diskSent || st.send;
    }
    t.check(diskSent && disk.low, 'a disk queue of 32 or more for 40 s: asks the sandbox to slow down');
    t.check(!watchdogStep(WATCHDOG_START, input(pc({ diskQueue: 40 }), 0)).state.low, 'a short disk peak is nothing');
    t.check(!disk.severe, 'a queue of 40 (1.25 times the limit) for 40 s is low but not yet severe');
    let double = WATCHDOG_START;
    let doubleSevere = false;
    for (let i = 0; i < 4; i++) {
      const st = watchdogStep(double, input(pc({ diskQueue: 70 }), i * 10000));
      double = st.state;
      doubleSevere = doubleSevere || (st.severe && st.send);
    }
    t.check(doubleSevere, 'a queue of twice the limit for 40 s is severe and sent at once');
    let long = WATCHDOG_START;
    let longReason = '';
    for (let i = 0; i < 13; i++) {
      const st = watchdogStep(long, input(pc({ diskQueue: 40 }), i * 10000));
      long = st.state;
      if (st.severe) longReason = st.reason;
    }
    t.check(
      longReason.includes('overloaded'),
      'the limit itself for three times as long is severe: "disks are overloaded"',
      longReason,
    );
    t.check(
      watchdogStep(long, input(pc({ diskQueue: 0 }), 200000)).state.low,
      'calm still needs the queue gone and the calm samples: one good sample is not recovery',
    );
    t.check(!watchdogStep(WATCHDOG_START, input(pc(), 0)).state.low, 'no disk counter: memory and CPU only');
    t.check(
      cpuPercentBetween(
        [{ times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } } as never],
        [{ times: { user: 90, nice: 0, sys: 0, idle: 10, irq: 0 } } as never],
      ) === 90,
      'CPU use from two readings',
    );
    t.check(
      GuestRequestSchema.safeParse({ kind: 'pressure', id: 'p1', reason: 'low', seconds: 90, createdAt: 'now' })
        .success &&
        !GuestRequestSchema.safeParse({ kind: 'pressure', id: 'p1', reason: 'x', seconds: 99999, createdAt: 'now' })
          .success &&
        !GuestRequestSchema.safeParse({ kind: 'pressure', id: '../x', reason: 'x', seconds: 30, createdAt: 'now' })
          .success &&
        !GuestRequestSchema.safeParse({
          kind: 'pressure',
          id: 'p1',
          reason: 'x',
          seconds: 30,
          createdAt: 'now',
          extra: 1,
        }).success,
      'the pressure request is validated (id, seconds, no extra fields)',
    );
    t.check(
      hostPressure(pc({ commitAvailableMb: 3000 }), 8192).low && !hostPressure(pc(), 8192).low,
      'hostPressure (launch-time helper)',
    );

    t.section('host memory reading and the page file warning');
    t.check(
      parseHostMemory(
        '{"totalMb":32766,"availableMb":23596,"commitLimitMb":49150,"commitAvailableMb":38910,"pageFile":"fixed","pageFileMaxMb":16384}',
      )?.pageFile === 'fixed' &&
        parseHostMemory('not json') === null &&
        parseHostMemory('{"totalMb":0}') === null &&
        parseHostMemory('{"totalMb":1,"availableMb":1,"commitLimitMb":1,"commitAvailableMb":1}')?.pageFile === 'auto',
      'memory-status output is parsed and checked',
    );
    t.check(pageFileRisk(pc(), 20000) === null, 'Windows manages the page file: no warning');
    const risk = pageFileRisk(pc({ pageFile: 'fixed', commitLimitMb: 40000, commitAvailableMb: 10000 }), 20000);
    t.check(
      risk !== null &&
        risk.text.includes('closes the sandbox instead of slowing it down') &&
        risk.text.includes('Automatically manage paging file size') &&
        risk.neededGb >= 1,
      'a fixed small page file: warns in plain words and names the size',
      JSON.stringify(risk),
    );
    t.check(
      pageFileRisk(pc({ pageFile: 'none', commitLimitMb: 32768, commitAvailableMb: 30000 }), 31000) !== null,
      'no page file at all warns too',
    );
    t.check(
      pageFileRisk(pc({ pageFile: 'fixed', commitLimitMb: 90000, commitAvailableMb: 80000 }), 20000) === null,
      'a fixed but large one is fine',
    );

    t.section('the crash report');
    const ev = (id: number, provider: string, at: string, process = ''): StopEvent => ({ id, provider, at, process });
    t.section('a sandbox that vanishes');
    const kindOf = (events: StopEvent[]): string => explainStop(events)?.kind ?? 'none';
    t.check(
      kindOf([
        ev(
          4101,
          'Display',
          '2026-11-02T21:31:00Z',
          'Display driver nvlddmkm stopped responding and has successfully recovered.',
        ),
      ]) === 'gpu' && explainStop([ev(4101, 'Display', '2026-11-02T21:31:00Z')])!.text.includes('graphics driver'),
      'Display 4101: the graphics driver reset (gpu)',
    );
    t.check(
      kindOf([
        ev(
          1001,
          'Windows Error Reporting',
          '2026-11-02T21:31:00Z',
          'Fault bucket 1, type 5' + ' Event Name: LiveKernelEvent' + ' P1: 141' + ' P2: ffff',
        ),
      ]) === 'gpu' &&
        kindOf([
          ev(1001, 'Windows Error Reporting', '2026-11-02T21:31:00Z', 'Event Name: LiveKernelEvent P1: 1a8 P2: 0'),
        ]) === 'gpu' &&
        kindOf([
          ev(1001, 'Windows Error Reporting', '2026-11-02T21:31:00Z', 'Event Name: LiveKernelEvent P1: 999 P2: 0'),
        ]) === 'none',
      'LiveKernelEvent 117, 141 and 1a8 are GPU resets; other codes are not a cause',
    );
    t.check(
      explainStop([ev(1000, 'Application Error', '2026-11-02T21:31:00Z', 'Faulting application name: vmwp.exe')])
        ?.kind === 'hyperv' &&
        kindOf([ev(1001, 'Windows Error Reporting', '2026-11-02T21:31:00Z', 'vmmemWindowsSandbox crashed')]) ===
          'hyperv' &&
        kindOf([ev(1000, 'Application Error', '2026-11-02T21:31:00Z', 'Faulting application name: notepad.exe')]) ===
          'none',
      'a crash report of vmwp.exe or vmmem is a cause; another program is not',
    );
    t.check(
      kindOf([ev(12010, 'Microsoft-Windows-Hyper-V-VmSwitch', '2026-11-02T21:31:00Z')]) === 'hyperv' &&
        kindOf([ev(40001, 'Microsoft-Windows-Hyper-V-Worker', '2026-11-02T21:31:00Z')]) === 'none' &&
        kindOf([ev(18590, 'Microsoft-Windows-Hyper-V-Worker', '2026-11-02T21:31:00Z', 'ErrorCode0: 0x50')]) ===
          'sandboxCrash',
      'Hyper-V worker, switch and compute errors are a cause; the sandbox crashing inside is still its own kind',
    );
    const started = '2026-11-02T20:45:00.000Z';
    const endMs = Date.parse('2026-11-02T21:32:00.000Z');
    const working = {
      at: '2026-11-02T21:31:50.000Z',
      uptimeS: 2800,
      ramFreePct: 60,
      commitPct: 30,
      step: 0,
      hostStep: 0,
      topProcesses: [],
      phase: 'working' as const,
    };
    t.check(
      vanishedCause(working, started, false, endMs)?.kind === 'vanished',
      'busy, fresh heartbeat, no word of leaving: vanished',
    );
    t.check(
      vanishedCause({ ...working, phase: 'ending' }, started, false, endMs) === null &&
        vanishedCause(working, started, true, endMs) === null &&
        vanishedCause(null, started, false, endMs) === null,
      'an orderly end, a stop on purpose, or no heartbeat is not a vanishing',
    );
    t.check(
      vanishedCause({ ...working, phase: 'ready' }, started, false, endMs) === null &&
        vanishedCause({ ...working, phase: 'ready', step: 2 }, started, false, endMs)?.kind === 'vanished',
      'an idle sandbox (window closed by hand) is on purpose; one that was slowing builds down is not',
    );
    t.check(
      vanishedCause({ ...working, at: '2026-11-02T21:20:00.000Z' }, started, false, endMs) === null &&
        vanishedCause({ ...working, at: '2026-11-01T21:31:50.000Z' }, started, false, endMs) === null,
      'a stale heartbeat, or one from an earlier run, says nothing about this end',
    );
    const gone = vanishedCause(working, started, false, endMs)!;
    const warning = stopWarning(
      { started, lastSeen: '2026-11-02T21:31:30.000Z', keepAwake: false, ended: { at: gone.at, cause: gone } },
      () => null,
    );
    t.check(
      (warning ?? '').includes('ended suddenly') && (warning ?? '').includes('vGPU'),
      'the next launch warns about a vanished sandbox, and says what usually causes it',
    );
    t.check(
      bugcheckCode('BugcheckCode 209') === '0xD1' && bugcheckCode('BugcheckCode 0') === null,
      'Kernel-Power 41 stop code',
    );
    const cause = explainStop([ev(41, 'Microsoft-Windows-Kernel-Power', '2026-10-15T20:53:47Z', 'BugcheckCode 0')]);
    t.check(cause?.kind === 'crash' && cause.text.includes('freeze'), 'no stop code: a freeze, crash or power cut');
    t.check(
      explainStop([
        ev(41, 'Microsoft-Windows-Kernel-Power', '2026-10-15T20:53:47Z', 'BugcheckCode 209'),
      ])?.text.includes('0xD1') === true,
      'with a stop code: a blue screen',
    );
    t.check(
      freezeLine(cause!, '2026-10-15T19:40:57Z')?.includes('73 minutes later') === true &&
        freezeLine(cause!, '2026-10-15T20:53:00Z') === null,
      'a long gap says the PC stopped responding; a short one says nothing',
    );
    const events = [
      ev(2004, 'Microsoft-Windows-Resource-Exhaustion-Detector', '2026-10-15T19:41:00Z', 'low virtual memory'),
      ev(41, 'Microsoft-Windows-Kernel-Power', '2026-10-15T20:53:47Z', 'BugcheckCode 0'),
      ev(19, 'Microsoft-Windows-WHEA-Logger', '2026-10-15T19:41:10Z', 'corrected hardware error'),
      ev(1000, 'Application Error', '2026-10-15T19:41:12Z', 'vmwp.exe crashed'),
    ];
    const meaning = findingLines(events).join('\n');
    t.check(
      meaning.includes('memory ran out') &&
        meaning.includes('froze, lost power') &&
        meaning.includes('hardware error') &&
        meaning.includes('vmwp.exe'),
      'what each finding usually means, in plain words',
      meaning,
    );
    t.check(
      findingLines([ev(1000, 'Application Error', '2026-10-15T19:41:12Z', 'Faulting application name: vmwp.exe')])
        .join('\n')
        .includes('not a program inside the sandbox running out of memory'),
      'a crash of vmwp.exe is named as a fault in Windows or a driver, not memory',
    );
    t.check(
      memoryWasFineLine(
        'x\n2026-11-08T15:30:05.411Z | RAM free/total MB 42325/63170 | commit free/limit MB 52051/75458 | page file auto\n',
      )?.includes('still had 41 GB of RAM and 50 GB') === true &&
        memoryWasFineLine('2026-10-15T19:40:50Z | RAM free/total MB 900/32768 | commit free/limit MB 9000/40000') ===
          null &&
        memoryWasFineLine('') === null,
      'the report says when this PC still had plenty of memory, and says nothing when it was low',
    );
    const dumps = path.join(t.at('crash-dumps'), 'Minidump');
    fs.mkdirSync(dumps, { recursive: true });
    fs.writeFileSync(path.join(dumps, '101526-1.dmp'), 'x');
    t.check(
      findDumps([dumps], new Date(Date.now() - 3600000)).length === 1 &&
        findDumps([dumps], new Date(Date.now() + 3600000)).length === 0 &&
        findDumps([path.join(dumps, 'none')], new Date(0)).length === 0,
      'dumps: names and times only, newer than the start, a missing folder is fine',
    );
    const report = crashReportText(
      cause!,
      [...events, events[0]],
      'time | RAM\n19:40:45 | 9400/27600',
      '2026-10-15T19:40:57Z',
      {
        hostMemoryLog: '2026-10-15T19:40:50Z | RAM free/total MB 900/32768',
        dumps: [{ name: 'C:\\Windows\\Minidump\\a.dmp', at: '2026-10-15T20:54:00Z' }],
        vgpu: true,
      },
    );
    t.check(
      report.includes('stopped responding') &&
        report.includes('What that usually means') &&
        report.includes('RAM free/total MB 900/32768') &&
        report.includes('a.dmp') &&
        report.includes('vGPU was on') &&
        report.split('Resource-Exhaustion-Detector 2004').length === 3,
      "the report has the freeze, the meanings, this PC's memory, dumps and vGPU; a repeated event is shown once",
      report,
    );

    t.section('when claude-mem is saved');
    {
      const MIN = 60 * 1000;
      const idle = { saved: 'a', seen: 'a', savedAt: 0 };
      t.check(!shouldSave(idle, 'a', 99 * MIN, false), 'nothing changed since the save: not saved, however old');
      t.check(
        !shouldSave({ ...idle, seen: 'a' }, 'b', 2 * MIN, false),
        'changed for the first time: not saved yet (the writer may still be busy)',
      );
      t.check(shouldSave({ ...idle, seen: 'b' }, 'b', 4 * MIN, false), 'the same changed print twice: quiet, saved');
      t.check(
        !shouldSave({ ...idle, seen: 'b' }, 'c', MAX_UNSAVED_MS - MIN, false) &&
          shouldSave({ ...idle, seen: 'b' }, 'c', MAX_UNSAVED_MS, false),
        'changing at every look: saved when the last save is 10 minutes old',
      );
      t.check(shouldSave({ ...idle, seen: 'b' }, 'c', MIN, true), 'forced (session end, shutdown): saved at once');
      t.check(!shouldSave(idle, 'a', MIN, true), 'forced but unchanged since the save: not saved');
      t.check(
        !shouldSave({ saved: null, seen: null, savedAt: 0 }, 'x', MIN, false) &&
          shouldSave({ saved: null, seen: null, savedAt: 0 }, 'x', MIN, true),
        'never saved: the first look waits, a forced save goes',
      );
    }

    t.section('robocopy mirrors but leaves excluded files alone');
    if (!isWin) t.check(true, 'skipped: robocopy is Windows only');
    else {
      const source = t.at('mirror-exclude', 'source');
      const target = t.at('mirror-exclude', 'target');
      fs.mkdirSync(path.join(source, 'sub'), { recursive: true });
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(source, 'keep.txt'), 'new');
      fs.writeFileSync(path.join(source, 'sub', 'inner.txt'), 'inner');
      fs.writeFileSync(path.join(source, 'skip.db'), 'source database');
      fs.writeFileSync(path.join(target, 'extra.txt'), 'old');
      fs.writeFileSync(path.join(target, 'extra.db'), 'kept database');
      await robocopyAsync(source, target, { mirror: true, exclude: ['*.db'], threads: 2 });
      t.check(
        !fs.existsSync(path.join(target, 'extra.txt')) &&
          fs.readFileSync(path.join(target, 'extra.db'), 'utf8') === 'kept database' &&
          !fs.existsSync(path.join(target, 'skip.db')) &&
          fs.readFileSync(path.join(target, 'sub', 'inner.txt'), 'utf8') === 'inner',
        'a mirror purges extra.txt, keeps the excluded extra.db and does not copy skip.db',
      );
    }

    t.section('the C# helpers compile (C# 5, the csc that ships with Windows)');
    if (!isWin || !fs.existsSync(SYSTEM.csc())) {
      t.check(true, 'skipped: no Windows csc on this machine');
      return;
    }
    const out = t.at('heavy-csc');
    fs.mkdirSync(out, { recursive: true });
    const build = (name: string, files: string[], target = 'exe'): string => {
      const exe = path.join(out, name + '.exe');
      const r = spawnSync(SYSTEM.csc(), ['/nologo', '/target:' + target, '/out:' + exe, ...files], {
        encoding: 'utf8',
        windowsHide: true,
      });
      t.check(r.status === 0, name + ' compiles', r.stdout);
      return exe;
    };
    const sandboxCs = (n: string): string => path.join(t.packageRoot, 'sandbox', 'csharp', n);
    build('ptyhost', [sandboxCs('PtyHost.cs')]);
    build(
      'clipboardwatch',
      [sandboxCs('ClipboardText.cs'), sandboxCs('ClipboardEvents.cs'), sandboxCs('ClipboardWatch.cs')],
      'library',
    );
    const clipboardBridge = build('clipboardbridge', [
      sandboxCs('ClipboardBridge.cs'),
      sandboxCs('ClipboardText.cs'),
      sandboxCs('ClipboardWatch.cs'),
      sandboxCs('ClipboardEvents.cs'),
    ]);
    const memgov = build('memgov', [sandboxCs('MemGov.cs')]);
    const tools = build('HostTools', hostToolsSources(t.packageRoot));
    const status = spawnSync(tools, ['memory-status'], { encoding: 'utf8', windowsHide: true });
    const parsed = parseHostMemory(status.stdout);
    t.check(
      parsed !== null && parsed.commitLimitMb >= parsed.totalMb,
      'HostTools memory-status answers with valid JSON',
      status.stdout,
    );
    const bridgeUsage = spawnSync(clipboardBridge, [], { encoding: 'utf8', windowsHide: true });
    t.check(bridgeUsage.status === 2, 'clipboardbridge without a command is a usage error');
    const hostBridge = spawnSync(tools, ['clipboard-bridge', '--max-bytes', '1024'], {
      encoding: 'utf8',
      windowsHide: true,
      input: '',
      timeout: 5000,
    });
    t.check(
      /^fg [01]$/.test((hostBridge.stdout ?? '').split(/\r?\n/)[0] ?? '') && hostBridge.status === 0,
      'HostTools clipboard-bridge prints the window state first and leaves its message loop when its input closes (within 5 s)',
      hostBridge.stdout,
    );
    const hostBridgeUsage = spawnSync(tools, ['clipboard-bridge'], { encoding: 'utf8', windowsHide: true });
    t.check(hostBridgeUsage.status === 2, 'HostTools clipboard-bridge without --max-bytes is a usage error');
    const usage = spawnSync(memgov, [], { encoding: 'utf8', windowsHide: true });
    t.check(usage.status === 2, 'memgov without a command is a usage error (it starts nothing)');
    const served = spawnSync(memgov, ['serve', '--interval', '1'], {
      encoding: 'utf8',
      windowsHide: true,
      input: '',
      timeout: 15000,
    });
    const firstLine = (served.stdout ?? '').split(/\r?\n/)[0] ?? '';
    let sampleOk = false;
    try {
      // In a sandbox started by 1.10 or later the real agents job exists, so the list may hold its processes.
      const parsedSample = JSON.parse(firstLine) as { procs: { pid?: unknown; name?: unknown }[]; ramTotalMb: number };
      sampleOk =
        Array.isArray(parsedSample.procs) &&
        parsedSample.procs.every((p) => typeof p.pid === 'number' && typeof p.name === 'string') &&
        parsedSample.ramTotalMb > 0;
    } catch {
      // Not JSON: the check below fails.
    }
    t.check(
      sampleOk && served.status === 0,
      'memgov serve prints a well-formed sample and ends when its input closes',
      firstLine,
    );
    t.check(
      !(served.stdout ?? '').split(/\r?\n/).some((l) => l.includes('"event":"gate"')),
      'a memgov started without --gate never takes the job port (no gate events)',
    );
    for (const script of ['memory-status.ps1', 'stop-events.ps1']) {
      const text = fs.readFileSync(path.join(t.packageRoot, 'native', 'scripts', script), 'utf8');
      t.check(text.startsWith('#Requires -Version 5.1'), script + ' says its PowerShell version');
    }
  },
};
