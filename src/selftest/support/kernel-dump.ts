// A small, sound Windows kernel dump (type 5, Kernel Bitmap Dump), made up from nothing: page tables, two loaded
// drivers and a stack. The second driver lies in a 2 MB page. Tests damage copies of it.

const PAGE = 4096;
const FIRST_PAGE = 0x3000;
const FRAMES = 2048;
const SPACE = 0xffff_f800_0000_0000n;
/** The frame of the 2 MB page. */
const LARGE_FRAME = 1024;

export const KERNEL_BASE = SPACE + 0x1_0000n;
export const DRIVER_BASE = SPACE + 0x20_0000n;
/** Offsets in the file that tests damage. */
export const AT = { type: 0xf98, list: 0x20, root: 0x10, pages: 0x2030, bitmap: 0x2038 } as const;

/** The return addresses on its stack, newest first: two behind call instructions, in the driver and in the kernel. */
const CALLS = [DRIVER_BASE + 0x105n, KERNEL_BASE + 0x207n] as const;

/** A dump with stop code 0x1A, 0x411. */
export function syntheticKernelDump(): Buffer {
  const frames = new Map<number, Buffer>();
  const frame = (n: number): Buffer => {
    const page = frames.get(n) ?? Buffer.alloc(PAGE);
    frames.set(n, page);
    return page;
  };
  const index = (shift: bigint): number => Number((SPACE >> shift) & 0x1ffn) * 8;
  const link = (table: number, at: number, to: number, flags = 3n): void => {
    frame(table).writeBigUInt64LE((BigInt(to) << 12n) | flags, at);
  };
  link(1, index(39n), 2);
  link(2, index(30n), 3);
  link(3, index(21n), 4);
  link(3, index(21n) + 8, LARGE_FRAME, 0x83n);
  // Page 0: the driver list; 1: the stack; 16: the kernel's code.
  for (const [page, to] of [
    [0, 5],
    [1, 6],
    [16, 7],
  ] as const)
    link(4, page * 8, to);

  const list = frame(5);
  const entries = [
    { at: 0x100, name: 'ntoskrnl.exe', base: KERNEL_BASE, size: 0x1_0000 },
    { at: 0x200, name: 'faulty.sys', base: DRIVER_BASE, size: 0x4000 },
  ];
  list.writeBigUInt64LE(SPACE + 0x100n, 0);
  entries.forEach((e, i) => {
    const next = entries[i + 1]?.at ?? 0;
    const text = 0x800 + i * 0x40;
    list.writeBigUInt64LE(SPACE + BigInt(next), e.at);
    list.writeBigUInt64LE(e.base, e.at + 0x30);
    list.writeUInt32LE(e.size, e.at + 0x40);
    list.writeUInt16LE(e.name.length * 2, e.at + 0x58);
    list.writeBigUInt64LE(SPACE + BigInt(text), e.at + 0x60);
    list.writeUInt32LE(0x5f00_0000 + i, e.at + 0x9c);
    list.write(e.name, text, 'utf16le');
  });

  // Before each return address the call: E8 and a distance, or FF 15 and a distance. The third has none.
  frame(LARGE_FRAME)[0x100] = 0xe8;
  frame(7).set([0xff, 0x15], 0x201);
  const stack = frame(6);
  [7n, CALLS[0], KERNEL_BASE + 0x300n, 0x7ff6_0000_1000n, CALLS[1]].forEach((v, i) =>
    stack.writeBigUInt64LE(v, 0xf00 + i * 8),
  );

  const present = [...frames.keys()].sort((a, b) => a - b);
  const file = Buffer.alloc(FIRST_PAGE + present.length * PAGE);
  file.write('PAGEDU64', 0, 'latin1');
  file.writeUInt32LE(22631, 0x0c);
  file.writeBigUInt64LE(0x1000n, AT.root);
  file.writeBigUInt64LE(SPACE, AT.list);
  file.writeUInt32LE(0x8664, 0x30);
  file.writeUInt32LE(0x1a, 0x38);
  [0x411n, 0xffff_99bf_fa7e_e600n, 0x804d_387en, 0xffff_8006_b71f_df48n].forEach((p, i) =>
    file.writeBigUInt64LE(p, 0x40 + i * 8),
  );
  file.writeBigUInt64LE(SPACE + 0x1f00n, 0x348 + 0x98);
  file.writeUInt32LE(5, AT.type);
  file.writeBigInt64LE(600_000_000n, 0x1030);
  file.write('SDMPDUMP', 0x2000, 'latin1');
  file.writeBigUInt64LE(BigInt(FIRST_PAGE), 0x2020);
  file.writeBigUInt64LE(BigInt(present.length), 0x2028);
  file.writeBigUInt64LE(BigInt(FRAMES), AT.pages);
  present.forEach((n, i) => {
    file[AT.bitmap + (n >> 3)]! |= 1 << (n & 7);
    frames.get(n)!.copy(file, FIRST_PAGE + i * PAGE);
  });
  return file;
}
