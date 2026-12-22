// A vGPU sandbox can fail to start with "not enough resources" although the PC has RAM left: Hyper-V backs the VM's
// memory with memory it must be able to map directly (event 3275 "unable to restore direct map allocation"). So with
// vGPU the size follows the memory the PC can give now, a start that still fails is retried about 8 % smaller until it
// starts (within a time budget), and what was learned is kept as ratios of the measured free memory: the size that
// worked and the size that was refused, so the next launch starts near the PC's real limit and probes up 3 % at a time.
// The decisions are pure; the sandbox is started and closed by the caller.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { JsonFile } from '../../shared/io/index.js';
import type { StopEvent } from '../life/stop-events.js';

const MIN_MB = 4096;
const roundDown = (mb: number): number => Math.floor(mb / 1024) * 1024;

/**
 * What a vGPU sandbox leaves free on top of its own memory the first time on a PC, before any ratio is known. Fitted to
 * the one PC measured (48 GB free: 45056 MB failed, 43008 MB started): 48 GB - 6 GB = 42 GB, which starts.
 */
export const VGPU_FREE_MARGIN_MB = 6144;
/** Each retry asks for this much less (but at least 1 GB less), until the start works or the budget is used up. */
export const RETRY_SHRINK = 0.08;
export const RETRY_MIN_STEP_MB = 1024;
/** A failed start costs 20-45 s; the retries stop after this long in all. */
export const RETRY_BUDGET_MS = 4 * 60 * 1000;
/** A launch that worked is followed by one this much (of the free memory) bigger, never beyond a refusal. */
export const PROBE_STEP = 0.03;
/** A refusal older than this is forgotten (the PC's state changes), so the size can grow again. */
export const REFUSAL_FORGOTTEN_MS = 3 * 24 * 3600 * 1000;
/** A size just under a refused ratio. */
const BELOW_REFUSAL = 0.002;

/**
 * The most a vGPU sandbox may ask for the first time: the memory free on this PC now minus the margin; never below
 * 4 GB, and never more than `askedMb` (pure). Without vGPU callers do not use this.
 */
export function vgpuCappedMb(askedMb: number, freeMb: number): number {
  const cap = roundDown(freeMb - VGPU_FREE_MARGIN_MB);
  return Math.max(Math.min(askedMb, cap), Math.min(askedMb, MIN_MB));
}

const HYPERV_WORKER = 'microsoft-windows-hyper-v-worker';

/**
 * Is this the event that says Hyper-V could not give a VM its memory? (3275 direct map, 3122 not enough memory) By
 * provider and id: the message is translated on a non-English Windows.
 */
function isMemoryEvent(e: StopEvent): boolean {
  return e.provider.toLowerCase() === HYPERV_WORKER && (e.id === 3275 || e.id === 3122);
}

/**
 * Did Hyper-V refuse the VM's memory at start? (pure) 12050 "failed to restore" and 12080 (a vSMB folder failed to
 * restore) also come from other faults, so they only count next to a 3275 or 3122.
 */
export function isStartMemoryFailure(events: readonly StopEvent[]): boolean {
  return events.some(isMemoryEvent);
}

/** The VM a Hyper-V worker event is about: its message holds the id in every language. Null when it holds none. */
const vmIdOf = (e: StopEvent): string | null =>
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.exec(e.process)?.[0].toLowerCase() ?? null;

/**
 * Did a Windows Sandbox start end in a memory refusal? (pure) The same VM was refused its memory (3275 or 3122) and
 * could not restore its shared folders (12080). Windows Sandbox starts its VM by restoring one with shared folders;
 * WSL and Docker create theirs, so they never log this pair. Seen in every refused start so far.
 */
export function isSandboxStartRefused(events: readonly StopEvent[]): boolean {
  const refused = new Set(events.filter(isMemoryEvent).map(vmIdOf));
  return events.some((e) => {
    if (e.id !== 12080 || e.provider.toLowerCase() !== HYPERV_WORKER) return false;
    const vm = vmIdOf(e);
    return vm !== null && refused.has(vm);
  });
}

/**
 * The next size after a failed start with `currentMb`: 8 % less (1 GB at least), never below 4 GB. Null when 4 GB
 * already failed or the time budget is used up (pure).
 */
export function nextRetryMb(currentMb: number, elapsedMs: number): number | null {
  if (elapsedMs >= RETRY_BUDGET_MS || currentMb <= MIN_MB) return null;
  const shrunk = Math.min(roundDown(currentMb * (1 - RETRY_SHRINK)), currentMb - RETRY_MIN_STEP_MB);
  return Math.max(MIN_MB, roundDown(shrunk));
}

