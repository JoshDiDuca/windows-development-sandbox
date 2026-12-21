// The rescue copy: <root>\rescue\install.ps1 (the installer, which switches versions without running any installed
// one) and <root>\bin\sandbox-rescue.cmd, which runs it. The copy is made from a version that was just verified, and a
// copy of the same or a newer generation is never replaced by an older one.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks } from '../../core/util/index.js';
import { writeFileAtomic } from '../../shared/io/index.js';
import type { InstallLayout } from './layout.js';
import { rescueShimText } from './shims.js';

/** The `# rescue-generation: N` line of the script, or null when it has none. */
export function rescueGeneration(text: string): number | null {
  const match = /^# rescue-generation: (\d{1,6})[ \t]*\r?$/m.exec(text);
  return match ? Number(match[1]) : null;
}

const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

export interface RescueResult {
  /** The rescue script was copied (false: the package has none, or the copy here is newer). */
  readonly copied: boolean;
  /** sandbox-rescue.cmd is in place (needs a rescue script). */
  readonly shim: boolean;
}

/** Copies the package's scripts\install.ps1 into <root>\rescue and writes the sandbox-rescue shim. */
export function installRescue(layout: InstallLayout, version: string): RescueResult {
  const rescueDir = path.join(layout.root, 'rescue');
  const copy = path.join(rescueDir, 'install.ps1');
  assertNoLinks(layout.root, rescueDir);
  assertNoLinks(layout.root, layout.binDir);
  const source = readText(path.join(layout.packageDir(version), 'scripts', 'install.ps1'));
  let copied = false;
  if (source !== null) {
    const generation = rescueGeneration(source);
    const have = readText(copy);
    const haveGeneration = have === null ? null : rescueGeneration(have);
    if (generation !== null && (haveGeneration === null || generation >= haveGeneration)) {
      writeFileAtomic(copy, source);
      copied = true;
    }
  }
  const shim = fs.existsSync(copy);
  if (shim) writeFileAtomic(path.join(layout.binDir, 'sandbox-rescue.cmd'), rescueShimText());
  return { copied, shim };
}

/** Is there a rescue copy? */
export function hasRescue(layout: InstallLayout): boolean {
  return fs.existsSync(path.join(layout.root, 'rescue', 'install.ps1'));
}
