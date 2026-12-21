// Has a NEWER version than this one run on this PC? Then the settings file may hold settings this version does not know
// (the newer one wrote them), and ignoring those is right. Without that, an unknown setting is a typo, and a typo in a
// protection (`networkng: false`) must fail, never start a sandbox on the default. Read lazily: only when a settings
// file has an unknown key.
import fs from 'node:fs';
import path from 'node:path';
import { InstallLayout, compareVersions, readManifest, snapshotsDir } from '../install/index.js';
import { HoldFile } from './hold.js';
import { UpdateStateFile } from './update-state.js';

export function newerVersionHere(packageRoot: string, userDir: string, version: string): boolean {
  try {
    const layout = InstallLayout.detect(packageRoot);
    if (layout) {
      if (new HoldFile(layout.root).read()) return true;
      const previous = new UpdateStateFile(layout.root).read().previous;
      if (previous && compareVersions(previous, version) > 0) return true;
      if (layout.installedVersions().some((v) => compareVersions(v, version) > 0)) return true;
    }
    const root = snapshotsDir(userDir);
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const from = readManifest(path.join(root, entry.name))?.from;
      if (from && /^\d+\.\d+\.\d+$/.test(from) && compareVersions(from, version) > 0) return true;
    }
  } catch {
    // No install record or snapshot folder: nothing says a newer version was here.
  }
  return false;
}
