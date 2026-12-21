// Hand-made wrappers in the persistent tools\bin (written by earlier agents, not by the sandbox) shadow the sandbox's
// own cargo and python, because tools\bin is first on PATH. The boot renames the small text ones (no extension, .cmd,
// .bat, .ps1; under 8 KB) to `<name>.disabled`, kept and easy to undo. Programs (.exe) are only reported.
import fs from 'node:fs';
import path from 'node:path';

/** The names the sandbox itself never writes into tools\bin (it writes only pnpm, pnpx, yarn and yarnpkg). */
const STRAY = /^(cargo|python|pip[\d.]*|node|npm|npx)(\.cmd|\.exe|\.bat|\.ps1)?$/i;
const TEXT_EXTENSIONS = new Set(['', '.cmd', '.bat', '.ps1']);
const MAX_WRAPPER_BYTES = 8 * 1024;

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

function reason(name: string): string {
  const base = name.toLowerCase().replace(/\.(cmd|exe|bat|ps1)$/, '');
  if (base === 'cargo') return 'it sent Rust builds to the share';
  if (base === 'python') return 'it pinned python to one version';
  return "it shadowed the sandbox's own " + base;
}

/** The first of `<name>.disabled`, `<name>.disabled-2`, ... that does not exist yet (mapped folders refuse rename-over). */
function freeName(binDir: string, name: string): string {
  let target = name + '.disabled';
  for (let n = 2; fs.existsSync(path.join(binDir, target)); n++) target = name + '.disabled-' + n;
  return target;
}

async function isTextWrapper(file: string): Promise<boolean> {
  if (!TEXT_EXTENSIONS.has(path.extname(file).toLowerCase())) return false;
  return (await fs.promises.stat(file)).size < MAX_WRAPPER_BYTES;
}

export interface StrayReport {
  /** One boot-summary line per file renamed or left alone. */
  readonly lines: string[];
  /** Renames that failed (the file stays; the next boot tries again). */
  readonly warnings: string[];
}

/** Renames each small text wrapper to `<name>.disabled`; programs are only reported. Never throws. */
export async function disableStrayWrappers(binDir: string, names: readonly string[]): Promise<StrayReport> {
  const report: StrayReport = { lines: [], warnings: [] };
  for (const name of names) {
    const file = path.join(binDir, name);
    try {
      if (!(await isTextWrapper(file))) {
        report.lines.push(
          'tools\\bin\\' +
            name +
            " shadows the sandbox's own tool (" +
            reason(name) +
            '); it is a program, so it was left as it is',
        );
        continue;
      }
      const target = freeName(binDir, name);
      await fs.promises.rename(file, path.join(binDir, target));
      report.lines.push(
        'Renamed tools\\bin\\' + name + ' to ' + target + ': ' + reason(name) + ' (rename it back to undo)',
      );
    } catch (e) {
      report.warnings.push(
        'Could not rename tools\\bin\\' + name + ': ' + (e instanceof Error ? e.message : String(e)),
      );
    }
  }
  return report;
}
