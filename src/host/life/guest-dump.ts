// The dump Hyper-V writes on this PC when Windows inside the sandbox blue-screens. It is there for seconds only: the
// file is made empty when the VM starts, filled at the crash, and deleted when the VM is torn down. So it is opened
// while it is being filled; Windows keeps the data of an open file after its name is gone. Only the file of the VM that
// this PC proves to be the sandbox (sandbox-vm.ts) is ever opened. It is complete when the VM's vmwp.exe, which writes
// it, has ended. What names the cause is then read out of it (kernel-dump.ts) and it is closed, which frees it: no copy
// of the sandbox's memory is ever made.
import fs from 'node:fs/promises';
import path from 'node:path';
import { errMsg, sleep } from '../../core/util/index.js';
import type { HostMemory, VmProcess } from './host-memory.js';
import { readKernelCrash, type Driver, type DumpSource, type KernelCrash } from './kernel-dump.js';
import {
  FULL_LIST,
  proveSandboxVm,
  vmDoubt,
  type SandboxVm,
  type VmDumpFile,
  type VmFacts,
  type VmProof,
} from './sandbox-vm.js';

const LOOK_MS = 1000;
/** Once the sandbox is gone its vmwp.exe ends within seconds; 21 s of writing were seen. After this it is given up. */
const WRITER_MS = 60 * 1000;
const DUMP_NAME = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.dmp$/i;

/** What a dump says, or why it could not be read. */
export interface GuestDump {
  readonly crash?: KernelCrash;
  readonly problem?: string;
}

/** What the helper saw of the sandbox's virtual machine. */
export interface SeenVm {
  /** Only when proven. */
  readonly vmId?: string;
  /** Why it is not proven. */
  readonly why?: string;
  /** Only when Windows wrote one. */
  readonly dump?: GuestDump;
  /** Windows still writes it: GuestDumpWatch.written gives it later. */
  readonly writing?: boolean;
}

export interface GuestDumpOptions {
  /** The times of the launch this watch serves; null when they are not known (any more). */
  readonly launch: () => VmFacts['launch'] | null;
  /** The newest reading of this PC's VM processes. */
  readonly processes: () => Pick<HostMemory, 'vm' | 'vmAtMs'> | null | undefined;
  /** The drivers the sandbox named, for a dump whose own list cannot be read. */
  readonly drivers: () => readonly Driver[];
  /** The sandbox's VM is proven; null: it no longer is. */
  readonly proven: (vmId: string | null) => void;
  readonly note: (text: string) => void;
  /** Tests give their own folder. */
  readonly folder?: string;
  /** Tests say when the writer has ended. */
  readonly ended?: (pid: number) => boolean;
  /** Tests give their own clock for the listing of the files. */
  readonly now?: () => number;
}

/** Where Windows' container service puts the dumps of the VMs it runs, Windows Sandbox among them. */
export function guestDumpFolder(): string {
  return path.join(process.env.ProgramData ?? 'C:\\ProgramData', 'Microsoft', 'Windows', 'Containers', 'Dumps');
}

export class GuestDumpWatch {
  private readonly folder: string;
  private readonly ended: (pid: number) => boolean;
  private timer: NodeJS.Timeout | null = null;
  private looking: Promise<void> | null = null;
  /** Every VM process seen so far, by pid and start. */
  private readonly seen = new Map<string, VmProcess>();
  private readMs = 0;
  /** The dump files between two readings of the processes. */
  private listed: Pick<VmFacts, 'beforeMs' | 'files' | 'listedMs'> | null = null;
  /** A proof that was contradicted is not made again. */
  private doubted = false;
  private vm: SandboxVm | null = null;
  private why = 'the background helper did not see it start';
  private held: fs.FileHandle | null = null;
  private dump: GuestDump | null = null;
  private drivers: readonly Driver[] | null = null;

  constructor(private readonly o: GuestDumpOptions) {
    this.folder = o.folder ?? guestDumpFolder();
    this.ended = o.ended ?? processEnded;
  }

  start(): void {
    this.timer = setInterval(() => void this.look(), LOOK_MS);
    this.timer.unref();
  }

  /** One look, one at a time; never rejects. */
  look(): Promise<void> {
    this.looking ??= this.lookOnce()
      .catch((e: unknown) => this.o.note('looking for a dump of the sandbox failed: ' + errMsg(e)))
      .finally(() => (this.looking = null));
    return this.looking;
  }

  /** The sandbox is gone: what was seen so far. Waits for nothing. */
  async finish(): Promise<SeenVm> {
    if (this.timer) clearInterval(this.timer);
    // A look under way began before the end.
    await this.looking;
    await this.look();
    // A next sandbox names its own drivers.
    this.drivers = this.o.drivers();
    if (!this.vm) return { why: this.why };
    return {
      vmId: this.vm.vmId,
      ...(this.dump ? { dump: this.dump } : {}),
      ...(this.held ? { writing: true } : {}),
    };
  }

