// Reads what names the cause of a blue screen out of a 64-bit Windows kernel dump: the stop code, the drivers that were
// loaded, and the calls on the stack of the processor that stopped. Nothing else of the sandbox's memory is kept.
//
// The sandbox wrote the dump, so all of it is hostile: every count, address and offset is bounded here, the number of
// pages read is limited, and nothing in it is run. The layout is that of Kernel Bitmap Dumps (type 5 and 6), which is
// what Windows writes with CrashDumpEnabled 1 (active), 2 and 7. Of any other type only the header is read.

/** Where a dump's bytes come from; a read past the end gives fewer bytes. */
export interface DumpSource {
  read(offset: number, length: number): Promise<Buffer>;
}

/** One loaded driver (or the kernel itself). */
export interface Driver {
  readonly name: string;
  readonly base: bigint;
  readonly size: number;
  /** The link time stamp in its header: with the size it finds the symbols on Microsoft's symbol server. */
  readonly stamp?: number;
  readonly version?: string;
}

export interface KernelCrash {
  readonly code: number;
  readonly parameters: readonly bigint[];
  readonly build: number;
  readonly uptimeSeconds: number;
  readonly drivers: readonly Driver[];
  /** Return addresses on the stack that stopped, innermost first. */
  readonly calls: readonly bigint[];
  /** Why drivers or calls are missing. */
  readonly missing?: string;
}

const PAGE = 4096;
const HEADER_BYTES = 0x2000;
const BITMAP_HEADER_BYTES = 0x38;
/** Pages of physical address space a dump may describe: 1 TB. */
const MAX_PAGES = 256 * 1024 * 1024;
/** All reads together: a dump that leads in circles ends here. A real one needs a few hundred. */
const MAX_PAGE_READS = 8192;
const MAX_DRIVERS = 1024;
const MAX_NAME_BYTES = 256;
const MAX_CALLS = 48;
/** More than the largest kernel stack (72 KB with the guard pages). */
const MAX_STACK_BYTES = 80 * 1024;
const MAX_IMAGE_BYTES = 512 * 1024 * 1024;
const KERNEL_SPACE = 0xffff_8000_0000_0000n;
const TOP = 0xffff_ffff_ffff_ffffn;
const FRAME_MASK = 0x000f_ffff_ffff_f000n;
const FILETIME_SECOND = 10_000_000n;
const X64 = 0x8664;
const BITMAP_TYPES: readonly number[] = [5, 6];
/** Bitmap bytes per entry of the running count. */
const COUNT_STEP = 512;

/** The driver an address is in. */
export function driverAt<T extends Pick<Driver, 'base' | 'size'>>(drivers: readonly T[], address: bigint): T | null {
  return drivers.find((d) => address >= d.base && address < d.base + BigInt(d.size)) ?? null;
}

/**
 * The crash a dump tells of. `known`: the drivers the sandbox named before it crashed, used when the dump's own list
 * cannot be read. Throws when the file is not a dump of 64-bit Windows.
 */
export async function readKernelCrash(source: DumpSource, known: readonly Driver[] = []): Promise<KernelCrash> {
  const header = await source.read(0, HEADER_BYTES);
  if (header.length < HEADER_BYTES || header.toString('latin1', 0, 8) !== 'PAGEDU64')
    throw new Error('not a kernel dump of 64-bit Windows');
  if (header.readUInt32LE(0x30) !== X64) throw new Error('not a dump of an x64 processor');
  const uptime = header.readBigInt64LE(0x1030);
  const head = {
    code: header.readUInt32LE(0x38),
    parameters: [0x40, 0x48, 0x50, 0x58].map((at) => header.readBigUInt64LE(at)),
    build: header.readUInt32LE(0x0c),
    uptimeSeconds: uptime > 0n ? Number(uptime / FILETIME_SECOND) : 0,
  };
  const type = header.readUInt32LE(0xf98);
  if (!BITMAP_TYPES.includes(type))
    return { ...head, drivers: known, calls: [], missing: 'the dump is of type ' + type + ', which has no page map' };
  let drivers: readonly Driver[] = [];
  try {
    const memory = await DumpMemory.open(source, header.readBigUInt64LE(0x10));
    drivers = await loadedDrivers(memory, header.readBigUInt64LE(0x20));
    const named = drivers.length ? drivers : known;
    const calls = await callsOnStack(memory, header.readBigUInt64LE(0x348 + 0x98), named);
    const missing = !drivers.length
      ? "the dump's own driver list could not be read"
      : !calls.length
        ? 'the stack is not in the dump'
        : undefined;
    return { ...head, drivers: named, calls, ...(missing ? { missing } : {}) };
  } catch (e) {
    const missing = e instanceof Error ? e.message : String(e);
    return { ...head, drivers: drivers.length ? drivers : known, calls: [], missing };
  }
}

