// The MSYS runtime Git Bash needs to delete, rename and edit files in place on mapped folders.

/**
 * 3.4.9 (Git 2.43) cannot unlink or rename on mapped folders (they claim POSIX semantics); 3.6.12 (Git 2.56.1) can:
 * measured 2026-12-20.
 */
export const MIN_MSYS_RUNTIME = [3, 6] as const;

const parseRelease = (unameRelease: string): { major: number; minor: number } | null => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(unameRelease.trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
};

/** `uname -r` output of Git's usr\bin\uname.exe (`3.4.9-be826601df87.x86_64`): is the runtime new enough? */
export function msysRuntimeOk(unameRelease: string): boolean {
  const v = parseRelease(unameRelease);
  if (!v) return false;
  return v.major > MIN_MSYS_RUNTIME[0] || (v.major === MIN_MSYS_RUNTIME[0] && v.minor >= MIN_MSYS_RUNTIME[1]);
}

/**
 * A runtime that was read and is too old. An unreadable one (uname blocked or broken) is not "old": replacing a Git
 * because it could not be asked would download PortableGit on every boot.
 */
export function msysRuntimeOld(unameRelease: string): boolean {
  return parseRelease(unameRelease) !== null && !msysRuntimeOk(unameRelease);
}