  /** After finish: the dump once Windows has written it, for at most a minute. Null when there is none. */
  async written(): Promise<GuestDump | null> {
    const until = Date.now() + WRITER_MS;
    while (this.held && this.vm && Date.now() < until) {
      if (this.ended(this.vm.workerPid)) await this.readOut(this.held);
      else await sleep(LOOK_MS);
    }
    if (this.held) {
      await this.held.close().catch(() => undefined);
      this.held = null;
      this.dump = { problem: 'Windows had not finished it ' + WRITER_MS / 1000 + ' s after the sandbox was gone' };
    }
    return this.dump;
  }

  private async lookOnce(): Promise<void> {
    await this.judge();
    if (!this.vm) return;
    if (!this.held && !this.dump?.crash) await this.hold(this.vm.vmId);
    if (this.held && this.ended(this.vm.workerPid)) await this.readOut(this.held);
  }

  /** With each new reading of the processes: is the sandbox's VM proven, and does the proof still hold? */
  private async judge(): Promise<void> {
    const reading = this.o.processes();
    const atMs = reading?.vmAtMs;
    if (!reading?.vm || atMs === undefined || atMs <= this.readMs || this.doubted) return;
    this.readMs = atMs;
    const processes = reading.vm;
    for (const p of processes) this.seen.set(p.pid + ' ' + p.startedMs, p);
    if (processes.length >= FULL_LIST) return this.doubt('too many virtual machines run on this PC to tell them apart');
    const seen = [...this.seen.values()];
    const { listed } = this;
    if (this.vm && listed) {
      const why = vmDoubt(this.vm, seen, listed.files);
      if (why) return this.doubt(why);
    } else if (listed) {
      const launch = this.o.launch();
      const proof: VmProof = launch
        ? proveSandboxVm({ launch, seen, ...listed, now: { atMs, processes } })
        : { why: 'the times of this launch are not on record' };
      if ('vm' in proof) {
        this.vm = proof.vm;
        this.o.note("the sandbox's virtual machine is " + proof.vm.vmId);
        this.o.proven(proof.vm.vmId);
      } else {
        this.unknown(proof.why);
      }
    }
    const files = await this.list();
    this.listed = { beforeMs: atMs, files, listedMs: (this.o.now ?? Date.now)() };
  }

  private async doubt(why: string): Promise<void> {
    this.doubted = true;
    this.unknown(why);
    if (!this.vm) return;
    this.vm = null;
    this.dump = null;
    this.o.proven(null);
    await this.held?.close().catch(() => undefined);
    this.held = null;
  }

  private unknown(why: string): void {
    if (why !== this.why) this.o.note("the sandbox's virtual machine is not known: " + why);
    this.why = why;
  }

  private async list(): Promise<VmDumpFile[]> {
    // Without the folder, or the right to look into it, there is nothing to prove with.
    const names = await fs.readdir(this.folder).catch(() => []);
    const files: VmDumpFile[] = [];
    for (const name of names) {
      const vmId = DUMP_NAME.exec(name)?.[1]?.toLowerCase();
      const stat = vmId ? await fs.lstat(path.join(this.folder, name)).catch(() => null) : null;
      if (vmId && stat?.isFile()) files.push({ vmId, madeMs: stat.birthtimeMs });
    }
    return files;
  }

  /** Node opens files so that others may still read, write, rename and delete them: Windows is never in the way. */
  private async hold(vmId: string): Promise<void> {
    const file = path.join(this.folder, vmId + '.dmp');
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile() || stat.size === 0) return;
    try {
      this.held = await fs.open(file, 'r');
      this.dump = null;
      this.o.note('Windows writes a dump of the sandbox; it is read when it is complete');
    } catch (e) {
      const problem = whyNot((e as NodeJS.ErrnoException).code) ?? errMsg(e);
      if (this.dump?.problem !== problem) this.o.note('the dump of the sandbox could not be opened: ' + problem);
      this.dump = { problem };
    }
  }

  private async readOut(handle: fs.FileHandle): Promise<void> {
    try {
      this.dump = { crash: await readKernelCrash(sourceOf(handle), this.drivers ?? this.o.drivers()) };
      this.o.note('the dump of the sandbox was read');
    } catch (e) {
      this.dump = { problem: errMsg(e) };
      this.o.note('the dump of the sandbox could not be read: ' + errMsg(e));
    } finally {
      this.held = null;
      await handle.close().catch(() => undefined);
    }
  }
}

/** vmwp.exe is another user's process: "access denied" means that it is there. */
function processEnded(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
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
