// A run must never change this machine's PATH (HKLM and HKCU Environment): a test that did left its temp folders in
// it, until cmd.exe could no longer find programs (PATH past 8191 characters). The runner takes a snapshot before the
// suites and compares after; a difference fails the run and names the added folders.
import { execFile } from 'node:child_process';
import { SYSTEM } from '../../shared/system.js';

const KEYS = ['HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment', 'HKCU\\Environment'] as const;

/** The Path value of a registry key (`reg query` output); empty when it cannot be read. */
function readPath(key: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(SYSTEM.reg(), ['query', key, '/v', 'Path'], { windowsHide: true, timeout: 15_000 }, (error, stdout) => {
      resolve(error ? '' : String(stdout));
    });
  });
}

/** The PATH folders in `after` that `before` lacks (both are `reg query` outputs). */
export function addedPathFolders(before: string, after: string): string[] {
  const split = (text: string): string[] =>
    (/REG_(?:EXPAND_)?SZ\s+(.*)$/m.exec(text)?.[1] ?? '').split(';').filter(Boolean);
  const known = new Set(split(before).map((f) => f.toLowerCase()));
  return split(after).filter((f) => !known.has(f.toLowerCase()));
}

/** Takes the snapshot; the returned function says what changed since (empty list: nothing). */
export async function watchMachinePath(): Promise<() => Promise<string[]>> {
  if (process.platform !== 'win32') return () => Promise.resolve([]);
  const before = await Promise.all(KEYS.map(readPath));
  return async () => {
    const after = await Promise.all(KEYS.map(readPath));
    return KEYS.flatMap((_, i) => (before[i] && after[i] ? addedPathFolders(before[i], after[i]) : []));
  };
}
