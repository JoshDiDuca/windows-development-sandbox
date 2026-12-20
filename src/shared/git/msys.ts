// The MSYS runtime Git Bash needs to delete, rename and edit files in place on mapped folders.

/**
 * 3.4.9 (Git 2.43) cannot unlink or rename on mapped folders (they claim POSIX semantics); 3.6.12 (Git 2.56.1) can:
 * measured 2026-12-20.
 */
export const MIN_MSYS_RUNTIME = [3, 6] as const;

/** `uname -r` output of Git's usr\bin\uname.exe (`3.4.9-be826601df87.x86_64`): is the runtime new enough? */
export function msysRuntimeOk(unameRelease: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(unameRelease.trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > MIN_MSYS_RUNTIME[0] || (major === MIN_MSYS_RUNTIME[0] && minor >= MIN_MSYS_RUNTIME[1]);
}
