// Status files written without blocking and in order (heartbeat, responses, governor status).
import { writeFileAtomicAsync } from './json.js';

interface Entry {
  running: boolean;
  next: string | null;
  waiters: (() => void)[];
}

/**
 * Writes status files without blocking and in order: one write per file at a time; while one runs, only the newest
 * waiting text is kept (an older status is never written after a newer one).
 */
export class CoalescingWriter {
  private readonly files = new Map<string, Entry>();

  constructor(private readonly onError: (file: string, error: unknown) => void) {}

  /** Queues `text` for `file`; resolves when this text or a newer one is on disk (never rejects). */
  write(file: string, text: string): Promise<void> {
    return new Promise<void>((resolve) => {
      let entry = this.files.get(file);
      if (!entry) {
        entry = { running: false, next: null, waiters: [] };
        this.files.set(file, entry);
      }
      entry.next = text;
      entry.waiters.push(resolve);
      if (!entry.running) {
        entry.running = true;
        void this.drain(file, entry);
      }
    });
  }

  writeJson(file: string, value: unknown): Promise<void> {
    return this.write(file, JSON.stringify(value, null, 2) + '\n');
  }

  /** The one real write (a seam for tests that count them). */
  protected store(file: string, text: string): Promise<void> {
    return writeFileAtomicAsync(file, text);
  }

  private async drain(file: string, entry: Entry): Promise<void> {
    while (entry.next !== null) {
      const text = entry.next;
      entry.next = null;
      const waiters = entry.waiters.splice(0);
      try {
        await this.store(file, text);
      } catch (e) {
        this.onError(file, e);
      }
      for (const waiter of waiters) waiter();
    }
    this.files.delete(file);
  }
}
