// The lanes of a commit graph, worked out once here so every surface draws the same picture. Pure: commits newest
// first in, one row per commit out.

export interface GraphCommit {
  readonly oid: string;
  readonly parents: readonly string[];
}

export interface GraphEdge {
  /** The lane this line leaves in this row. */
  readonly from: number;
  /** The lane it enters in the next row. */
  readonly to: number;
}

export interface GraphRow {
  readonly oid: string;
  /** The lane the commit's dot is in. */
  readonly lane: number;
  /** Other lanes that end at this commit from above (several children). */
  readonly ends: readonly number[];
  /** Lines down to the next row: the commit's parents and the lanes that pass by. */
  readonly edges: readonly GraphEdge[];
  /** Most lanes in use in this row (for the width). */
  readonly width: number;
}

/** Lays out up to `limit` commits. A parent outside the list simply continues down as a lane. */
export function layoutGraph(commits: readonly GraphCommit[], limit = 1000): GraphRow[] {
  const rows: GraphRow[] = [];
  // columns[i] = the oid lane i is waiting for, or null when free.
  const columns: (string | null)[] = [];
  const free = (): number => {
    const at = columns.indexOf(null);
    if (at >= 0) return at;
    columns.push(null);
    return columns.length - 1;
  };
  for (const commit of commits.slice(0, limit)) {
    const waiting = columns.flatMap((c, i) => (c === commit.oid ? [i] : []));
    const lane = waiting.length > 0 ? waiting[0] : free();
    const ends = waiting.slice(1);
    const width = Math.max(columns.length, lane + 1);
    // Lanes that were occupied above this row and carry on past it (not this commit's, not ended here).
    const passing = columns.flatMap((c, i) => (c !== null && i !== lane && !ends.includes(i) ? [i] : []));
    for (const i of ends) columns[i] = null;
    const edges: GraphEdge[] = [];
    columns[lane] = null;
    commit.parents.forEach((parent, n) => {
      let to = columns.indexOf(parent);
      if (to < 0) {
        to = n === 0 ? lane : free();
        columns[to] = parent;
      }
      edges.push({ from: lane, to });
    });
    for (const i of passing) edges.push({ from: i, to: i });
    while (columns.length > 0 && columns[columns.length - 1] === null) columns.pop();
    rows.push({ oid: commit.oid, lane, ends, edges, width });
  }
  return rows;
}
