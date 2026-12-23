// Heavy load must slow builds down, not close the sandbox: memory sizing with the PC's commit, the agents' memory
// limit, the guest governor (thresholds, hysteresis, which programs), the host watchdog, the crash report and the C#
// helpers behind them.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULTS } from '../core/config/index.js';
import { cpuPercentBetween } from '../shared/cpu.js';
import { isWin } from '../core/util/index.js';
import { robocopyAsync } from '../guest/runtime/process.js';
import { MAX_UNSAVED_MS, shouldSave } from '../guest/setup/save-schedule.js';
import { hostToolsSources } from '../host/native.js';
import { SYSTEM } from '../shared/system.js';
import { GuestRequestSchema, PressureStatusSchema } from '../shared/channel/index.js';
import {
  BACKSTOP_HEADROOM_PERCENT,
  BACKSTOP_MIN_HEADROOM_MB,
  EDGE,
  edgeLevel,
  pageFileGrowth,
  HOST_THRESHOLDS,
  usableCpus,
  cargoLinkerVar,
  pickGrowing,
  backstopLimitMb,
  memoryProtectionWarning,
  MEMORY_PROTECTION_OFF,
} from '../shared/memory/index.js';
import { HeartbeatSchema, RunDir } from '../shared/channel/index.js';
import { helperAnswer } from '../cli/services/index.js';
import { heartbeatLine, lastBeatAge, lastEndOf, vanishedCause, stopWarning, type Life } from '../host/life/index.js';
import {
  cappedMemoryMb,
  decideMemory,
  isStartMemoryFailure,
  refusalIn,
  refusalVerdict,
  vmAliveIn,
  learn,
  learnRefusal,
  measuredFreeMb,
  nextRetryMb,
  parseLaunchMemory,
  closedRecently,
  awaitWithNotice,
  startSizeMb,
  vgpuCappedMb,
  type LaunchMemory,
  type SizeRatios,
  memoryNote,
  residentCapMb,
  residentNote,
  resolveMemoryMb,
} from '../host/launch/index.js';
import { vgpuWarning } from '../host/launch/risk-notes.js';
import { judgeSandbox, type SandboxFacts } from '../host/health/index.js';
import { cleanUpLeftovers, cleanupQuestion, killArgs, type CleanupDeps } from '../host/sandbox/index.js';
import { parseTasklist } from '../host/sharing/index.js';
import {
  bugcheckCode,
  explainStop,
  findDumps,
  findingLines,
  freezeLine,
  hostPressure,
  lowReason,
  memoryWasFineLine,
  didNotStart,
  relatedEvents,
  trustedLastSeen,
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
  runsEntries: ['src/guest/entries/main.ts'],
  covers: ['sandbox/boot/**', 'sandbox/scripts/**', 'sandbox/csharp/MemGov.cs'],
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
        residentCapMb({ ...MB_SANDBOX, vGpu: false }, 65536) === 57344,
      'what this PC can keep in RAM for the sandbox: its RAM minus max(reserve, 12.5 %), 4 GB more with vGPU',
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

    t.section('vGPU start: sized from free memory, retried smaller, remembered');
    t.check(
      vgpuCappedMb(46000, 48 * 1024) <= 43008 &&
        vgpuCappedMb(8192, 5000) === 4096 &&
        vgpuCappedMb(8192, 64 * 1024) === 8192,
      'the owner PC (63170 MB, 48 GB free, maxMemoryMb 46000, vGPU) asks for at most 43008; never below 4 GB nor above the ask',
    );
    t.check(
      decideMemory({ ...MB_SANDBOX, vGpu: false, maxMemoryMb: 46000 }, 49152, 63170, null).mb === 45056,
      'without vGPU the size is 1.38.0 sizing: free memory does not change it',
    );
    const startEv = (
      id: number,
      process: string,
      provider = 'Microsoft-Windows-Hyper-V-Worker',
    ): { at: string; id: number; provider: string; process: string } => ({
      at: '2026-12-21T10:00:00Z',
      id,
      provider,
      process,
    });
    t.check(
      isStartMemoryFailure([startEv(3275, 'unable to restore direct map allocation')]) &&
        isStartMemoryFailure([startEv(3122, 'Not enough memory in the system to start the virtual machine')]) &&
        isStartMemoryFailure([
          startEv(12050, 'failed to restore'),
          startEv(3275, 'unable to restore direct map allocation'),
        ]) &&
        !isStartMemoryFailure([startEv(12050, 'failed to restore')]) &&
        !isStartMemoryFailure([
          startEv(12080, 'Virtual SMB Device failed to restore'),
          startEv(12050, 'failed to restore'),
        ]) &&
        isStartMemoryFailure([startEv(3275, 'Zuordnung nicht möglich')]) &&
        !isStartMemoryFailure([startEv(3275, 'x', 'Microsoft-Windows-Hyper-V-VmSwitch')]) &&
        !isStartMemoryFailure([startEv(3122, 'Not enough memory in the system', 'Microsoft-Windows-Kernel-Power')]),
      'a refusal is 3275 (direct map) or 3122; 12050 and 12080 alone are other faults and never retry the memory',
    );
    const tasks = (image: string): string => '"' + image + '","4","Services","0","1,024 K"\r\n';
    t.check(
      refusalVerdict('some-vm', false, 12_000) === 'memory-failed' &&
        refusalVerdict('some-vm', true, 60_000) === null &&
        refusalVerdict('some-vm', null, 60_000) === null &&
        refusalVerdict('some-vm', false, 3_000) === null &&
        refusalVerdict('none', false, 60_000) === null &&
        refusalVerdict('sandbox', true, 3_000) === 'memory-failed' &&
        vmAliveIn(tasks('vmmemWindowsSandbox')) === true &&
        vmAliveIn(tasks('vmmemSandbox')) === true &&
        vmAliveIn(tasks('vmmemWSL')) === false &&
        vmAliveIn('') === null,
      'a refusal of some VM counts only when no sandbox VM is left; one that names a sandbox start always counts',
    );
    // The events of the owner's refused start of 2026-12-21, and other VMs that must not end a healthy sandbox.
    const ours = '49978a59-b683-47c6-a85c-094252264e39';
    const other = '3316fde6-fa85-49f3-b33c-10c26ff1e5e1';
    t.check(
      refusalIn([
        startEv(12050, "'" + ours + "' failed to restore."),
        startEv(3122, 'Not enough memory in the system to start the virtual machine ' + ours),
        startEv(12080, "'" + ours + "' Virtual SMB Device: Failed to restore (0x8007000E)."),
        startEv(3275, "'" + ours + "' is unable to restore direct map allocation"),
      ]) === 'sandbox' &&
        refusalIn([startEv(3122, 'VM ' + other), startEv(12080, 'VM ' + ours)]) === 'some-vm' &&
        refusalIn([startEv(3122, 'no id'), startEv(12080, 'no id')]) === 'some-vm' &&
        refusalIn([startEv(12080, 'VM ' + ours)]) === 'none',
      'a sandbox start was refused when the same VM lost its memory and its shared folders',
    );
    // Retries shrink by about 8 % (1 GB at least), always converge to the 4 GB floor, and stop with the time budget.
    const walk = [45056];
    for (let next = nextRetryMb(walk[0] ?? 0, 0); next !== null; next = nextRetryMb(walk[walk.length - 1] ?? 0, 0))
      walk.push(next);
    t.check(
      walk[1] === 40 * 1024 &&
        walk[walk.length - 1] === 4096 &&
        walk.every((mb, i) => i === 0 || mb <= (walk[i - 1] ?? 0) - 1024) &&
        walk.length < 40 &&
        nextRetryMb(5000, 0) === 4096 &&
        nextRetryMb(4096, 0) === null &&
        nextRetryMb(43008, 5 * 60 * 1000) === null,
      'retries are about 8 % smaller each, reach the 4 GB floor, and stop when the time budget is used up',
      JSON.stringify(walk),
    );
    const day = 24 * 3600 * 1000;
    const free = 48 * 1024;
    const ok = (ratio: number, okAt = 1000): SizeRatios => ({ ok: ratio, okAt, refused: null, refusedAt: 0 });
    // After a launch that worked, the next one is 3 % of the free memory bigger, never at or above a refusal.
    const afterOk = ok(0.8);
    const afterOkRefused: SizeRatios = { ok: 0.8, okAt: 2000, refused: 0.82, refusedAt: 1000 };
    // A refusal after the last success: the working ratio again, no probing until something worked after it.
    const afterRefusal: SizeRatios = { ok: 0.8, okAt: 1000, refused: 0.9, refusedAt: 2000 };
    const reserve = 4096;
    t.equal(
      [
        startSizeMb(65536, free, afterOk, 2000, reserve),
        startSizeMb(65536, free, afterOkRefused, 2000, reserve),
        startSizeMb(65536, free, afterRefusal, 3000, reserve),
        startSizeMb(65536, free, afterRefusal, 2000 + 4 * day, reserve),
        startSizeMb(40000, free, afterOk, 2000, reserve),
        startSizeMb(65536, free, null, 2000, reserve),
        startSizeMb(65536, free, { ok: null, okAt: 0, refused: 0.9, refusedAt: 2000 }, 3000, reserve),
      ],
      [
        Math.floor((free * 0.83) / 1024) * 1024,
        Math.floor((free * (0.82 - 0.002)) / 1024) * 1024,
        Math.floor((free * 0.8) / 1024) * 1024,
        Math.floor((free * 0.83) / 1024) * 1024,
        39 * 1024,
        vgpuCappedMb(65536, free),
        Math.floor((free * 0.9 * 0.92) / 1024) * 1024,
      ],
      'ratio of the measured free memory: probe +3 % after a success, never above a refusal; the working ratio after a refusal; a refusal is forgotten after 3 days; never above the ask',
    );
    // However high the learned ratio climbs, a size never takes the vGPU's own reserve of this PC's free memory.
    const highest: SizeRatios = { ok: 1, okAt: 2000, refused: null, refusedAt: 0 };
    t.check(
      [highest, afterOk, ok(0.97)].every((r) => startSizeMb(65536, free, r, 2000, reserve) <= free - reserve) &&
        startSizeMb(65536, 5000, highest, 2000, reserve) === 4096 &&
        learn(null, free, 60 * 1024, null, 1).ok === 1,
      'the probe can never pass free memory minus the vGPU reserve, nor the 4 GB floor; a ratio is never above 1',
    );
    // The measured PC (63170 MB, 48 GB free, maxMemoryMb 46000, vGPU): the first start is what master asks for
    // (free - 6 GB = 42 GB), not less: sandbox.reserveHostMb is already out of the ask and is not taken off again.
    t.check(
      startSizeMb(46000, 48 * 1024, null, 2000, reserve) === 43008 &&
        startSizeMb(46000, 48 * 1024, null, 2000, reserve) === vgpuCappedMb(46000, 48 * 1024),
      'the first start on the measured PC is 42 GB, the same as before',
    );
    // L2: a start that was small because of the ask never lowers the working ratio.
    t.check(
      learn(ok(0.9), 50 * 1024, 30 * 1024, null, 3000).ok === 0.9 &&
        Math.abs((learn(ok(0.6), 50 * 1024, 40 * 1024, null, 3000).ok ?? 0) - 0.8) < 1e-9 &&
        Math.abs((learn(ok(0.9), 50 * 1024, 40 * 1024, 44 * 1024, 3000).ok ?? 0) - 0.8) < 1e-9,
      'a start capped by the ask keeps the working ratio; a start after a refusal sets it',
    );
    // Learning: a start after refusals keeps the working and the smallest refused ratio; refusals alone keep it.
    const learned = learn(null, free, 40 * 1024, 44 * 1024, 5000);
    const refusedOnly = learnRefusal(learned, free, 38 * 1024, 6000);
    t.check(
      learned.ok !== null &&
        Math.abs(learned.ok - 40 / 48) < 1e-9 &&
        learned.refused !== null &&
        Math.abs(learned.refused - 44 / 48) < 1e-9 &&
        refusedOnly.ok === learned.ok &&
        refusedOnly.refusedAt === 6000 &&
        learn(learned, free, 41 * 1024, null, 7000).refused === learned.refused,
      'a start remembers the size that worked and the refused one; a launch without a refusal keeps the old refusal',
    );
    // The free memory comes from Windows' own counters, else from os.freemem().
    const reading: LaunchMemory = {
      freeZeroMb: 1000,
      standbyMb: 40000,
      availableMb: 41000,
      vmRunning: false,
      waitedMs: 0,
      top: [],
    };
    t.check(
      measuredFreeMb(reading, 12345) === 41000 &&
        measuredFreeMb(null, 12345) === 12345 &&
        parseLaunchMemory('not json') === null &&
        parseLaunchMemory('{"freeZeroMb":1,"standbyMb":2,"availableMb":0,"vmRunning":false}') === null &&
        parseLaunchMemory('{"freeZeroMb":1,"standbyMb":2,"availableMb":3,"vmRunning":true,"top":"x"}')?.top.length ===
          0,
      'an unreadable or nonsense answer falls back to os.freemem()',
    );
    // The wait for a closing sandbox's VM happens only when the last sandbox ended under 2 minutes ago.
    const nowMs = Date.parse('2026-12-21T12:00:00Z');
    t.check(
      closedRecently({ lastSeen: '2026-12-21T11:00:00Z', ended: { at: '2026-12-21T11:59:00Z' } }, nowMs) &&
        !closedRecently({ lastSeen: '2026-12-21T11:00:00Z', ended: { at: '2026-12-21T11:50:00Z' } }, nowMs) &&
        closedRecently({ lastSeen: '2026-12-21T11:59:30Z' }, nowMs) &&
        !closedRecently(null, nowMs) &&
        !closedRecently({ lastSeen: 'nonsense' }, nowMs),
      'a sandbox that closed under 2 minutes ago is waited for; an older or unknown end is not',
    );
    let notices = 0;
    const fast = await awaitWithNotice(Promise.resolve(7), () => notices++, 50);
    const slowValue = await awaitWithNotice(
      new Promise<number>((r) => setTimeout(() => r(8), 120)),
      () => notices++,
      20,
    );
    t.check(
      fast === 7 && slowValue === 8 && notices === 1,
      'the waiting line is shown only when the reading takes longer than the delay',
    );

    t.section("the agents' job backstop");
    const gen = await f.launch({}, { args: ['--version'] });
    const session = JSON.parse(fs.readFileSync(gen.sessionPath, 'utf8')) as Record<string, unknown>;
    t.check(
      session.agentBackstop === 'auto' && session.agentMemoryLimitMb === undefined && session.pressureResponse === true,
      'session.json carries the backstop setting (no limit from RAM any more), and the governor switch',
      JSON.stringify(session.agentBackstop),
    );
    const vgpuConfig = f.makeConfig();
    vgpuConfig.sandbox.vGpu = true;
    vgpuConfig.sandbox.cpuLimit = 80;
    const gentle = await f.launch({}, { args: ['--version'], config: vgpuConfig });
    const gs = JSON.parse(fs.readFileSync(gentle.sessionPath, 'utf8')) as Record<string, unknown>;
    t.check(
      gs.loadProfile === undefined && gs.cpuLimitPercent === 80,
      'vGPU on: the CPU cap is the setting (80), not 15 points lower',
      JSON.stringify([gs.loadProfile, gs.cpuLimitPercent]),
    );
    t.check(vgpuWarning('your settings').includes('can freeze the whole PC'), 'the vGPU texts');

    t.section('the processors programs see');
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

    t.section('the governor: builds run at full speed, only the very edge changes anything');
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
    const calm = decide(INITIAL_STATE, sample(50, 50, procs), 1000);
    t.check(
      calm.state.level === 'ok' && calm.level === 'ok' && calm.actions.length === 0,
      '50 % free: nothing happens',
    );
    // The guarantee: 60 compilers and 85 % commit (15 % free) is a normal heavy build: nothing happens.
    const sixty = Array.from({ length: 60 }, (_, i) => proc(100 + i, i % 5 === 0 ? 'link.exe' : 'cl.exe', 300));
    const heavy = decide(INITIAL_STATE, sample(5, 85, [...sixty, proc(3, 'claude.exe', 900)]), 1000);
    t.check(
      heavy.level === 'ok' && heavy.actions.length === 0,
      'normal heavy load (60 compilers, 85 % commit, little free RAM): no hold, no priority change, no CPU cap',
      JSON.stringify(heavy.actions.slice(0, 2)),
    );
    // Edge rule levels (free commit): f = 100 - commit.
    t.check(edgeLevel(50, 'ok', 0) === 'ok', 'edge: 50 % free is ok');
    t.check(
      edgeLevel(7, 'ok', 2) === 'ok' && edgeLevel(7, 'ok', 3) === 'hint',
      'edge: 7 % free is the hint only after 3 samples in a row',
    );
    t.check(
      edgeLevel(11, 'hint', 0) === 'hint' && edgeLevel(13, 'hint', 0) === 'ok',
      'edge: the hint ends above 12 % free',
    );
    t.check(
      edgeLevel(2.9, 'ok', 0) === 'hold' && edgeLevel(5, 'hold', 0) === 'hold' && edgeLevel(6, 'hold', 0) === 'hint',
      'edge: the hold starts under 3 %, stays under 6 %, then falls back to the hint',
    );
    t.check(
      EDGE.growBelow === 12 &&
        EDGE.growStepMb === 4096 &&
        EDGE.growEveryMs === 20000 &&
        EDGE.keepDiskFreeMb === 10240 &&
        EDGE.hintBelow === 8 &&
        EDGE.hintClearAbove === 12 &&
        EDGE.hintSamples === 3 &&
        EDGE.holdBelow === 3 &&
        EDGE.holdUntil === 6 &&
        EDGE.releaseMs === 2000,
      'the edge numbers are the plan: grow < 12 %, hint < 8 % (3 samples), hold < 3 % until 6 %',
    );
    // The hint: 3 samples under 8 % free commit.
    let hs = INITIAL_STATE;
    const hintLevels: string[] = [];
    for (let i = 0; i < 4; i++) {
      const d = decide(hs, sample(50, 93, procs), i * 2000);
      hs = d.state;
      hintLevels.push(d.level);
    }
    t.check(hintLevels.join() === 'ok,ok,hint,hint', 'the hint comes on the third low sample: ' + hintLevels.join());
    const hinted = decide({ ...INITIAL_STATE, lowSamples: 2 }, sample(50, 93, procs), 1000);
    t.check(
      hinted.level === 'hint' &&
        of(hinted, 'priority').every((a) => a.kind === 'priority' && a.to === 'below') &&
        pids(of(hinted, 'priority')) === '1,2,4' &&
        pids(of(hinted, 'memory')) === '1,2,4' &&
        of(hinted, 'hold').length === 0,
      'the hint: build programs get below-normal CPU and low memory priority; nothing waits, the agent is untouched',
    );
    // The hold: exactly one, the biggest growing build program.
    const growingProcs = [
      proc(1, 'rustc.exe', 2800),
      proc(2, 'rustc.exe', 3900),
      proc(3, 'claude.exe', 9000),
      proc(4, 'link.exe', 500),
    ];
    const before = decide(INITIAL_STATE, sample(50, 50, [proc(1, 'rustc.exe', 2000), proc(2, 'rustc.exe', 3000)]), 0);
    const holdNow = decide({ ...before.state, level: 'hint', lowSamples: 5 }, sample(50, 98, growingProcs), 2000);
    t.check(
      holdNow.level === 'hold' && of(holdNow, 'hold').length === 1 && pids(of(holdNow, 'hold')) === '2',
      'at 2 % free commit exactly one program is held: the biggest growing one (not the agent)',
      JSON.stringify(of(holdNow, 'hold')),
    );
    const holdAgain = decide(holdNow.state, sample(50, 97.5, growingProcs), 4000);
    t.check(of(holdAgain, 'hold').length === 0 && holdAgain.state.holdPid === 2, 'the same one stays held, no second');
    const everything = [hinted, holdNow, holdAgain].flatMap((d) => d.actions);
    t.check(
      everything.every((a) => !('pid' in a) || a.pid !== 3),
      'the agent is never slowed or held',
    );
    // The way back.
    const back = decide(
      { ...INITIAL_STATE, level: 'hint', lowered: { 1: 'below' }, memLow: [1], ioLowered: { 1: 'low' } },
      sample(40, 60, [proc(1, 'rustc.exe', 2800, 'below')]),
      9000,
    );
    t.check(
      back.level === 'ok' &&
        of(back, 'priority').some((a) => a.kind === 'priority' && a.to === 'normal') &&
        of(back, 'memory').some((a) => a.kind === 'memory' && !a.low),
      'when memory is back the builds get their normal priorities back',
    );
    const hostAsked = decide({ ...INITIAL_STATE, hostUntil: 5000, hostLevel: 'hold' }, sample(60, 40, procs), 1000);
    t.check(
      hostAsked.level === 'hold' && hostAsked.state.level === 'ok',
      'the PC nearly out of memory asks for the hold while it lasts; commit itself stays ok',
    );
    const hostDisk = decide({ ...INITIAL_STATE, hostUntil: 5000, hostLevel: 'hint' }, sample(60, 40, procs), 1000);
    t.check(
      hostDisk.level === 'hint' && of(hostDisk, 'hold').length === 0 && of(hostDisk, 'priority').length === 3,
      'busy PC disks ask for the priority hint only',
    );

    t.section('the paging file grows like a system-managed one');
    const grow = (over: Partial<Parameters<typeof pageFileGrowth>[0]> = {}): number | null =>
      pageFileGrowth({
        freeCommitPercent: 11,
        pageFileMb: 8192,
        ramMb: 51200,
        diskFreeMb: 30 * GB,
        lastGrowAt: 0,
        now: 100000,
        ...over,
      });
    t.check(grow() === 12288, 'at 11 % free commit 8192 MB grows to 12288 MB');
    t.check(grow({ freeCommitPercent: 13 }) === null, 'at 13 % free commit it does not grow');
    t.check(
      grow({ diskFreeMb: 13 * GB }) === null && grow({ diskFreeMb: 14.5 * GB }) === 12288,
      'it does not grow when C: would drop under 10 GB free',
    );
    t.check(
      grow({ pageFileMb: 50000, ramMb: 51200 }) === 51200 && grow({ pageFileMb: 51200, ramMb: 51200 }) === null,
      'it never grows past the RAM size',
    );
    t.check(grow({ lastGrowAt: 90000 }) === null && grow({ lastGrowAt: 80000 }) === 12288, 'at most once per 20 s');
    {
      const grown: number[] = [];
      let gclock = 0;
      const gcore = new GovernorCore({
        port: { setPriority: () => undefined, setMemoryPriority: () => undefined, setIoPriority: () => undefined },
        now: () => gclock,
        logLine: () => undefined,
        saveStatus: () => undefined,
        warn: () => undefined,
        diskFreeMb: () => Promise.resolve(30 * GB),
        growPageFile: (mb) => {
          grown.push(mb);
          return Promise.resolve(mb);
        },
      });
      const lowCommit: MemSample = {
        ramTotalMb: 20000,
        ramAvailMb: 5000,
        commitLimitMb: 28192,
        commitAvailMb: 2800,
        procs: [],
      };
      gclock = 100000;
      gcore.onSample(lowCommit);
      await new Promise((r) => setTimeout(r, 20));
      gclock = 105000;
      gcore.onSample(lowCommit);
      await new Promise((r) => setTimeout(r, 20));
      t.check(grown.join() === '12288', 'the governor asks for one growth, then waits 20 s', grown.join());
    }

    t.section('I/O priority and linkers');
    const ioOf = (d: { actions: readonly Action[] }): string[] =>
      d.actions.flatMap((a) => (a.kind === 'io' ? [a.pid + ' ' + a.to] : []));
    t.check(
      ioOf(hinted).join() === '1 low,2 low,4 low',
      'at the hint compilers and linkers get low I/O (the agent does not)',
      ioOf(hinted).join(),
    );
    t.check(ioOf(back).join() === '1 normal', 'released compilers get normal I/O again', ioOf(back).join());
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

    t.section('where Rust builds, the heartbeat and how the last sandbox ended');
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

    const beating = t.at('beating');
    const beatFile = new RunDir(beating).heartbeatFile;
    const beatAt = Date.parse('2026-11-02T21:00:00.000Z');
    const noBeat = lastBeatAge(beating, null, beatAt);
    t.writeJson(beatFile, beat);
    fs.utimesSync(beatFile, beatAt / 1000, beatAt / 1000);
    const minutes = (n: number): number => n * 60000;
    t.equal(
      [
        noBeat,
        lastBeatAge(beating, beatAt - minutes(5), beatAt + 9000),
        lastBeatAge(beating, beatAt - minutes(5), beatAt + minutes(4)),
        lastBeatAge(beating, beatAt + minutes(1), beatAt + minutes(2)),
        lastBeatAge(beating, null, beatAt - minutes(5)),
      ],
      [null, 9000, minutes(4), null, null],
      "the helper's last beat: its age, and none from an earlier sandbox or from the future",
    );
    t.equal(
      [helperAnswer(9000, 2), helperAnswer(minutes(4), 2), helperAnswer(null, 0)],
      ['pong (2 session(s) running)', 'no answer (last heartbeat 4 min ago)', 'no answer (no heartbeat yet)'],
      'an old heartbeat never counts as an answer: its age is shown',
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
      setMemoryPriority: (pid, low) => calls.push('mem ' + pid + ' ' + (low ? 'low' : 'normal')),
      setIoPriority: (pid, to) => calls.push('io ' + pid + ' ' + to),
    };
    const logs: string[] = [];
    const statuses: unknown[] = [];
    let clock = 0;
    const core = new GovernorCore({
      port,
      now: () => clock,
      logLine: (l) => logs.push(l),
      saveStatus: (s) => statuses.push(s),
      warn: (line) => logs.push(line),
    });
    for (let i = 0; i < 4; i++) {
      clock = i * 2000;
      core.onSample(sample(50, 93, procs));
    }
    t.check(
      calls.includes('prio 1 below') &&
        calls.includes('mem 1 low') &&
        calls.includes('io 1 low') &&
        !calls.some((c) => / 3( |$)/.test(c)),
      'priority, memory priority and I/O priority go through the port at the hint; the agent untouched',
      calls.join('; '),
    );
    t.check(
      logs.some((l) => l.includes('hint')),
      'what it did goes to the memory log',
    );
    const lastStatus = statuses[statuses.length - 1];
    t.check(
      statuses.length === 4 && PressureStatusSchema.safeParse(lastStatus).success,
      'every sample writes its status, and it matches the schema the host reads',
      JSON.stringify(lastStatus),
    );
    core.hostPressure(60, 'test');
    t.check(core.current.hostLevel === 'hint', 'the PC being busy asks for the hint');
    core.hostPressure(60, 'test', 'severe');
    t.check(core.current.hostLevel === 'hold', 'the PC nearly out of memory asks for the hold at once');
    core.hostPressure(60, 'test');
    t.check(core.current.hostLevel === 'hold', 'a later "busy" does not lower a severe request while it lasts');
    t.check(core.current.hostUntil === clock + 60000, 'a host request is remembered for its seconds');
    {
      const observeCalls: string[] = [];
      const observed: unknown[] = [];
      const watcher = new GovernorCore({
        port: {
          setPriority: (pid) => observeCalls.push('prio ' + pid),
          setMemoryPriority: (pid) => observeCalls.push('mem ' + pid),
          setIoPriority: (pid) => observeCalls.push('io ' + pid),
        },
        observe: true,
        now: () => 0,
        logLine: () => undefined,
        saveStatus: (s) => observed.push(s),
        warn: () => undefined,
        growPageFile: () => {
          observeCalls.push('grow');
          return Promise.resolve(1);
        },
        diskFreeMb: () => Promise.resolve(99999),
      });
      watcher.hostPressure(60, 'x', 'severe');
      watcher.onSample({ ...sample(2, 99, procs), gateHeld: 0 });
      await new Promise((r) => setTimeout(r, 20));
      t.check(
        observeCalls.length === 0 &&
          observed.length === 1 &&
          watcher.snapshot?.commitPercent === 99 &&
          watcher.snapshot.top.length > 0,
        'observing only: it measures and writes the status, but changes no priority and grows nothing',
        observeCalls.join(),
      );
    }

    t.section('the edge rule in memgov (events, names, numbers)');
    t.check(
      ['cl', 'link', 'rustc', 'clang-cl', 'lld-link', 'shadercompileworker'].every((n) => GATE_NAMES.includes(n)),
      'the edge rule may freeze compilers, linkers and Unreal shader workers',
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
      JSON.stringify(memgovArgs(false)) ===
        JSON.stringify(['serve', '--interval', '2', '--gate-names', GATE_NAMES.join(',')]) &&
        JSON.stringify(memgovArgs(true)) === JSON.stringify(['serve', '--interval', '2', '--observe']),
      'memgov starts with the program names, or with --observe and no gate',
      memgovArgs(true).join(' '),
    );
    const gateExamples: unknown[] = [
      { event: 'gate', at: 1, kind: 'ready', mode: 'edge' },
      { event: 'gate', at: 1, kind: 'off', reason: 'cannot open the job' },
      { event: 'gate', at: 1, kind: 'release', pid: 101, name: 'cl', heldMs: 1500 },
    ];
    t.section('the level rule and the live backstop');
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
    const limitOf = (usedMb: number, jobMb: number): number =>
      backstopLimitMb({ commitLimitMb: 40000, commitUsedMb: usedMb, jobMb });
    t.check(
      limitOf(10000, 6000) === 40000 - 4000 - 1024 &&
        limitOf(36000, 6000) === 40000 - 30000 - 1024 &&
        limitOf(39000, 6000) === 6000 &&
        backstopLimitMb({ commitLimitMb: 100000, commitUsedMb: 0, jobMb: 0 }) === 100000 - 2000,
      'the limit is the commit limit minus what the rest of the sandbox uses minus max(1 GB, 2 %), and never below the job itself',
    );
    {
      const cs = fs.readFileSync(path.join(t.packageRoot, 'sandbox', 'csharp', 'MemGov.cs'), 'utf8');
      const num = (name: string): number => Number(new RegExp('\\b' + name + ' = (\\d+)').exec(cs)?.[1] ?? -1);
      t.check(
        num('LevelHoldBelow') === EDGE.holdBelow &&
          num('LevelHoldUntil') === EDGE.holdUntil &&
          num('ReleaseMs') === EDGE.releaseMs &&
          num('BackstopMinHeadroomMb') === BACKSTOP_MIN_HEADROOM_MB &&
          num('BackstopHeadroomPercent') === BACKSTOP_HEADROOM_PERCENT,
        'memgov.exe uses the same edge and headroom numbers as shared/memory/policy.ts',
      );
      const pf = fs.readFileSync(path.join(t.packageRoot, 'sandbox', 'csharp', 'SandboxTools', 'PageFile.cs'), 'utf8');
      t.check(
        Number(/GrowKeepFreeMb = (\d+)/.exec(pf)?.[1]) === EDGE.keepDiskFreeMb &&
          Number(/StartMaxMb = (\d+)/.exec(pf)?.[1]) === 8192 &&
          Number(/StartKeepFreeMb = (\d+)/.exec(pf)?.[1]) === 12288,
        'PageFile.cs keeps the same disk numbers as shared/memory/policy.ts (start 8 GB with 12 GB free, grow keeps 10 GB)',
      );
    }
    const levelEvent = {
      event: 'gate',
      at: 1,
      kind: 'level',
      level: 'hold',
      freePercent: 2,
      jobMb: 9000,
      held: 'rustc',
    };
    t.check(
      GateEventSchema.safeParse(levelEvent).success &&
        GateEventSchema.safeParse({ event: 'gate', at: 1, kind: 'limit', limitMb: 30000, jobMb: 9000 }).success &&
        !GateEventSchema.safeParse({ ...levelEvent, level: 'refuse' }).success &&
        levelNotice(GateEventSchema.parse(levelEvent))?.includes('rustc waits') === true &&
        levelNotice(GateEventSchema.parse({ ...levelEvent, held: undefined })) === null &&
        levelNotice(GateEventSchema.parse({ ...levelEvent, level: 'ok' }))?.includes('recovered') === true &&
        gateLine(GateEventSchema.parse(levelEvent)).includes('holding rustc'),
      'the level events are checked, logged, and tell the terminal in one line what is happening',
    );
    t.check(
      memoryProtectionWarning(true) === null &&
        memoryProtectionWarning(false) === MEMORY_PROTECTION_OFF &&
        MEMORY_PROTECTION_OFF.includes('memory is still measured'),
      'memory protection that is off is said plainly',
    );
    t.check(
      gateExamples.every((e) => GateEventSchema.safeParse(e).success) &&
        !GateEventSchema.safeParse({ event: 'gate', at: 1, kind: 'release', pid: 1, name: 'x'.repeat(129), heldMs: 1 })
          .success &&
        !GateEventSchema.safeParse({ event: 'gate', at: 1, kind: 'trip' }).success &&
        !GateEventSchema.safeParse({ event: 'gate', at: 1, kind: 'boom' }).success &&
        !GateEventSchema.safeParse({ at: 1, kind: 'ready', mode: 'edge' }).success,
      'edge events from memgov are checked: one of each kind passes; a long name, the old trip, a bad kind or no event fail',
    );
    {
      const gateLogs: string[] = [];
      const gateCore = new GovernorCore({
        port,
        now: () => 0,
        logLine: (l) => gateLogs.push(l),
        saveStatus: () => undefined,
        warn: (line) => gateLogs.push(line),
      });
      gateCore.onGate({ event: 'gate', at: 2, kind: 'release', pid: 101, name: 'cl', heldMs: 3000 });
      t.check(
        gateLogs.some((l) => l.includes('edge: cl (101) goes on after 3.0 s')) && gateCore.current.level === 'ok',
        'edge events go to the memory log and leave the level alone',
        gateLogs.join('\n'),
      );
      const heldStatuses: unknown[] = [];
      const heldCore = new GovernorCore({
        port,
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
    const input = (memory: HostMemory | null, nowMs: number, cpu: number | null = 10) => ({
      memory,
      cpuPercent: cpu,
      intervalSeconds: 10,
      nowMs,
      reserveHostMb: 8192,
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
    t.check(lowReason(pc({ availableMb: 3000 }), 8192, HOST_THRESHOLDS, 1) !== '', 'under 4 GB of RAM: low');
    t.check(
      lowReason(pc({ availableMb: 5000 }), 8192, HOST_THRESHOLDS, 1) === '',
      '5 GB free on a 32 GB PC is fine (limit max(4 GB, 12 % = 3.9 GB))',
    );
    t.check(
      lowReason(pc({ totalMb: 65536, availableMb: 7000 }), 8192, HOST_THRESHOLDS, 1) !== '',
      '12 % of 64 GB = 7.7 GB: 7 GB is low',
    );
    t.check(
      lowReason(pc({ commitAvailableMb: 6000 }), 8192, HOST_THRESHOLDS, 1) !== '',
      'commit under 15 % of the limit: low',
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
    for (let i = 0; i < 20; i++) {
      const s = watchdogStep(cpu, input(pc(), i * 10000, 99));
      cpu = s.state;
      sent = sent || s.send;
    }
    t.check(!sent && !cpu.low, 'a busy CPU (99 % for 200 s) is a normal build: never a reason to ask');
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
    let doubleSent = false;
    let doubleSevere = false;
    for (let i = 0; i < 4; i++) {
      const st = watchdogStep(double, input(pc({ diskQueue: 70 }), i * 10000));
      double = st.state;
      doubleSent = doubleSent || st.send;
      doubleSevere = doubleSevere || st.severe;
    }
    t.check(doubleSent && !doubleSevere, 'a queue of twice the limit for 40 s asks for the hint only, never the hold');
    let long = WATCHDOG_START;
    let longReason = '';
    for (let i = 0; i < 13; i++) {
      const st = watchdogStep(long, input(pc({ diskQueue: 40 }), i * 10000));
      long = st.state;
      if (st.reason) longReason = st.reason;
    }
    t.check(
      longReason.includes('overloaded'),
      'the limit itself for three times as long: "disks are overloaded"',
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
        '2026-11-08T15:31:00Z',
      )?.includes('still had 41 GB of RAM and 50 GB') === true &&
        memoryWasFineLine(
          '2026-10-15T19:40:50Z | RAM free/total MB 900/32768 | commit free/limit MB 9000/40000',
          '',
        ) === null &&
        memoryWasFineLine('', '') === null,
      'the report says when this PC still had plenty of memory, and says nothing when it was low',
    );
    // A "last seen" older than this sandbox's own launch is not trusted; events long after it are not its end.
    const seenAt = '2026-12-16T01:15:31.000Z';
    const tdr = { at: '2026-12-17T15:17:35.000Z', id: 4101, provider: 'Display', process: 'nvlddmkm' };
    const near = { at: '2026-12-16T01:20:00.000Z', id: 41, provider: 'Kernel-Power', process: '' };
    const refusal = { ...tdr, at: '2026-12-21T12:55:22.000Z', id: 3275, provider: 'Microsoft-Windows-Hyper-V-Worker' };
    const refusedText = crashReportText(
      { kind: 'hyperv', text: 'Hyper-V reported an error (event 3275)', at: refusal.at },
      [{ ...refusal, process: 'unable to restore direct map allocation' }],
      '',
      refusal.at,
      {
        hostMemoryLog: '2026-12-21T12:55:00Z | RAM free/total MB 49315/63170 | commit free/limit MB 73502/91842\n',
        start: { askedMb: 45056, freeMb: 49315, version: '1.38.0' },
        didNotStart: true,
      },
    );
    t.check(
      relatedEvents([tdr, near], seenAt).length === 1 &&
        trustedLastSeen('2026-12-20T23:49:39.000Z', Date.parse('2026-12-20T23:51:30.000Z')) ===
          '2026-12-20T23:51:30.000Z' &&
        trustedLastSeen(seenAt, Date.parse('2026-12-15T00:00:00.000Z')) === seenAt &&
        trustedLastSeen(seenAt, null) === seenAt &&
        refusedText.includes('the sandbox did not start') &&
        refusedText.includes('44 GB asked, 48 GB free') &&
        !refusedText.includes('did not run out of memory'),
      'a failed start is reported as "did not start" with the size asked and the free memory; stale last-seen stamps and unrelated later events are ignored',
    );
    // L4: a refusal is "did not start" only within 2 minutes of the same launch; a long-lived sandbox is a crash.
    const launched = {
      launchId: 'L1',
      at: Date.parse('2026-12-21T12:55:00Z'),
      version: '1.38.0',
      askedMb: 1,
      freeMb: 1,
    };
    const refusalEvent = { ...refusal, process: 'unable to restore direct map allocation' };
    t.check(
      didNotStart([refusalEvent], launched, 'L1') &&
        !didNotStart([refusalEvent], launched, 'L2') &&
        !didNotStart([refusalEvent], launched, undefined) &&
        !didNotStart([refusalEvent], null, 'L1') &&
        !didNotStart([{ ...refusalEvent, at: '2026-12-21T15:00:00Z' }], launched, 'L1'),
      'a memory refusal is a failed start only just after the same launch',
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
      sandboxCs('ClipboardLink.cs'),
      sandboxCs('ClipboardOffer.cs'),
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
    const hostBridge = spawnSync(tools, ['clipboard-link', '--max-bytes', '1024'], {
      encoding: 'utf8',
      windowsHide: true,
      input: '',
      timeout: 5000,
    });
    t.check(
      /^ready\r?\nfg [01]\r?\n/.test(hostBridge.stdout ?? '') && hostBridge.status === 0,
      'HostTools clipboard-link says ready and leaves its message loop when its input closes (within 5 s)',
      hostBridge.stdout,
    );
    const hostBridgeUsage = spawnSync(tools, ['clipboard-link'], { encoding: 'utf8', windowsHide: true });
    t.check(hostBridgeUsage.status === 2, 'HostTools clipboard-link without --max-bytes is a usage error');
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
