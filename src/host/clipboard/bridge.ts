// The PC side of sandbox.clipboard "text", run by the background watcher while the sandbox runs: keeps the PC's helper
// (port.ts) running and connected to the sandbox's. The helper decides what may be copied and carries the text
// (native/csharp/HostTools/HostClipboard.cs); this file only counts. No file is used for it, in either direction.
import { RunDir } from '../../shared/channel/run-dir.js';
import { isSandboxAddress } from '../channel/index.js';
import type { HostClipboardPort } from './port.js';
import type { ClipboardSettings } from './settings.js';

export interface HostBridgeOptions {
  readonly dataPath: string;
  readonly settings: ClipboardSettings;
  readonly open: () => HostClipboardPort | null;
  readonly note: (line: string) => void;
  /** The sandbox's address on this PC's Hyper-V network, once it has one (default: from its status). */
  readonly address?: () => Promise<string | null>;
  /** The waits below, shorter in tests. */
  readonly delays?: Partial<BridgeDelays>;
}

interface BridgeDelays {
  /** Before connecting again, by consecutive failures (the last one repeats): a sandbox boots for minutes. */
  readonly connect: readonly number[];
  /** What answered is not this launch's helper of this version: that does not change by itself. */
  readonly refused: number;
  /** Before opening the helper again after it ended, by consecutive endings (the last one repeats). */
  readonly reopen: readonly number[];
}

const DELAYS: BridgeDelays = {
  connect: [1000, 2000, 5000, 10000],
  refused: 60000,
  reopen: [1000, 5000, 30000, 60000],
};
/** The address is looked up again after this many failures in a row (Windows may have given the sandbox another). */
const ADDRESS_EVERY = 6;
/** A helper or connection that lasted this long was healthy: the next ending starts the delays again. */
const HEALTHY_MS = 60000;
const NOTE_EVERY_MS = 60000;

function delayOf(delays: readonly number[], failures: number): number {
  return delays[Math.min(failures, delays.length) - 1] ?? delays[0]!;
}

export class HostClipboardBridge {
  private readonly delays: BridgeDelays;
  private port: HostClipboardPort | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private openedAt = 0;
  private endings = 0;
  private linkedAt = -Infinity;
  private failures = 0;
  private ip: string | null = null;
  private refusedNoted = false;
  private noPortNoted = false;
  private refusedUnnoted = 0;
  private lastRefusedNote = -Infinity;
  private lastTooBigNote = -Infinity;
  private readonly counts = { copied: 0, sent: 0, refused: 0, older: 0, failed: 0 };

  constructor(private readonly o: HostBridgeOptions) {
    this.delays = { ...DELAYS, ...o.delays };
  }

  start(): void {
    if (!this.o.settings.link) {
      this.o.note(
        'nothing is copied between this PC and this sandbox: an older version started it. Close it and start it again',
      );
      return;
    }
    this.openPort();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.port?.stop();
    this.port = null;
    if (!this.o.settings.link) return;
    const c = this.counts;
    this.o.note(
      `copied ${c.copied} to this PC, ${c.sent} into the sandbox, refused ${c.refused}, overtaken ${c.older}, failed ${c.failed}`,
    );
  }

  private later(ms: number, work: () => void): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(work, ms);
    this.timer.unref();
  }

  private openPort(): void {
    this.openedAt = Date.now();
    const port = this.o.open();
    if (!port) {
      if (!this.noPortNoted)
        this.o.note('HostTools.exe could not be built, so no text is copied between this PC and the sandbox');
      this.noPortNoted = true;
      this.ended();
      return;
    }
    this.port = port;
    port.onLine((line) => {
      if (this.port === port) this.line(line);
    });
    port.onExit(() => {
      if (this.port !== port) return;
      this.port = null;
      this.ended();
    });
    const { toPc, toSandbox } = this.o.settings;
    port.send(`sides ${toPc ? 1 : 0} ${toSandbox ? 1 : 0}`);
    void this.connect();
  }

  private ended(): void {
    this.endings = Date.now() - this.openedAt >= HEALTHY_MS ? 1 : this.endings + 1;
    this.later(delayOf(this.delays.reopen, this.endings), () => this.openPort());
  }

  /** One attempt; the helper answers linked, unlinked or refused. */
  private async connect(): Promise<void> {
    const port = this.port;
    const link = this.o.settings.link;
    if (!port || !link) return;
    if (!this.ip || this.failures % ADDRESS_EVERY === 0)
      this.ip = await (this.o.address ?? (() => this.publishedAddress()))().catch(() => null);
    // The helper may have ended meanwhile (the next one connects), or the bridge stopped.
    if (this.port !== port) return;
    if (this.ip) port.send(`link ${this.ip} ${link.port} ${link.token}`);
    else this.connectLater();
  }

  private async publishedAddress(): Promise<string | null> {
    const status = await new RunDir(this.o.dataPath).readSandboxStatusAsync();
    return status?.addresses?.find((a) => isSandboxAddress(a)) ?? null;
  }

  private connectLater(ms?: number): void {
    this.failures++;
    this.later(ms ?? delayOf(this.delays.connect, this.failures), () => void this.connect());
  }

  private line(line: string): void {
    switch (line) {
      case 'linked':
        this.linkedAt = Date.now();
        this.refusedNoted = false;
        this.o.note('connected to the sandbox');
        return;
      case 'unlinked':
        // A sandbox that lets this PC in and drops it at once is asked ever less often, like one that does not answer.
        if (Date.now() - this.linkedAt >= HEALTHY_MS) this.failures = 0;
        this.connectLater();
        return;
      case 'refused':
        if (!this.refusedNoted)
          this.o.note(
            "nothing is copied: the sandbox's clipboard helper refused this PC (another version started it?). Close the sandbox and start it again",
          );
        this.refusedNoted = true;
        this.connectLater(this.delays.refused);
        return;
      case 'stat copied':
        this.counts.copied++;
        return;
      case 'stat sent':
        this.counts.sent++;
        return;
      case 'stat older':
        this.counts.older++;
        return;
      case 'stat failed':
        this.counts.failed++;
        return;
      case 'stat refused':
        this.counts.refused++;
        this.refusedUnnoted++;
        if (Date.now() - this.lastRefusedNote < NOTE_EVERY_MS) return;
        this.lastRefusedNote = Date.now();
        this.o.note(
          `refused ${this.refusedUnnoted} cop${this.refusedUnnoted === 1 ? 'y' : 'ies'} from the sandbox: its window was not in front`,
        );
        this.refusedUnnoted = 0;
        return;
      case 'stat too-big':
        if (Date.now() - this.lastTooBigNote < NOTE_EVERY_MS) return;
        this.lastTooBigNote = Date.now();
        this.o.note("this PC's clipboard text is over 1 MB: not copied into the sandbox");
        return;
      default:
      // ready, fg: nothing to do.
    }
  }
}
