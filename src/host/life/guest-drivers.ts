// The drivers loaded in the sandbox, as its flight recorder names them while it still runs (Drivers.cs), kept on this
// PC. A blue screen's parameters are often addresses in the driver at fault: with this list they get a name, also when
// no dump could be read. The sandbox says it, so names are plain text on one line and every number is bounded.
import path from 'node:path';
import { z } from 'zod';
import { JsonFile } from '../../shared/io/index.js';
import { oneLine } from './freeze-record.js';
import type { Driver } from './kernel-dump.js';

/** Far more than Windows loads, and few enough for the report. */
const MAX_DRIVERS = 600;

const DriverSchema = z.object({
  name: z
    .string()
    .max(260)
    .transform((n) => oneLine(n)),
  /** Hexadecimal, without 0x: more digits than a JSON number holds. */
  base: z.string().regex(/^[0-9a-f]{1,16}$/),
  size: z.number().int().min(1).max(0xffff_ffff),
  version: z
    .string()
    .max(60)
    .transform((v) => oneLine(v))
    .optional(),
});

const DriversSchema = z.object({
  v: z.literal(1),
  type: z.literal('drivers'),
  launchId: z.string().max(64),
  drivers: z.array(DriverSchema).max(MAX_DRIVERS),
});
export type DriversAnswer = z.output<typeof DriversSchema>;
export { DriversSchema as DriversAnswerSchema };

const fileOf = (storageRoot: string, dataPath: string): JsonFile<DriversAnswer> =>
  new JsonFile(DriversSchema, path.join(storageRoot, 'logs', 'guest-drivers-' + path.basename(dataPath) + '.json'));

export function saveGuestDrivers(storageRoot: string, dataPath: string, answer: DriversAnswer): void {
  fileOf(storageRoot, dataPath).write(answer);
}

/** The drivers of the sandbox of this launch; none when it named none (an older sandbox, or one out of reach). */
export function readGuestDrivers(storageRoot: string, dataPath: string, launchId: string | undefined): Driver[] {
  const kept = fileOf(storageRoot, dataPath).read();
  if (!kept || kept.launchId !== launchId) return [];
  return kept.drivers.map(({ base, ...driver }) => ({ ...driver, base: BigInt('0x' + base) }));
}
