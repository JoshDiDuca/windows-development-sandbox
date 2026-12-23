// The dump Hyper-V writes on this PC when Windows inside the sandbox blue-screens. It is there for seconds only: the
// file is made empty when the VM starts, filled at the crash, and deleted when the VM is torn down. So it is opened
// while it is being filled; Windows keeps the data of an open file after its name is gone. What names the cause is
// read out of it (kernel-dump.ts), then it is closed, which frees it: no copy of the sandbox's memory is ever made.
import fs from 'node:fs/promises';
import path from 'node:path';
import { errMsg } from '../../core/util/index.js';
import { readKernelCrash, type Driver, type DumpSource, type KernelCrash } from './kernel-dump.js';

const LOOK_MS = 1000;
const DUMP_NAME = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.dmp$/i;
/** Other VMs' dumps can come by too; the report takes the one Windows' event names. */
const MAX_DUMPS = 8;

/** What became of one VM's dump: what it says, or why it could not be read. */
export interface GuestDump {
  readonly vmId: string;
  readonly crash?: KernelCrash;
  readonly problem?: string;
}

export interface GuestDumpOptions {
  /** The drivers the sandbox named, for a dump whose own list cannot be read. */
  readonly drivers: () => readonly Driver[];
  readonly note: (text: string) => void;
  /** Tests give their own folder. */
  readonly folder?: string;
}

/** Where Windows' container service puts the dumps of the VMs it runs, Windows Sandbox among them. */
export function guestDumpFolder(): string {
  return path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'Microsoft', 'Windows', 'Containers', 'Dumps');
}

export class GuestDumpWatch {
  private readonly folder: string;
  private timer: NodeJS.Timeout | null = null;
  private looking: Promise<void> | null = null;
  /** Dumps that were there before this watch: not from this sandbox's crash. */
  private old: Set<string> | null = null;
  private readonly held = new Map<string, fs.FileHandle>();
  private readonly done = new Map<string, GuestDump>();

  constructor(private readonly o: GuestDumpOptions) {
    this.folder = o.folder ?? guestDumpFolder();
  }

  start(): void {
    this.timer = setInterval(() => void this.look(), LOOK_MS);
    this.timer.unref();
  }

  /** One look, one at a time; never rejects. */
  look(): Promise<void> {
    this.looking ??= this.lookOnce().finally(() => (this.looking = null));
    return this.looking;
  }

  /** The VM is gone, so whatever was written is complete: reads what is still held, and stops. */
  async finish(): Promise<GuestDump[]> {
    if (this.timer) clearInterval(this.timer);
    // A look under way began before the end.
    await this.looking;
    await this.look();
    for (const vmId of [...this.held.keys()]) await this.readOut(vmId);
    return [...this.done.values()];
  }

  private async lookOnce(): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(this.folder);
    } catch {
      // No VM of the container service ever ran, or no right to look: Windows' event still tells of the crash.
      return;
    }
    const filled: { vmId: string; file: string }[] = [];
    for (const name of names) {
      const vmId = DUMP_NAME.exec(name)?.[1]?.toLowerCase();
      if (!vmId) continue;
      const file = path.join(this.folder, name);
      const stat = await fs.lstat(file).catch(() => null);
      if (stat?.isFile() && stat.size > 0) filled.push({ vmId, file });
    }
    if (!this.old) {
      this.old = new Set(filled.map((f) => f.vmId));
      return;
    }
    for (const { vmId, file } of filled) if (!this.old.has(vmId)) await this.hold(vmId, file);
    // Without a name nobody writes to it any more.
    for (const [vmId, handle] of [...this.held])
      if ((await handle.stat().catch(() => null))?.nlink === 0) await this.readOut(vmId);
  }

  /** Node opens files so that others may still read, write, rename and delete them: Windows is never in the way. */
  private async hold(vmId: string, file: string): Promise<void> {
    const before = this.done.get(vmId);
    if (this.held.has(vmId) || before?.crash || this.held.size + this.done.size >= MAX_DUMPS) return;
    try {
      this.held.set(vmId, await fs.open(file, 'r'));
      this.done.delete(vmId);
      this.o.note('a dump of the VM ' + vmId + ' is being written; it is read when it is complete');
    } catch (e) {
      const problem = whyNot((e as NodeJS.ErrnoException).code) ?? errMsg(e);
      this.done.set(vmId, { vmId, problem });
      if (before?.problem !== problem) this.o.note('the dump of the VM ' + vmId + ' could not be opened: ' + problem);
    }
  }

  private async readOut(vmId: string): Promise<void> {
    const handle = this.held.get(vmId);
    if (!handle) return;
    this.held.delete(vmId);
    try {
      this.done.set(vmId, { vmId, crash: await readKernelCrash(sourceOf(handle), this.o.drivers()) });
      this.o.note('the dump of the VM ' + vmId + ' was read');
    } catch (e) {
      this.done.set(vmId, { vmId, problem: errMsg(e) });
      this.o.note('the dump of the VM ' + vmId + ' could not be read: ' + errMsg(e));
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}

function whyNot(code: string | undefined): string | null {
  if (code === 'EPERM' || code === 'EACCES') return 'Windows lets only administrators read it';
  if (code === 'EBUSY') return 'Windows let nobody else open it while it was written';
  return null;
}

const sourceOf = (handle: fs.FileHandle): DumpSource => ({
  read: async (offset, length) => {
    const buffer = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
      if (bytesRead === 0) break;
      done += bytesRead;
    }
    return buffer.subarray(0, done);
  },
});