const RatioSchema = z.number().min(0.05).max(1);
const RatiosSchema = z.object({
  /** The size (as a ratio of the free memory measured before the start) that started, and when. */
  ok: RatioSchema.nullable(),
  okAt: z.number().int().min(0),
  /** The lowest size that was refused, and when. */
  refused: RatioSchema.nullable(),
  refusedAt: z.number().int().min(0),
});
export type SizeRatios = z.output<typeof RatiosSchema>;

/** The ratio of a size to the free memory it was sized from (pure). */
export function ratioOf(mb: number, freeMb: number): number {
  return freeMb > 0 ? Math.min(1, Math.max(0.05, mb / freeMb)) : 0.05;
}

/**
 * The size for the next launch from what was learned, or null when nothing is known (pure). After a start that worked
 * it is the working ratio plus 3 %, but never at or above a refusal that is not forgotten; after a refusal (the last
 * thing that happened) it is the working ratio again, or a little under the refusal when nothing ever worked.
 */
export function ratioSizeMb(freeMb: number, ratios: SizeRatios | null, now: number): number | null {
  if (!ratios) return null;
  const refused = ratios.refused !== null && now - ratios.refusedAt < REFUSAL_FORGOTTEN_MS ? ratios.refused : null;
  let target: number;
  if (ratios.ok === null) {
    if (refused === null) return null;
    target = refused * (1 - RETRY_SHRINK);
  } else if (refused !== null && ratios.refusedAt >= ratios.okAt) {
    target = ratios.ok;
  } else {
    const probe = ratios.ok + PROBE_STEP;
    target = refused === null ? probe : Math.max(ratios.ok, Math.min(probe, refused - BELOW_REFUSAL));
  }
  return roundDown(freeMb * target);
}

/**
 * The size to start with. The first start on a PC (nothing learned) is the free-minus-margin rule (vgpuCappedMb).
 * Once a ratio is learned it is that ratio of the free memory, but never more than what is free minus the vGPU's own
 * reserve (`vgpuReserveMb`), so probing upward can never starve this PC. `askedMb` already has sandbox.reserveHostMb
 * taken off the PC's RAM (residentCapMb), so it is not taken off again here. Never above `askedMb`, never below
 * 4 GB (pure).
 */
export function startSizeMb(
  askedMb: number,
  freeMb: number,
  ratios: SizeRatios | null,
  now: number,
  vgpuReserveMb: number,
): number {
  const learned = ratioSizeMb(freeMb, ratios, now);
  if (learned === null) return vgpuCappedMb(askedMb, freeMb);
  const wanted = Math.min(learned, roundDown(freeMb - vgpuReserveMb));
  return Math.max(Math.min(askedMb, wanted), Math.min(askedMb, MIN_MB));
}

/**
 * What a finished launch teaches (pure): `startedMb` started, `refusedMb` (the smallest refused) did not, or null.
 * Without a refusal the working ratio is never lowered: a start can be small because of the ask or the PC's reserve,
 * which are not limits Windows set.
 */
export function learn(
  previous: SizeRatios | null,
  freeMb: number,
  startedMb: number,
  refusedMb: number | null,
  now: number,
): SizeRatios {
  const ratio = ratioOf(startedMb, freeMb);
  return {
    ok: refusedMb === null ? Math.max(previous?.ok ?? 0, ratio) : ratio,
    okAt: now,
    refused: refusedMb === null ? (previous?.refused ?? null) : ratioOf(refusedMb, freeMb),
    refusedAt: refusedMb === null ? (previous?.refusedAt ?? 0) : now,
  };
}

/** What a refused launch teaches when nothing started at all (pure). */
export function learnRefusal(previous: SizeRatios | null, freeMb: number, refusedMb: number, now: number): SizeRatios {
  return {
    ok: previous?.ok ?? null,
    okAt: previous?.okAt ?? 0,
    refused: ratioOf(refusedMb, freeMb),
    refusedAt: now,
  };
}

/** The one line that tells the owner a smaller size was used. */
export function retryNote(startedMb: number, askedMb: number): string {
  return (
    'Started with ' +
    Math.floor(startedMb / 1024) +
    ' GB: Windows could not give ' +
    Math.floor(askedMb / 1024) +
    ' GB with vGPU. Turn vGPU off for the full size.'
  );
}

/** What a vGPU sandbox learned about this PC (host state in the storage folder, never the guest's data folder). */
export class StartSizeMemory {
  private readonly file: JsonFile<SizeRatios>;

  constructor(storageRoot: string) {
    this.file = new JsonFile(RatiosSchema, path.join(storageRoot, 'vgpu-start-ratio.json'));
  }

  read(): SizeRatios | null {
    return this.file.read();
  }

  write(ratios: SizeRatios): void {
    this.file.write(ratios);
  }

  /** Start over (the settings changed, or the file is wrong). */
  forget(): void {
    fs.rmSync(this.file.file, { force: true });
  }
}
