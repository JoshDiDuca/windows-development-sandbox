// <root>\hold.json: this install was put on an older version on purpose (a downgrade or a rollback), so automatic
// updates stay off until someone updates by hand. A file of its own: versions older than this one never open it, so
// none of them can erase it (install.json and update-state.json are rewritten without keys they do not know).
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { JsonFile } from '../../shared/io/index.js';
import { VERSION_PATTERN } from '../install/layout.js';

export const HoldSchema = z.object({
  /** The version the install was put on. */
  version: z.string().regex(VERSION_PATTERN),
  /** Whether automatic updates were on before the hold: put back when the hold ends. */
  autoUpdateBefore: z.boolean(),
  at: z.string(),
  reason: z.enum(['downgrade', 'rollback']),
  /** config.json from before the downgrade, kept aside while the older version runs (never deleted). */
  settingsAside: z.string().nullable().default(null),
  /** SHA-256 of the config.json put in its place ('none': there was none); tells whether it changed since. */
  settingsPutHash: z.string().nullable().default(null),
});

export type Hold = z.infer<typeof HoldSchema>;

export class HoldFile {
  private readonly store: JsonFile<Hold>;

  constructor(root: string) {
    this.store = new JsonFile(HoldSchema, path.join(root, 'hold.json'));
  }

  /** The hold, or null when there is none (or it cannot be read). */
  read(): Hold | null {
    return this.store.read();
  }

  set(hold: Hold): void {
    this.store.write(hold);
  }

  clear(): void {
    fs.rmSync(this.store.file, { force: true });
  }
}
