// Pure rules for cargo on the sandbox: where "auto" builds, and which caps an old config.toml loses. (No imports of
// runtime code: the self-test loads this file.)
import type { Toolchains } from '../../../core/types.js';

/**
 * "auto" (the default): always build on the sandbox's own disk. The build trimmer (daemon/build-trim.ts) frees
 * space when C: runs low; a target on the mapped workspace once stalled the share and ended the sandbox. Other values
 * stay as set.
 */
export function resolveTargetDir(rust: Toolchains['rust']): Toolchains['rust'] {
  return rust.targetDir === 'auto' ? { ...rust, targetDir: 'local' } : rust;
}

export const CAPS_REMOVED_NOTE =
  '# jobs / incremental removed by windows-development-sandbox: builds use every processor, as on your PC (backup: config.toml.before-parity)';

/**
 * Removes the caps an older sandbox (or an agent by hand) put in `[build]` of cargo's config.toml: `jobs = <n>` and
 * `incremental = false`, with the comment lines directly above each, and adds one note under `[build]`. Returns null
 * when there is nothing to remove (so its own output gives null).
 */
export function stripBuildCaps(text: string): string | null {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const isCap = (line: string): boolean => /^\s*(jobs\s*=\s*\d+|incremental\s*=\s*false)\s*(#.*)?$/.test(line);
  const drop = new Set<number>();
  let inBuild = false;
  let buildAt = -1;
  lines.forEach((line, i) => {
    const header = /^\s*(\[\[?)\s*([^\]]*?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (header) {
      inBuild = header[1] === '[' && header[2] === 'build';
      if (inBuild && buildAt < 0) buildAt = i;
      return;
    }
    if (!inBuild || !isCap(line)) return;
    drop.add(i);
    for (let j = i - 1; j > buildAt && /^\s*#/.test(lines[j]) && !drop.has(j); j--) drop.add(j);
  });
  if (!drop.size) return null;
  const kept: string[] = [];
  lines.forEach((line, i) => {
    if (drop.has(i)) return;
    kept.push(line);
    if (i === buildAt) kept.push(CAPS_REMOVED_NOTE);
  });
  return kept.join(eol);
}

/** The build disk's Rust folder (a folder per checkout, like `C:\nvm\cargo-target`). */
export const DISK_CARGO_TARGETS = 'C:\\BuildDisk\\cargo-target';

/**
 * Where "local" Rust targets go for a NEW shell: on the build disk once it is ready, else on the
 * sandbox's own disk. `markerPresent` is the disk's own marker folder (written when the attach finished), so a status
 * left at "preparing" by a failed attach never sends builds to a missing folder. A shell already running keeps the
 * base it started with (the environment is fixed per shell).
 */
export function chooseLocalBase(
  diskState: 'ready' | 'preparing' | 'off' | 'failed' | null,
  markerPresent: boolean,
  localBase: string,
): { readonly base: string; readonly onDisk: boolean } {
  // Only "ready": while the disk is preparing, paused for space or failed, new builds stay on C:.
  const usable = diskState === 'ready' && markerPresent;
  return usable ? { base: DISK_CARGO_TARGETS, onDisk: true } : { base: localBase, onDisk: false };
}