/** The memory in a bitmap dump by virtual address, through the page tables that are in the dump themselves. */
class DumpMemory {
  private readonly pages = new Map<number, Buffer | null>();
  private reads = 0;

  private constructor(
    private readonly source: DumpSource,
    private readonly root: number,
    private readonly firstPage: number,
    private readonly bitmap: Buffer,
    /** Pages present before each COUNT_STEP bytes of the bitmap. */
    private readonly counts: Uint32Array,
  ) {}

  static async open(source: DumpSource, directoryTable: bigint): Promise<DumpMemory> {
    const head = await source.read(HEADER_BYTES, BITMAP_HEADER_BYTES);
    if (head.length < BITMAP_HEADER_BYTES || !['SDMPDUMP', 'FDMPDUMP'].includes(head.toString('latin1', 0, 8)))
      throw new Error('the page map of the dump is damaged');
    const firstPage = head.readBigUInt64LE(0x20);
    const pages = head.readBigUInt64LE(0x30);
    if (pages > BigInt(MAX_PAGES) || firstPage > BigInt(Number.MAX_SAFE_INTEGER) / 2n)
      throw new Error('the page map of the dump is too large to be true');
    const length = Math.ceil(Number(pages) / 8);
    const bitmap = await source.read(HEADER_BYTES + BITMAP_HEADER_BYTES, length);
    if (bitmap.length < length) throw new Error('the page map of the dump is cut short');
    const counts = new Uint32Array(Math.ceil(length / COUNT_STEP));
    let present = 0;
    for (let i = 0; i < length; i++) {
      if (i % COUNT_STEP === 0) counts[i / COUNT_STEP] = present;
      present += bitsIn(bitmap[i]!);
    }
    return new DumpMemory(source, frameOf(directoryTable), Number(firstPage), bitmap, counts);
  }

  /** `length` bytes at a kernel address, or null when some of it is not in the dump. */
  async read(address: bigint, length: number): Promise<Buffer | null> {
    if (address < KERNEL_SPACE || address + BigInt(length) > TOP) return null;
    const parts: Buffer[] = [];
    for (let done = 0; done < length;) {
      const at = address + BigInt(done);
      const offset = Number(at & 0xfffn);
      const page = await this.virtualPage(at);
      if (!page) return null;
      const part = page.subarray(offset, Math.min(PAGE, offset + length - done));
      parts.push(part);
      done += part.length;
    }
    return Buffer.concat(parts);
  }

  private async virtualPage(address: bigint): Promise<Buffer | null> {
    let table = this.root;
    for (const shift of [39n, 30n, 21n, 12n]) {
      const entries = await this.physicalPage(table);
      if (!entries) return null;
      const entry = entries.readBigUInt64LE(Number((address >> shift) & 0x1ffn) * 8);
      if ((entry & 1n) === 0n) return null;
      const frame = frameOf(entry);
      // Bit 7 in the two middle levels: a page of 1 GB or 2 MB.
      const large = (shift === 30n || shift === 21n) && (entry & 0x80n) !== 0n;
      if (large) {
        const inside = Number((address >> 12n) & ((1n << (shift - 12n)) - 1n));
        // Large pages start at a multiple of their size; the low bits there mean something else.
        const span = 2 ** Number(shift - 12n);
        return this.physicalPage(Math.floor(frame / span) * span + inside);
      }
      table = frame;
    }
    return this.physicalPage(table);
  }

