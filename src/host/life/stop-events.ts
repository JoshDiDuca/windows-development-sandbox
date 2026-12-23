import { execFile, spawnSync } from 'node:child_process';
import { z } from 'zod';
import { SYSTEM } from '../../shared/system.js';
import { isWin } from '../../core/util/index.js';
import { refuseInSelfTest } from '../test-guard.js';
import { hostToolsExe, nativeScript } from '../native.js';

export const IsoSchema = z.string().max(40);

export interface StopEvent {
  at: string;
  id: number;
  provider: string;
  process: string;
}
const StopEventsSchema = z
  .array(
    z.object({
      at: IsoSchema,
      id: z.number().int(),
      provider: z.string().max(200),
      process: z
        .string()
        .max(1600)
        .nullable()
        .transform((p) => p ?? ''),
    }),
  )
  .max(100);

/** The ways a sandbox can end that nobody asked for (the life record stores one of these). */
export const STOP_KINDS = [
  'updates',
  'restart',
  'crash',
  'sleep',
  'memory',
  'sandboxCrash',
  /** The graphics driver reset (display 4101, a GPU LiveKernelEvent): vGPU and the GPU's shared memory. */
  'gpu',
  /** Hyper-V reported an error, or a program that holds the VM (vmwp.exe, vmmem) crashed. */
  'hyperv',
  /** Nothing was logged, but the sandbox was working and left no word of leaving. */
  'vanished',
  /** Its programs ended with no fault while it still answered: its window or process was closed. Not a crash. */
  'closed',
  /** It stopped answering well before its programs ended, with no fault logged (how a share stall looks). */
  'hung',
] as const;
export type StopKind = (typeof STOP_KINDS)[number];
export interface StopCause {
  kind: StopKind;
  at: string;
  text: string;
}

/** Windows live kernel events that are a graphics driver (GPU) reset or timeout. */
const GPU_LIVE_KERNEL = ['117', '141', '1a8'];
const VM_PROGRAMS = /vmwp\.exe|vmmem\w*|vmcompute|windowssandbox\w*/i;

/** The cause when a VM blue-screened as the sandbox ended, and which VM it was is not proven. */
export const UNPROVEN_STOP =
  'the sandbox ended, and Windows logged a blue screen in a virtual machine of this PC, possibly another one than the sandbox,';

const UPDATERS =
  /^(trustedinstaller|mousocoreworker|musnotification(ux)?|usoclient|wuauclt|tiworker|updateorchestrator)\.exe$/i;

/** The stop code in Kernel-Power 41's detail ("BugcheckCode 209" -> "0xD1"); null for 0 (no blue screen). */
export function bugcheckCode(detail: string): string | null {
  const n = Number(/BugcheckCode\s+(\d+)/.exec(detail)?.[1] ?? 0);
  return n > 0 ? '0x' + n.toString(16).toUpperCase() : null;
}

const VM_ID = /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi;

/** Whether a Hyper-V event names this VM; null when that is open: other services also name switches and devices. */
export function namesVm(e: StopEvent, vmId: string): boolean | null {
  const ids = isHyperV(e) ? (e.process.match(VM_ID) ?? []) : [];
  if (ids.some((id) => id.toLowerCase() === vmId)) return true;
  return ids.length && /hyper-v-(worker|crashdump)/i.test(e.provider) ? false : null;
}

/** Hyper-V's events hold the name or id of the VM they are about, and what happened in it. */
export const isHyperV = (e: StopEvent): boolean => /hyper-v/i.test(e.provider);

/** The events without those about another VM of this PC (pure); all of them while the sandbox's VM is not known. */
export function withoutOtherVms(events: readonly StopEvent[], vmId: string | undefined): StopEvent[] {
  return events.filter((e) => vmId === undefined || namesVm(e, vmId) !== false);
}

/**
 * The first event that ends a running sandbox (pure): Windows inside the sandbox crashing (Hyper-V 18590; `process`
 * holds its message with the stop code), a restart or shutdown, a crash or power loss, sleep, low memory. Switching
 * user does not end it (seen on 13 Oct 2026: the sandbox ran on after a switch). `vmId`: the sandbox's proven VM;
 * without it a blue screen in a VM still counts, but is not said to be the sandbox's, and nothing of the event is told.
 */
