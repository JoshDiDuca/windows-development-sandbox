// Which session files belong to the sandbox that runs now. A closed or crashed sandbox leaves its session files
// saying "running"; only the sessions of the current launch id are live. The one filter every surface uses.
import type { SessionStatus } from '../../core/types.js';

/** The session is live: it belongs to the sandbox running now (`launchId` of its status) and has not ended. */
export function isLiveSession(s: Pick<SessionStatus, 'launchId' | 'phase'>, launchId: string | undefined): boolean {
  return launchId !== undefined && s.launchId === launchId && (s.phase === 'running' || s.phase === 'starting');
}

/** The sessions of the sandbox running now that have not ended; none when no sandbox runs (`launchId` undefined). */
export function liveSessions<T extends Pick<SessionStatus, 'launchId' | 'phase'>>(
  sessions: readonly T[],
  launchId: string | undefined,
): T[] {
  return sessions.filter((s) => isLiveSession(s, launchId));
}

/** A session file that still says it runs, though its sandbox is gone, is shown as ended. */
export function settleSession<T extends Pick<SessionStatus, 'launchId' | 'phase'>>(
  s: T,
  launchId: string | undefined,
): T {
  const claimsToRun = s.phase === 'running' || s.phase === 'starting';
  return claimsToRun && !isLiveSession(s, launchId) ? { ...s, phase: 'exited' } : s;
}
