// A vGPU sandbox can fail to start with "not enough resources" although the PC has RAM left: Hyper-V backs the VM's
// memory with memory it must be able to map directly (event 3275 "unable to restore direct map allocation"). So with
// vGPU the size follows the memory free at launch, and a start that still fails is retried smaller and remembered.
// The decisions are pure; the sandbox is started and closed by the caller.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { JsonFile } from '../../shared/io/index.js';
import type { StopEvent } from '../life/stop-events.js';

const MIN_MB = 4096;
const roundDown = (mb: number): number => Math.floor(mb / 1024) * 1024;

/**
 * What a vGPU sandbox leaves free on top of its own memory. Fitted to the one PC measured (48 GB free: 45056 MB failed,
 * 43008 MB started): 48 GB - 6 GB = 42 GB, which starts. The retry below is the safety net where it is not enough.
 */
export const VGPU_FREE_MARGIN_MB = 6144;
/** How many times a failed start is retried, and by how much the memory shrinks each time. */
export const MAX_START_RETRIES = 3;
export const RETRY_STEP_MB = 2048;
/** A remembered size is tried again (probed upward) after this long, or when this much more memory is free. */
export const PROBE_AFTER_MS = 3 * 24 * 3600 * 1000;
export const PROBE_EXTRA_FREE_MB = 4096;

/**
 * The most a vGPU sandbox may ask for: the memory free on this PC now minus the margin; never below 4 GB, and never
 * more than `askedMb` (pure). Without vGPU callers do not use this.
 */
export function vgpuCappedMb(askedMb: number, freeMb: number): number {
  const cap = roundDown(freeMb - VGPU_FREE_MARGIN_MB);
  return Math.max(Math.min(askedMb, cap), Math.min(askedMb, MIN_MB));
}

const isHyperV = (e: StopEvent): boolean => e.provider.toLowerCase().startsWith('microsoft-windows-hyper-v');

/** Is this the event that says Hyper-V could not give the VM its memory? (3275 direct map, 3122 not enough memory) */
function isMemoryEvent(e: StopEvent): boolean {
  if (!isHyperV(e)) return false;
  if (e.id === 3275) return /direct map allocation/i.test(e.process);
  return e.id === 3122 && /not enough memory in the system/i.test(e.process);
}

/**
 * Did Hyper-V refuse the VM's memory at start? (pure) 12050 "failed to restore" and 12080 (a vSMB folder failed to
 * restore) also come from other faults, so they only count next to a 3275 or 3122.
 */
export function isStartMemoryFailure(events: readonly StopEvent[]): boolean {
  return events.some(isMemoryEvent);
}

/** The next size after a failed start with `currentMb`, or null when the retries are used up or 4 GB is reached. */
export function nextRetryMb(currentMb: number, retriesDone: number): number | null {
  if (retriesDone >= MAX_START_RETRIES || currentMb <= MIN_MB) return null;
  return Math.max(MIN_MB, roundDown(currentMb - RETRY_STEP_MB));
}

const RememberedSchema = z.object({
  mb: z.number().int().min(MIN_MB).max(4194304),
  freeMb: z.number().int().min(0).max(4194304),
  at: z.number().int().min(0),
});
export type RememberedSize = z.output<typeof RememberedSchema>;

/**
 * The size to start with: `cappedMb` (what the vGPU rule allows now), lowered to the remembered size that started on
 * this PC, unless it is old or there is clearly more memory free now than then (pure).
 */
export function startSizeMb(cappedMb: number, freeMb: number, remembered: RememberedSize | null, now: number): number {
  if (!remembered) return cappedMb;
  if (now - remembered.at >= PROBE_AFTER_MS || freeMb >= remembered.freeMb + PROBE_EXTRA_FREE_MB) return cappedMb;
  return Math.max(Math.min(cappedMb, remembered.mb), Math.min(cappedMb, MIN_MB));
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

/** The last size a vGPU sandbox started with after a retry, on this PC only (host state, not the guest's). */
export class StartSizeMemory {
  private readonly file: JsonFile<RememberedSize>;

  constructor(storageRoot: string) {
    this.file = new JsonFile(RememberedSchema, path.join(storageRoot, 'vgpu-start-size.json'));
  }

  read(): RememberedSize | null {
    return this.file.read();
  }

  /** A start at the full size worked: nothing needs remembering. */
  forget(): void {
    fs.rmSync(this.file.file, { force: true });
  }

  remember(mb: number, freeMb: number, now: number): void {
    this.file.write({ mb, freeMb: Math.max(0, Math.floor(freeMb)), at: now });
  }
}