export function explainStop(events: readonly StopEvent[], vmId?: string): StopCause | null {
  const causes = withoutOtherVms(events, vmId).flatMap((e): StopCause[] => {
    const p = e.provider.toLowerCase();
    if (e.id === 1074 && p.includes('user32')) {
      const exe =
        e.process
          .split(/[\\/]/)
          .pop()
          ?.replace(/\s*\(.*$/, '') ?? '';
      return UPDATERS.test(exe)
        ? [{ kind: 'updates', at: e.at, text: 'Windows restarted this PC to install updates' }]
        : [
            {
              kind: 'restart',
              at: e.at,
              text: 'this PC was restarted or shut down' + (exe ? ' (by ' + exe + ')' : ''),
            },
          ];
    }
    if (e.id === 41 && p.includes('kernel-power')) {
      const code = bugcheckCode(e.process);
      return [
        {
          kind: 'crash',
          at: e.at,
          text: code
            ? 'this PC blue-screened (stop code ' + code + ')'
            : 'Windows stopped unexpectedly (a freeze, a crash, a power cut, or the power button held down)',
        },
      ];
    }
    if (e.id === 6008 && p.includes('eventlog'))
      return [
        {
          kind: 'crash',
          at: e.at,
          text: 'Windows stopped unexpectedly (a freeze, a crash, a power cut, or the power button held down)',
        },
      ];
    if (e.id === 6006 && p.includes('eventlog'))
      return [{ kind: 'restart', at: e.at, text: 'this PC was shut down or restarted' }];
    if (e.id === 109 && p.includes('kernel-power'))
      return [{ kind: 'restart', at: e.at, text: 'this PC was shut down or restarted (Kernel-Power 109)' }];
    if (e.id === 42 && p.includes('kernel-power'))
      return [{ kind: 'sleep', at: e.at, text: 'this PC went to sleep or hibernated' }];
    if (e.id === 2004 && p.includes('resource-exhaustion'))
      return [{ kind: 'memory', at: e.at, text: 'this PC ran out of memory' }];
    if (e.id === 1001 && p.includes('systemerrorreporting')) {
      const code = /bugcheck was:\s*(0x[0-9a-f]{1,8})/i.exec(e.process)?.[1];
      return [{ kind: 'crash', at: e.at, text: 'this PC blue-screened' + (code ? ' (stop code ' + code + ')' : '') }];
    }
    if (e.id === 18590 && p.includes('hyper-v-worker')) {
      if (vmId === undefined || !namesVm(e, vmId)) return [{ kind: 'sandboxCrash', at: e.at, text: UNPROVEN_STOP }];
      const code = /ErrorCode0:\s*(0x[0-9a-f]{1,8})/i.exec(e.process)?.[1];
      const sub = /ErrorCode1:\s*(0x[0-9a-f]{1,16})/i.exec(e.process)?.[1];
      return [
        {
          kind: 'sandboxCrash',
          at: e.at,
          text:
            'Windows inside the sandbox crashed' + (code ? ' (stop code ' + code + (sub ? ', ' + sub : '') + ')' : ''),
        },
      ];
    }
    // The graphics driver stopped responding and was reset: with vGPU the sandbox shares the GPU, so the VM goes too.
    if (e.id === 4101 && p === 'display')
      return [
        {
          kind: 'gpu',
          at: e.at,
          text: 'the graphics driver stopped responding and was reset while the sandbox used the GPU (vGPU)',
        },
      ];
    const programs = VM_PROGRAMS.exec(e.process)?.[0];
    if (e.id === 1001 && p.includes('windows error reporting') && /LiveKernelEvent/i.test(e.process)) {
      const code = /\bP1:\s*([0-9a-f]{2,4})\b/i.exec(e.process)?.[1]?.toLowerCase();
      if (code && GPU_LIVE_KERNEL.includes(code))
        return [
          {
            kind: 'gpu',
            at: e.at,
            text:
              'the graphics driver reset (Windows live kernel event ' +
              code +
              ') while the sandbox used the GPU (vGPU)',
          },
        ];
    }
    if (
      (e.id === 1000 || e.id === 1001) &&
      programs &&
      /^(application error|windows error reporting)$/i.test(e.provider)
    )
      return [
        {
          kind: 'hyperv',
          at: e.at,
          text: 'a program that runs the sandbox VM (' + programs.toLowerCase() + ') crashed',
        },
      ];
    if (/^microsoft-windows-hyper-v-(worker|vmswitch|compute)/.test(p) && e.id !== 18590 && e.id !== 40001)
      return [
        {
          kind: 'hyperv',
          at: e.at,
          text: 'Hyper-V, which runs the sandbox VM, reported an error (event ' + e.id + ')',
        },
      ];
    return [];
  });
  return causes.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0] ?? null;
}

