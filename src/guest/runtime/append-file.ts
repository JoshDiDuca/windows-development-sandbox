// A log file appended to in batches without blocking. A batch already handed to the OS may land after flushSync at
// exit (acceptable: it is a log). No handle is kept open: other processes read and rotate these logs.
import fs from 'node:fs';

export class AppendFile {
  private queue: string[] = [];
  private queuedBytes = 0;
  private dropped = 0;
  private writing = false;

  constructor(
    private readonly file: string,
    private readonly maxQueuedBytes = 4 * 1024 * 1024,
  ) {}

  append(text: string): void {
    this.queue.push(text);
    this.queuedBytes += text.length;
    if (this.queuedBytes > this.maxQueuedBytes) {
      while (this.queue.length > 1 && this.queuedBytes > this.maxQueuedBytes / 2) {
        this.queuedBytes -= this.queue.shift()!.length;
        this.dropped++;
      }
    }
    if (!this.writing) void this.drain();
  }

  /** Writes what is queued now, synchronously (process exit). */
  flushSync(): void {
    if (this.queue.length === 0) return;
    const text = this.queue.splice(0).join('');
    this.queuedBytes = 0;
    try {
      fs.appendFileSync(this.file, text);
    } catch {
      /* exiting: logging must never break the end */
    }
  }

  private async drain(): Promise<void> {
    this.writing = true;
    try {
      while (this.queue.length > 0) {
        const notice = this.dropped
          ? '[' + this.dropped + ' log lines dropped while the log folder did not answer]\n'
          : '';
        const chunk = notice + this.queue.splice(0).join('');
        this.queuedBytes = 0;
        this.dropped = 0;
        try {
          await fs.promises.appendFile(this.file, chunk);
        } catch {
          /* the chunk is dropped: logging must never break the run */
        }
      }
    } finally {
      this.writing = false;
    }
  }
}
