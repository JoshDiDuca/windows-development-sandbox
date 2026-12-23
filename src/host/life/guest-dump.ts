// The dump Hyper-V writes on this PC when Windows inside the sandbox blue-screens. It is there for seconds only: the
// file is made empty when the VM starts, filled at the crash, and deleted when the VM is torn down. So it is opened
// while it is being filled; Windows keeps the data of an open file after its name is gone. Only the file of the VM that
// this PC proves to be the sandbox (sandbox-vm.ts) is ever opened. It is complete when the VM's vmwp.exe, which writes
// it, has ended. What names the cause is then read out of it (kernel-dump.ts) and it is closed, which frees it: no copy
// of the sandbox's memory is ever made.
import fs from 'node:fs/promises';
import path from 'node:path';
import { errMsg, sleep } from '../../core/util/index.js';
import type { HostMemory } from './host-memory.js';
import { readKernelCrash, type Driver, type DumpSource, type KernelCrash } from './kernel-dump.js';
import { proveSandboxVm, type SandboxVm, type VmDumpFile } from './sandbox-vm.js';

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
}

export interface GuestDumpOptions {
  /** When the launch began (ms since 1970); null when that is not known. */
  readonly launchedMs: () => number | null;
  /** The newest reading of this PC's VM processes. */
  readonly processes: () => Pick<HostMemory, 'vm' | 'vmAtMs'> | null | undefined;
  /** The drivers the sandbox named, for a dump whose own list cannot be read. */
  readonly drivers: () => readonly Driver[];
  /** The sandbox's VM is proven. */
  readonly proven: (vmId: string) => void;
  readonly note: (text: string) => void;
  /** Tests give their own folder. */
  readonly folder?: string;
  /** Tests say when the writer has ended. */
  readonly ended?: (pid: number) => boolean;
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
  /** The dump files, and when they had been listed: they are judged with a later reading of the processes. */
  private listed: { readonly atMs: number; readonly files: readonly VmDumpFile[] } | null = null;
  private vm: SandboxVm | null = null;
  private why = 'the background helper did not see it start';
  private held: fs.FileHandle | null = null;
  private dump: GuestDump | null = null;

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

  /** The sandbox is gone. Waits only while its dump is still being written, then says what was seen. */
  async finish(): Promise<SeenVm> {
    if (this.timer) clearInterval(this.timer);
    // A look under way began before the end.
    await this.looking;
    await this.look();
    const until = Date.now() + WRITER_MS;
    while (this.held && Date.now() < until) {
      await sleep(LOOK_MS);
      await this.look();
    }
    if (this.held) {
      await this.held.close().catch(() => undefined);
      this.held = null;
      this.dump = { problem: 'Windows had not finished it ' + WRITER_MS / 1000 + ' s after the sandbox was gone' };
    }
    if (!this.vm) return { why: this.why };
    return { vmId: this.vm.vmId, ...(this.dump ? { dump: this.dump } : {}) };
  }

  private async lookOnce(): Promise<void> {
    this.vm ??= await this.prove();
    if (!this.vm) return;
    if (!this.held && !this.dump?.crash) await this.hold(this.vm.vmId);
    if (this.held && this.ended(this.vm.workerPid)) await this.readOut(this.held);
  }

  private async prove(): Promise<SandboxVm | null> {
    const seen = this.o.processes();
    if (!this.listed) {
      const files = await this.list();
      this.listed = { atMs: Date.now(), files };
      return null;
    }
    // A sandbox seen running after the listing had its file in it.
    if (!seen?.vm || seen.vmAtMs === undefined || seen.vmAtMs < this.listed.atMs) return null;
    const launchedMs = this.o.launchedMs();
    if (launchedMs === null) return null;
    const proof = proveSandboxVm({ launchedMs, processes: seen.vm, files: this.listed.files });
    this.listed = null;
    if ('why' in proof) {
      if (proof.why !== this.why) this.o.note("the sandbox's virtual machine is not known: " + proof.why);
      this.why = proof.why;
      return null;
    }
    this.o.note("the sandbox's virtual machine is " + proof.vm.vmId);
    this.o.proven(proof.vm.vmId);
    return proof.vm;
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
      this.dump = { crash: await readKernelCrash(sourceOf(handle), this.o.drivers()) };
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
