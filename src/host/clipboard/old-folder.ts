// Up to 1.42 copied text travelled through <data>\clipboard. Nothing uses that folder now; a launch removes what an
// older version left there, because it may still hold a copy.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks } from '../../core/util/index.js';

export function removeOldClipboardFolder(dataPath: string): void {
  const dir = path.join(dataPath, 'clipboard');
  try {
    assertNoLinks(dataPath, dir);
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // A planted link: left alone, nothing reads it.
  }
}
