// What the last launch asked for and the free memory it was sized from (host state in the storage folder): the
// "did not start" crash report names them, and a "last seen" stamp from before this launch is not trusted.
import path from 'node:path';
import { z } from 'zod';
import { JsonFile } from '../../shared/io/index.js';

const LastStartSchema = z.object({
  launchId: z.string().max(128),
  /** When the launch began (ms). */
  at: z.number().int().min(0),
  version: z.string().max(64),
  askedMb: z.number().int().min(0).max(4194304),
  freeMb: z.number().int().min(0).max(4194304),
  /** The free and zero page lists then (the part of freeMb that is not cache); absent when Windows was not asked. */
  freeZeroMb: z.number().int().min(0).max(4194304).optional(),
});
export type LastStart = z.output<typeof LastStartSchema>;

export class LastStartRecord {
  private readonly file: JsonFile<LastStart>;

  constructor(storageRoot: string) {
    this.file = new JsonFile(LastStartSchema, path.join(storageRoot, 'last-start.json'));
  }

  read(): LastStart | null {
    return this.file.read();
  }

  write(record: LastStart): void {
    this.file.write(record);
  }
}
