// Puts a waiting agent update (<exe>.new) in the program's place. Pure apart from the files it is given, so tests can
// run it in a temp folder with a failing rename.
import fs from 'node:fs';

/**
 * True when the update went in. The old program moves aside first (on the data share a program in use may refuse, and
 * rename-over is refused) and comes back if the new one cannot go in: a session start never finds no program, and
 * this never throws. `failed` hears why an update that was ready could not go in.
 */
export function swapPendingUpdate(
  exe: string,
  pending: string,
  rename: (from: string, to: string) => void = fs.renameSync,
  failed: (why: string) => void = () => undefined,
): boolean {
  if (!fs.existsSync(pending)) return false;
  const aside = exe + '.old-' + process.pid + '-' + Date.now().toString(36);
  const moved = fs.existsSync(exe);
  try {
    if (moved) rename(exe, aside);
  } catch {
    return false; // the share refused (a copy runs): the next start takes the update
  }
  try {
    rename(pending, exe);
  } catch (e) {
    try {
      if (moved) rename(aside, exe);
    } catch {
      // Nothing more to do here: the next start installs the agent again.
    }
    failed(e instanceof Error ? e.message : String(e));
    return false;
  }
  try {
    fs.rmSync(aside, { force: true });
  } catch {
    // Still in use or being scanned: the boot's leftover sweep removes it later.
  }
  return true;
}
