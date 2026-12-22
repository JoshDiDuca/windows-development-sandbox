// The sandbox side of sandbox.clipboard "text": keeps ClipboardBridge.exe running, which listens for the PC's helper
// and does the copying. Pure with ports (clipboard.ts has the real helper). No text passes here; log lines are counts.

export interface GuestClipboardHelper {
  onLine(listener: (line: string) => void): void;
  onExit(listener: () => void): void;
  stop(): void;
}

export interface GuestBridgeOptions {
  readonly open: () => GuestClipboardHelper | null;
  readonly log: (line: string) => void;
  /** Wait before opening the helper again (default 60 s; tests use a short one). */
  readonly reopenMs?: number;
  /** How long the PC may take to connect before the log says so (default 2 minutes). */
  readonly expectMs?: number;
}

const REOPEN_MS = 60000;
const EXPECT_MS = 120000;
const MAX_REOPENS = 5;
/** Each kind of problem is logged at most this often. */
const LOG_EVERY_MS = 10 * 60 * 1000;

export class GuestClipboardBridge {
  private helper: GuestClipboardHelper | null = null;
  private reopenTimer: NodeJS.Timeout | null = null;
  private expectTimer: NodeJS.Timeout | null = null;
  private ends = 0;
  private stopped = false;
  private readonly missed = { late: 0, nolink: 0 };
  private readonly lastLog = { late: -Infinity, nolink: -Infinity };

  constructor(private readonly o: GuestBridgeOptions) {}

  start(): void {
    this.expectPc();
    this.openHelper();
  }

  stop(): void {
    this.stopped = true;
    if (this.reopenTimer) clearTimeout(this.reopenTimer);
    if (this.expectTimer) clearTimeout(this.expectTimer);
    this.helper?.stop();
    this.helper = null;
  }

  /** Says once when the PC does not connect (its helper does not run, or is of another version). */
  private expectPc(): void {
    if (this.expectTimer) clearTimeout(this.expectTimer);
    this.expectTimer = setTimeout(
      () =>
        this.o.log(
          "Clipboard: this PC's clipboard helper is not connected, so nothing is copied between the PC and the sandbox. Copy and paste inside the sandbox works.",
        ),
      this.o.expectMs ?? EXPECT_MS,
    );
    this.expectTimer.unref();
  }

  private line(line: string): void {
    if (line === 'linked' && this.expectTimer) clearTimeout(this.expectTimer);
    else if (line === 'unlinked') this.expectPc();
    else if (line === 'stat late') this.pasteMissed('late', 'the PC did not answer in time');
    else if (line === 'stat nolink') this.pasteMissed('nolink', 'the PC is not connected');
  }

  private pasteMissed(kind: 'late' | 'nolink', why: string): void {
    this.missed[kind]++;
    if (Date.now() - this.lastLog[kind] < LOG_EVERY_MS) return;
    this.lastLog[kind] = Date.now();
    this.o.log('Clipboard: a paste got nothing, because ' + why + ' (' + this.missed[kind] + ').');
  }

  private openHelper(): void {
    if (this.stopped) return;
    const helper = this.o.open();
    if (!helper) {
      this.ended('did not start');
      return;
    }
    this.helper = helper;
    helper.onLine((line) => this.line(line));
    helper.onExit(() => {
      if (this.helper !== helper) return;
      this.helper = null;
      this.expectPc();
      this.ended('ended');
    });
  }

  private ended(what: string): void {
    this.ends++;
    this.o.log('Clipboard: the helper ' + what + ' (' + this.ends + ').');
    if (this.ends > MAX_REOPENS) return;
    this.reopenTimer = setTimeout(() => this.openHelper(), this.o.reopenMs ?? REOPEN_MS);
    this.reopenTimer.unref();
  }
}
