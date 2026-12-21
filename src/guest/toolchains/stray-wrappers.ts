// Hand-made wrappers in the persistent tools\bin (written by earlier agents, not by the sandbox) shadow the sandbox's
// own cargo and python, because tools\bin is first on PATH. They are only reported: never renamed or deleted.
import fs from 'node:fs';
import path from 'node:path';

/** The names the sandbox itself never writes into tools\bin (it writes only pnpm, pnpx, yarn and yarnpkg). */
const STRAY = /^(cargo|python|pip[\d.]*|node|npm|npx)(\.cmd|\.exe|\.bat|\.ps1)?$/i;

/** File names in `binDir` that look like another agent's wrapper of cargo, python, pip, node or npm. */
export function findStrayWrappers(binDir: string, list: (dir: string) => readonly string[] = listDir): string[] {
  return list(binDir)
    .filter((name) => STRAY.test(name))
    .sort();
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return []; // no tools\bin yet: nothing to report
  }
}

/** The one boot-summary line for the wrappers found, or null. */
export function strayWrapperLine(binDir: string, names: readonly string[]): string | null {
  if (names.length === 0) return null;
  return (
    'tools\\bin holds hand-made wrappers (' +
    names.map((n) => path.win32.join(binDir, n)).join(', ') +
    "): they shadow the sandbox's own cargo/python (a cargo one sends targets to the share, python may be pinned to an old version); remove them or rename them to .disabled"
  );
}
