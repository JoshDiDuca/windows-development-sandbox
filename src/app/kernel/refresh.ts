// Which queries the web reads again after an operation ran: the ones it says it changes, the ones the open page shows,
// and the sessions list (the sidebar's count) after a sessions operation. Nothing else is fetched, so a click does not
// make every mounted view and the sidebar read again. Pure: the browser and the tests use the same function.

/** The part of an operation this needs. */
export interface RefreshOperation {
  readonly id: string;
  readonly affects?: readonly string[];
}

/** The query that backs the sidebar's session count. */
export const SESSIONS_QUERY = 'sessions.list';

/**
 * The query ids to read again, without repeats, in a stable order. `mountedQueryIds` are the queries some component
 * follows right now: one that nobody follows is read when it is next shown (a fetch starts then), so it is not listed.
 */
export function queriesToRefresh(
  op: RefreshOperation,
  mountedQueryIds: readonly string[],
  currentViewQueryIds: readonly string[],
): string[] {
  const wanted = new Set<string>([...(op.affects ?? []), ...currentViewQueryIds]);
  if (op.id.startsWith('sessions.')) wanted.add(SESSIONS_QUERY);
  const mounted = new Set(mountedQueryIds);
  return [...wanted].filter((id) => mounted.has(id)).sort();
}
