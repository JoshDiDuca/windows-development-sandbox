export type { GitState, RepoFinding, RepoSnapshot } from './types.js';
export { RepoGuard } from './repo-guard.js';
export { RepoGuardStore, type RecordedFinding } from './store.js';
export { clearStaleLocks, leftByRun, type Ran } from './stale-locks.js';
export { RISKY, isMarked, markFromSandbox, watchAndMark, type Marking } from './mark-of-the-web.js';
export { LONGEST_WAIT_MS, MissedChanges, QUIET_MS, TIME_MARGIN_MS } from './missed-changes.js';
export { watchedProjects, watchProject } from './project-watch.js';
export { readDataSize, readMarkedProjects, saveDataSize, saveMarkedProjects } from './watch-state.js';