/** A heartbeat younger than this at the end means the sandbox still answered. */
export const FRESH_BEAT_S = 30;
/** A heartbeat older than this at the end means it had stopped answering. */
export const HUNG_BEAT_S = 60;

/** What is known when the sandbox's programs are seen gone. */
export interface EndFacts {
  readonly events: readonly StopEvent[];
  /** The sandbox's VM, when it is proven which one that is. */
  readonly vmId?: string;
  /** Seconds between the sandbox's last heartbeat (this run's) and the end; null when there was none. */
  readonly heartbeatAgeS: number | null;
  /** When this PC booted (ISO), or null when unknown (the watcher saw the end itself, so the PC did not restart). */
  readonly pcBootAt: string | null;
  /** The last time the sandbox was seen running (ISO). */
  readonly lastBeatAt: string;
  readonly endAt: string;
  /** It was stopped in order (`sandbox stop`) or shut itself down: its last heartbeat said "ending". */
  readonly orderly?: boolean;
}

/**
 * Why a sandbox ended (pure), in this order: a Windows event (restart, blue screen, VM crash ...); this PC booted after
 * the sandbox's last sign of life; stopped in order; a fresh heartbeat with no fault ("closed" on this PC, not a
 * crash); a stale one ("hung"). Null when none applies (between 30 and 60 s, or no heartbeat): the caller then falls
 * back to `vanishedCause`.
 */
export function explainEnd(f: EndFacts): StopCause | null {
  const logged = explainStop(f.events, f.vmId);
  if (logged) return logged;
  const boot = f.pcBootAt === null ? NaN : Date.parse(f.pcBootAt);
  if (Number.isFinite(boot) && boot > Date.parse(f.lastBeatAt))
    return { kind: 'restart', at: f.pcBootAt as string, text: 'this PC restarted while the sandbox ran' };
  if (f.orderly)
    return {
      kind: 'closed',
      at: f.endAt,
      text: 'the sandbox was stopped or shut itself down in order',
    };
  if (f.heartbeatAgeS === null) return null;
  if (f.heartbeatAgeS < FRESH_BEAT_S)
    return {
      kind: 'closed',
      at: f.endAt,
      text: 'the sandbox was closed on this PC (its window closed or its process ended), not a crash',
    };
  if (f.heartbeatAgeS > HUNG_BEAT_S)
    return {
      kind: 'hung',
      at: f.endAt,
      text:
        'the sandbox stopped answering ' +
        Math.round(f.heartbeatAgeS) +
        ' s before it ended (this is how a share stall looks)',
    };
  return null;
}

/**
 * System log and Hyper-V events since `since` that can end a sandbox (Windows only; empty when the logs cannot be
 * read). HostTools.exe reads them (built in <storageRoot>\bin), else native\scripts\stop-events.ps1.
 */
export function readStopEvents(since: Date, storageRoot: string): StopEvent[] {
  if (!isWin) return [];
  refuseInSelfTest('read the Windows event log');
  const tools = hostToolsExe(storageRoot);
  const options = { encoding: 'utf8' as const, windowsHide: true, timeout: 60000 };
  const result = tools
    ? spawnSync(tools, ['stop-events', '--since', since.toISOString()], options)
    : spawnSync(SYSTEM.powershell(), nativeScript('stop-events.ps1', ['-Since', since.toISOString()]), options);
  try {
    return StopEventsSchema.parse(JSON.parse(result.stdout || '[]'));
  } catch {
    return [];
  }
}

/** readStopEvents without blocking the event loop (a launch that shows a spinner while it watches). */
export function readStopEventsAsync(since: Date, storageRoot: string): Promise<StopEvent[]> {
  if (!isWin) return Promise.resolve([]);
  refuseInSelfTest('read the Windows event log');
  const tools = hostToolsExe(storageRoot);
  const file = tools ?? SYSTEM.powershell();
  const args = tools
    ? ['stop-events', '--since', since.toISOString()]
    : nativeScript('stop-events.ps1', ['-Since', since.toISOString()]);
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 }, (_error, stdout) => {
      try {
        resolve(StopEventsSchema.parse(JSON.parse(stdout || '[]')));
      } catch {
        resolve([]);
      }
    });
  });
}

/** Looking back from the last time the sandbox was seen running (a minute between checks, plus margin). */
export function causeSince(lastSeen: string, storageRoot: string, vmId?: string): StopCause | null {
  return explainStop(readStopEvents(new Date(Date.parse(lastSeen) - 2 * 60 * 1000), storageRoot), vmId);
}
