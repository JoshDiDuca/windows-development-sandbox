// The sandbox side of sandbox.clipboard "text": a copy here goes to <data>\clipboard\to-pc.json (the PC's watcher
// decides whether it may land on the PC); the PC's text arrives in to-sandbox.json and is put on this clipboard.
// Pure with ports (clipboard.ts has the real helper). Never logs or keeps the text; log lines carry counts only.
import type { RunDir } from '../../shared/channel/run-dir.js';
import {
  clipboardFile,
  OTHER_FILE,
  putClipboardFileAsync,
  takeClipboardFileAsync,
  type ClipboardFile,
} from '../../shared/clipboard/index.js';

export interface GuestClipboardHelper {
  onChange(listener: (text: string | null) => void): void;
  write(text: string): Promise<boolean>;
  onExit(listener: () => void): void;
  stop(): void;
}

export interface GuestBridgeOptions {
  readonly run: RunDir;
  readonly toPc: boolean;
  readonly toSandbox: boolean;
  readonly open: () => GuestClipboardHelper | null;
  /** True while the helper is still being compiled: a null open() then is a wait, not a failure. */
  readonly building?: () => boolean;
  readonly log: (line: string) => void;
  /** Wait before opening the helper again (default 60 s; tests use a short one). */
  readonly reopenMs?: number;
  /** Wait before asking again while the helper is still being compiled (default 1 s). */
  readonly buildWaitMs?: number;
}

const POLL_MS = 50;
const REOPEN_MS = 60000;
const BUILD_WAIT_MS = 1000;
const MAX_REOPENS = 5;
/** Each kind of problem is logged at most this often. */
const LOG_EVERY_MS = 10 * 60 * 1000;

export class GuestClipboardBridge {
  private helper: GuestClipboardHelper | null = null;
  private timer: NodeJS.Timeout | null = null;
  private reopenTimer: NodeJS.Timeout | null = null;
  private ends = 0;
  private stopped = false;
  private busy = false;
  /** Copies go to the PC one at a time, so an older copy can never land after a newer one. */
  private sending: Promise<unknown> = Promise.resolve();
  private handOffFailures = 0;
  private setFailures = 0;
  private lastHandOffLog = -Infinity;
  private lastSetLog = -Infinity;

  constructor(private readonly o: GuestBridgeOptions) {}

  start(): void {
    this.openHelper();
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.reopenTimer) clearTimeout(this.reopenTimer);
    this.timer = null;
    this.reopenTimer = null;
    this.helper?.stop();
    this.helper = null;
  }

  /** The PC's text, if it sent some: put on this clipboard. */
  async take(): Promise<boolean> {
    // Without a helper the file stays where it is (the PC's text is not thrown away while the helper restarts).
    const helper = this.helper;
    if (!helper || !this.o.toSandbox) return false;
    const taken = await takeClipboardFileAsync(this.o.run.clipboardToSandboxFile);
    if (!taken || taken.kind !== 'text') return false;
    const ok = await helper.write(taken.text);
    if (!ok) {
      this.setFailures++;
      if (Date.now() - this.lastSetLog >= LOG_EVERY_MS) {
        this.lastSetLog = Date.now();
        this.o.log('Clipboard: the helper could not set this clipboard (' + this.setFailures + ').');
      }
    }
    return ok;
  }

  /** A change of this clipboard (null: no text, too big or unreadable: the PC is told it is something else now). */
  changed(text: string | null): void {
    if (!this.o.toPc) return;
    const file: ClipboardFile = (text === null ? null : clipboardFile(text)) ?? OTHER_FILE;
    this.sending = this.sending.then(() => this.hand(file));
  }

  private async hand(file: ClipboardFile): Promise<void> {
    const ok = await putClipboardFileAsync(this.o.run.clipboardToPcFile, file).catch(() => false);
    if (ok) return;
    this.handOffFailures++;
    if (Date.now() - this.lastHandOffLog >= LOG_EVERY_MS) {
      this.lastHandOffLog = Date.now();
      this.o.log('Clipboard: a copy could not be handed to the PC (' + this.handOffFailures + ').');
    }
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.take();
    } catch {
      // Skipped; the next look tries again.
    } finally {
      this.busy = false;
    }
  }

  private openHelper(): void {
    if (this.stopped) return;
    const helper = this.o.open();
    if (!helper) {
      if (this.o.building?.()) {
        // Still compiling: ask again soon, and it does not count as a failure.
        this.scheduleReopen(this.o.buildWaitMs ?? BUILD_WAIT_MS);
        return;
      }
      this.ends++;
      this.o.log('Clipboard: the helper did not start (' + this.ends + ').');
      this.scheduleReopen(this.o.reopenMs ?? REOPEN_MS);
      return;
    }
    helper.onChange((text) => this.changed(text));
    helper.onExit(() => {
      if (this.helper !== helper) return;
      this.helper = null;
      this.ends++;
      this.o.log('Clipboard: the helper ended (' + this.ends + ').');
      this.scheduleReopen(this.o.reopenMs ?? REOPEN_MS);
    });
    this.helper = helper;
  }

  private scheduleReopen(waitMs: number): void {
    if (this.ends > MAX_REOPENS || this.stopped) return;
    this.reopenTimer = setTimeout(() => this.openHelper(), waitMs);
    this.reopenTimer.unref();
  }
}
