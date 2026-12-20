// run\build-disk.json: what the build disk is doing, for `sandbox build-disk` and `sandbox status` on the PC.
// Written by the boot and the daemon (best effort: a status must never be what breaks either).
import path from 'node:path';
import { z } from 'zod';
import { readValid, writeJsonAtomic } from '../../shared/io/json.js';
import { run } from '../runtime/paths.js';
import { warn } from '../runtime/log.js';
import { errMsg } from '../../core/util/errors.js';

export const BuildDiskStatusSchema = z.object({
  state: z.enum(['ready', 'preparing', 'off', 'failed']),
  message: z.string().max(200),
  sizeGb: z.number().min(0),
  usedGb: z.number().min(0),
  bound: z.number().int().min(0),
});
export type BuildDiskStatus = z.output<typeof BuildDiskStatusSchema>;

const file = (): string => path.join(run.root, 'build-disk.json');

export function readBuildDiskStatus(): BuildDiskStatus | null {
  return readValid(BuildDiskStatusSchema, file());
}

/** Whether the disk is mounted (the boot says so as soon as the attach worked). */
export function buildDiskMounted(status: BuildDiskStatus | null = readBuildDiskStatus()): boolean {
  return status?.state === 'ready' || status?.state === 'preparing';
}

export function writeBuildDiskStatus(status: BuildDiskStatus): void {
  try {
    writeJsonAtomic(file(), { ...status, message: status.message.slice(0, 200) } satisfies BuildDiskStatus);
  } catch (e) {
    warn('Could not write the build disk status: ' + errMsg(e));
  }
}
