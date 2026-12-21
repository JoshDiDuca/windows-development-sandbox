// Which parts an already-installed portable MSVC tree still needs for Debug programs (decision only, no I/O).

/** Bumped when the top-up changes: a failed attempt is tried again once per revision, not at every boot. */
export const TOPUP_REVISION = 1;

/** The vsix part that holds the debug C++ runtime (VCRUNTIME140D.dll & co.). */
export const CRT_PART = 'crt.redist.x64.base';
/** The SDK msi that holds ucrtbased.dll. */
export const UCRT_MSI = 'Universal CRT Tools x64-x64_en-us.msi';

export interface DebugState {
  /** vcruntime140d.dll is in the tree. */
  readonly hasCrt: boolean;
  /** ucrtbased.dll is in the tree. */
  readonly hasUcrt: boolean;
  /** The revision of the last top-up that was tried (and failed), null when none. */
  readonly failedRevision: number | null;
}

export interface TopUpPlan {
  readonly vsixParts: readonly string[];
  readonly msis: readonly string[];
}

/** What to fetch; null when nothing is missing or this revision already failed once. */
export function planDebugTopUp(state: DebugState): TopUpPlan | null {
  if (state.hasCrt && state.hasUcrt) return null;
  if (state.failedRevision === TOPUP_REVISION) return null;
  return { vsixParts: state.hasCrt ? [] : [CRT_PART], msis: state.hasUcrt ? [] : [UCRT_MSI] };
}