  private async physicalPage(frame: number): Promise<Buffer | null> {
    const kept = this.pages.get(frame);
    if (kept !== undefined) return kept;
    if (++this.reads > MAX_PAGE_READS) throw new Error('the dump leads nowhere: too many pages read');
    const place = this.placeOf(frame);
    const page = place === null ? null : await this.source.read(this.firstPage + place * PAGE, PAGE);
    const whole = page?.length === PAGE ? page : null;
    this.pages.set(frame, whole);
    return whole;
  }

  /** Which page of the file holds this page of memory: the file has only the pages that are present, in order. */
  private placeOf(frame: number): number | null {
    const byte = Math.floor(frame / 8);
    const bits = this.bitmap[byte];
    if (bits === undefined || ((bits >> (frame % 8)) & 1) === 0) return null;
    const step = Math.floor(byte / COUNT_STEP);
    let place = this.counts[step]!;
    for (let i = step * COUNT_STEP; i < byte; i++) place += bitsIn(this.bitmap[i]!);
    return place + bitsIn(bits & ((1 << (frame % 8)) - 1));
  }
}

const frameOf = (entry: bigint): number => Number((entry & FRAME_MASK) >> 12n);

function bitsIn(byte: number): number {
  let count = 0;
  for (let rest = byte; rest; rest &= rest - 1) count++;
  return count;
}

/** Windows' own list of loaded drivers (KLDR_DATA_TABLE_ENTRY, linked in load order). */
async function loadedDrivers(memory: DumpMemory, list: bigint): Promise<Driver[]> {
  const drivers: Driver[] = [];
  const seen = new Set<bigint>([list]);
  let next = (await memory.read(list, 8))?.readBigUInt64LE(0);
  while (next !== undefined && !seen.has(next) && drivers.length < MAX_DRIVERS) {
    seen.add(next);
    const entry = await memory.read(next, 0xa0);
    if (!entry) break;
    const size = entry.readUInt32LE(0x40);
    const name = await memory.read(
      entry.readBigUInt64LE(0x60),
      Math.min(entry.readUInt16LE(0x58), MAX_NAME_BYTES) & ~1,
    );
    const base = entry.readBigUInt64LE(0x30);
    if (base >= KERNEL_SPACE && size > 0 && size <= MAX_IMAGE_BYTES)
      drivers.push({ name: name?.toString('utf16le') || '?', base, size, stamp: entry.readUInt32LE(0x9c) });
    next = entry.readBigUInt64LE(0);
  }
  return drivers;
}

/**
 * The return addresses from the stack pointer upward: values that point into a driver, right behind a call
 * instruction. It can hold one left over from an earlier call; it does not miss one that is there.
 */
async function callsOnStack(memory: DumpMemory, top: bigint, drivers: readonly Driver[]): Promise<bigint[]> {
  const calls: bigint[] = [];
  const start = top & ~7n;
  for (let done = 0; done < MAX_STACK_BYTES && calls.length < MAX_CALLS;) {
    const at = start + BigInt(done);
    const length = PAGE - Number(at & 0xfffn);
    const part = await memory.read(at, length);
    if (!part) break;
    for (let i = 0; i + 8 <= length && calls.length < MAX_CALLS; i += 8) {
      const value = part.readBigUInt64LE(i);
      if (value < KERNEL_SPACE || !driverAt(drivers, value)) continue;
      const code = await memory.read(value - 7n, 7);
      // Code that is not in the dump cannot be checked: the address counts.
      if (!code || endsInCall(code)) calls.push(value);
    }
    done += length;
  }
  return calls;
}

/** Whether these 7 bytes end in a call instruction: E8 with a distance, or FF /2 in each of its lengths. */
function endsInCall(code: Buffer): boolean {
  if (code[2] === 0xe8) return true;
  return [2, 3, 4, 6, 7].some((n) => code[7 - n] === 0xff && ((code[8 - n]! >> 3) & 7) === 2);
}
