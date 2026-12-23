// What happened around one freeze, in a file of its own beside its record: the minutes before it, its start, and what
// came after. Written from the front and never rotated, so nothing that follows can push the start out. The sandbox's
// lines and this PC's have separate room: a sandbox that says a lot cannot keep the PC's verdicts out.
import fs from 'node:fs';
import path from 'node:path';

const BEFORE_MS = 10 * 60_000;
/** Room for the lines kept in memory: programs apart, a build starts hundreds a minute. */
const BEFORE_BYTES = { flight: 128 * 1024, programs: 256 * 1024 } as const;
/** Room for what is written after the start. */
const AFTER_BYTES = { pc: 128 * 1024, sandbox: 512 * 1024 } as const;

export type LineSource = keyof typeof AFTER_BYTES;
export type LineTopic = keyof typeof BEFORE_BYTES;

interface Kept {
  readonly clock: number;
  readonly order: number;
  readonly line: string;
}

const stamped = (text: string, at: number): string =>
  new Date(at).toISOString() + ' ' + text.replace(/[\r\n]+/g, ' ') + '\n';

/** The last ten minutes of lines, in memory, for the freeze that may come. */
export class RecentLines {
  private readonly kept: Record<LineTopic, Kept[]> = { flight: [], programs: [] };
  private readonly bytes: Record<LineTopic, number> = { flight: 0, programs: 0 };
  private order = 0;

  /** `at`: the time of day in the line; `clock`: a clock nobody sets, for how old it is. */
  add(texts: readonly string[], at: number, clock: number, topic: LineTopic): void {
    const kept = this.kept[topic];
    for (const text of texts) {
      const line = stamped(text, at);
      kept.push({ clock, order: this.order++, line });
      this.bytes[topic] += Buffer.byteLength(line);
    }
    let old = 0;
    for (; old < kept.length; old++) {
      const first = kept[old]!;
      if (clock - first.clock <= BEFORE_MS && this.bytes[topic] <= BEFORE_BYTES[topic]) break;
      this.bytes[topic] -= Buffer.byteLength(first.line);
    }
    if (old) kept.splice(0, old);
  }

  /** In the order they came. */
  text(): string {
    return [...this.kept.flight, ...this.kept.programs]
      .sort((a, b) => a.order - b.order)
      .map((k) => k.line)
      .join('');
  }
}

export class IncidentLog {
  private readonly left: Record<LineSource, number> = { ...AFTER_BYTES };
  private last = '';

  /** Starts the file with what came before; one that is there already (the helper was restarted) goes on. */
  constructor(
    private readonly file: string,
    before: string,
  ) {
    let written = 0;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      written = fs.statSync(file).size;
    } catch {
      // Not there yet: a new freeze.
    }
    if (written === 0) this.append(before);
    // Who wrote what is not known any more, so all of it counts for the sandbox.
    else this.left.sandbox -= written;
  }

  add(texts: readonly string[], at: number, source: LineSource): void {
    let block = '';
    for (const text of texts) {
      if (this.left[source] <= 0) break;
      // A line the flight log folds is not news here either.
      if (text === this.last) continue;
      this.last = text;
      const line = stamped(text, at);
      this.left[source] -= Buffer.byteLength(line);
      block += line;
      if (this.left[source] <= 0) block += stamped('(this file is full: no more lines of the ' + source + ')', at);
    }
    if (block) this.append(block);
  }

  private append(text: string): void {
    try {
      fs.appendFileSync(this.file, text);
    } catch {
      // The log is a courtesy: never a reason to fail.
    }
  }
}
