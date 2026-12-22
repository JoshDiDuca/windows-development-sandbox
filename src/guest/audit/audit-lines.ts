// Audit lines waiting for their next file: one file per interval (or as soon as a file is full), so a burst of events
// reaches the share as a few files. Nothing is waiting and no timer runs while nothing happens. Pure with ports.

export const LINES_PER_FILE = 2000;

export interface AuditLinePorts {
  write(text: string): Promise<void>;
  warn(error: unknown): void;
  later(work: () => void): void;
}

export class AuditLines {
  private waiting: string[] = [];
  private armed = false;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly ports: AuditLinePorts) {}

  /** Returns once no more than one file's worth is held, so the reader waits while the share is slow. */
  async add(lines: readonly string[]): Promise<void> {
    for (const line of lines) {
      this.waiting.push(line);
      if (this.waiting.length >= LINES_PER_FILE) await this.flush();
    }
    if (this.waiting.length && !this.armed) {
      this.armed = true;
      this.ports.later(() => {
        this.armed = false;
        void this.flush();
      });
    }
  }

  flush(): Promise<void> {
    const lines = this.waiting.splice(0);
    if (lines.length)
      this.writing = this.writing
        .then(() => this.ports.write(lines.join('\n') + '\n'))
        .catch((e: unknown) => this.ports.warn(e));
    return this.writing;
  }
}
