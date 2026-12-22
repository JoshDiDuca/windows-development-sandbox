// A log of this PC's helper: a timestamp per line, repeats folded ("same as above, 14 times"), and bounded (the file
// becomes <file>.1 past its limit).
import fs from 'node:fs';
import path from 'node:path';
import { rotateLog } from '../../shared/io/index.js';

const MAX_BYTES = 1024 * 1024;
const MAX_LINE = 1024;
/** A line that keeps repeating is still counted out this often, so its count is not lost with the process. */
const FOLD_MS = 10 * 60 * 1000;

export class HostLog {
  private last = '';
  private repeats = 0;
  private since = 0;

  constructor(
    readonly file: string,
    private readonly maxBytes: number = MAX_BYTES,
  ) {}

  line(text: string, at: Date = new Date()): void {
    const clean = text.replace(/[\r\n]+/g, ' ').slice(0, MAX_LINE);
    if (clean === this.last && at.getTime() - this.since < FOLD_MS) {
      this.repeats++;
      return;
    }
    this.flush(at);
    this.last = clean;
    this.since = at.getTime();
    this.write(clean, at);
  }

  /** Writes how often the last line came again. */
  flush(at: Date = new Date()): void {
    if (this.repeats > 0) this.write('same as above, ' + this.repeats + (this.repeats === 1 ? ' time' : ' times'), at);
    this.repeats = 0;
  }

  /** Many different lines in one write, none folded. */
  lines(texts: readonly string[], at: Date = new Date()): void {
    if (!texts.length) return;
    this.flush(at);
    this.last = '';
    const stamp = '\n' + at.toISOString() + ' ';
    this.write(texts.map((t) => t.replace(/[\r\n]+/g, ' ').slice(0, MAX_LINE)).join(stamp), at);
  }

  private write(text: string, at: Date): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      rotateLog(this.file, this.maxBytes);
      fs.appendFileSync(this.file, at.toISOString() + ' ' + text + '\n');
    } catch {
      // The log is a courtesy: never a reason to fail.
    }
  }
}
