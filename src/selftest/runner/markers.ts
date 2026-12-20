// The lines a lane child prints around each suite, so the parent can cut the child's output back into suites.
const RS = '\x1e';

export type Marker =
  | { readonly kind: 'suite'; readonly name: string }
  | {
      readonly kind: 'done';
      readonly name: string;
      readonly checks: number;
      readonly failed: number;
      readonly seconds: number;
      readonly note: string | null;
    };

export function suiteMarker(name: string): string {
  return RS + 'SUITE ' + name;
}

export function doneMarker(name: string, checks: number, failed: number, seconds: number, note?: string): string {
  return RS + 'DONE ' + name + ' ' + checks + ' ' + failed + ' ' + seconds.toFixed(1) + ' ' + (note ?? '-');
}

/** Reads a marker line back; null for any other line. */
export function parseMarkers(line: string): Marker | null {
  const text = line.replace(/\r$/, '');
  if (!text.startsWith(RS)) return null;
  const suite = /^\x1eSUITE (\S+)$/.exec(text);
  if (suite) return { kind: 'suite', name: suite[1] };
  const done = /^\x1eDONE (\S+) (\d+) (\d+) (\d+(?:\.\d+)?) (\S+)$/.exec(text);
  if (!done) return null;
  return {
    kind: 'done',
    name: done[1],
    checks: Number(done[2]),
    failed: Number(done[3]),
    seconds: Number(done[4]),
    note: done[5] === '-' ? null : done[5],
  };
}
