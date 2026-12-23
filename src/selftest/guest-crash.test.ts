// A blue screen inside the sandbox: reading the dump Windows writes for it (made up here, also damaged ones), catching
// that dump before it is deleted, and what the crash report says with and without it. Only temp folders.
import fs from 'node:fs';
import path from 'node:path';
import {
  beforeCrashLines,
  crashReportText,
  driverAt,
  guestStop,
  GuestDumpWatch,
  memoryWasFineLine,
  proveSandboxVm,
  readKernelCrash,
  unprovenStopLines,
  withoutOtherVms,
  type Driver,
  type DumpSource,
  type GuestDump,
  type KernelCrash,
  type StopCause,
  type StopEvent,
  type VmDumpFile,
  type VmProcess,
  type VmProof,
} from '../host/life/index.js';
import type { Suite } from './support/suite.js';
import { AT, DRIVER_BASE, KERNEL_BASE, syntheticKernelDump } from './support/kernel-dump.js';

const VM = '0a1b2c3d-0000-4000-8000-00000000abcd';
const OTHER = '11111111-0000-4000-8000-000000000000';
const AT_STOP = '2026-12-23T06:13:10.735Z';

const sourceOf = (bytes: Buffer): DumpSource => ({
  read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)),
});

const placed = (crash: KernelCrash | null): string[] =>
  (crash?.calls ?? []).map((a) => {
    const driver = driverAt(crash!.drivers, a)!;
    return driver.name + '+' + (a - driver.base).toString(16);
  });

function damaged(edit: (dump: Buffer) => Buffer | void): Buffer {
  const dump = syntheticKernelDump();
  return edit(dump) ?? dump;
}

const stopEvent: StopEvent = {
  at: AT_STOP,
  id: 18590,
  provider: 'Microsoft-Windows-Hyper-V-Worker',
  process:
    `'${VM}' has encountered a fatal error. The guest operating system reported that it failed with the following ` +
    'error codes: ErrorCode0: 0x1A, ErrorCode1: 0x411, ErrorCode2: 0xFFFF99BFFA7EE600, ErrorCode3: 0x804D387E, ' +
    'ErrorCode4: 0xFFFF8006B71FDF48. PreOSId: 0.',
};
const cause: StopCause = {
  kind: 'sandboxCrash',
  at: AT_STOP,
  text: 'Windows inside the sandbox crashed (stop code 0x1A, 0x411)',
};

const hostMemory = [
  '2026-12-23T06:12:44.296Z | RAM free/total MB 13606/63170 | commit free/limit MB 21080/91842 | page file auto',
  '2026-12-23T06:13:44.322Z | RAM free/total MB 48965/63170 | commit free/limit MB 68681/91842 | page file auto',
].join('\n');

export const guestCrashSuite: Suite = {
  name: 'guest-crash',
  title: 'A blue screen inside the sandbox: its dump is read before Windows deletes it, and the report names the cause',
  run: async (t) => {
    t.section('reading a kernel dump');
    const crash = await readKernelCrash(sourceOf(syntheticKernelDump()));
    t.equal(
      [crash.code, crash.parameters[0], crash.build, crash.uptimeSeconds, crash.missing],
      [0x1a, 0x411n, 22631, 60, undefined],
      'stop code, parameters, build and how long it ran',
    );
    t.equal(
      crash.drivers.map((d) => [d.name, d.base, d.size]),
      [
        ['ntoskrnl.exe', KERNEL_BASE, 0x1_0000],
        ['faulty.sys', DRIVER_BASE, 0x4000],
      ],
      'the loaded drivers, through the page tables in the dump',
    );
    t.equal(
      placed(crash),
      ['faulty.sys+105', 'ntoskrnl.exe+207'],
      'the calls on the stack: only addresses behind a call instruction, also in a 2 MB page',
    );

    t.section('a dump the sandbox made up');
    const known: Driver[] = [{ name: 'known.sys', base: DRIVER_BASE, size: 0x4000 }];
    const listGone = await readKernelCrash(
      sourceOf(damaged((d) => void d.writeBigUInt64LE(0xffff_ffff_0000_0000n, AT.list))),
      known,
    );
    t.equal(
      [listGone.missing, placed(listGone)],
      ["the dump's own driver list could not be read", ['known.sys+105']],
      'without its driver list the calls get their names from the list the sandbox sent before',
    );
    const headerOnly: readonly [string, (d: Buffer) => Buffer | void][] = [
      ['another type of dump', (d) => void d.writeUInt32LE(4, AT.type)],
      ['a page map of 2^60 pages', (d) => void d.writeBigUInt64LE(1n << 60n, AT.pages)],
      ['a page map past the end of the file', (d) => void d.writeBigUInt64LE(200_000_000n, AT.pages)],
      ['cut off behind the header', (d) => d.subarray(0, 0x2000)],
      ['page tables that are not there', (d) => void d.writeBigUInt64LE(0x7f_f000n, AT.root)],
    ];
    for (const [what, edit] of headerOnly) {
      const read = await readKernelCrash(sourceOf(damaged(edit)));
      t.check(
        read.code === 0x1a && read.calls.length === 0 && read.missing !== undefined,
        what + ': the stop code stays, and it says what is missing',
        read.missing ?? '',
      );
    }
    await t.throws(() => readKernelCrash(sourceOf(Buffer.alloc(0x3000))), 'not a kernel dump', 'zeros are refused');
    let seed = 12345;
    const next = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    const small = syntheticKernelDump();
    let worst = 0;
    for (let i = 0; i < 300; i++) {
      const bytes = Buffer.from(small);
      for (let k = 0; k < 40; k++) bytes[0x10 + (next() % (bytes.length - 0x10))] = next() & 0xff;
      let reads = 0;
      const counted: DumpSource = { read: (o, n) => (reads++, sourceOf(bytes).read(o, n)) };
      await readKernelCrash(counted).catch(() => null);
      worst = Math.max(worst, reads);
    }
    t.check(worst < 9000, '300 randomly damaged dumps end, each within the limit on reads', String(worst));

    t.section('which virtual machine is the sandbox');
    const LAUNCH = Date.parse('2026-12-23T06:00:00Z');
    const at = (seconds: number): number => LAUNCH + seconds * 1000;
    const vmProcess = (name: string, pid: number, startedMs: number): VmProcess => ({ name, pid, cpuMs: 0, startedMs });
    const ours = [vmProcess('vmwp.exe', 7, at(4)), vmProcess('vmmemSandbox', 8, at(5))];
    const ourFile = { vmId: VM, madeMs: at(4) };
    const prove = (processes: VmProcess[], files: VmDumpFile[]): VmProof =>
      proveSandboxVm({ launchedMs: LAUNCH, processes, files });
    t.equal(
      prove(
        [vmProcess('vmmemWSL', 1, at(-900)), vmProcess('vmwp.exe', 2, at(-900)), ...ours],
        [{ vmId: OTHER, madeMs: at(-900) }, ourFile],
      ),
      { vm: { vmId: VM, workerPid: 7 } },
      'the one that started with vmmemSandbox; an older VM next to it does not matter',
    );
    const unknown: readonly [string, VmProcess[], VmDumpFile[]][] = [
      ['two VMs started at once', [...ours, vmProcess('vmwp.exe', 9, at(10))], [ourFile]],
      ['two dump files made at once', ours, [ourFile, { vmId: OTHER, madeMs: at(10) }]],
      ['only another VM has a dump file', ours, [{ vmId: OTHER, madeMs: at(-900) }]],
      ['no Windows Sandbox runs', [vmProcess('vmwp.exe', 7, at(4)), vmProcess('vmmemWSL', 8, at(5))], [ourFile]],
      [
        'a sandbox from before the launch',
        ours.map((p) => ({ ...p, startedMs: at(-60) })),
        [{ ...ourFile, madeMs: at(-60) }],
      ],
      ['a HostTools that gives no start times', ours.map(({ startedMs: _, ...p }) => p), [ourFile]],
    ];
    for (const [what, processes, files] of unknown)
      t.check('why' in prove(processes, files), what + ': not proven', JSON.stringify(prove(processes, files)));

    t.section('catching the dump');
    const bytes = syntheticKernelDump();
    /** A PC with these VM processes; the writer of the dump ends when `writerEnds` is called. */
    const pc = (folder: string, others: VmProcess[] = []) => {
      const notes: string[] = [];
      const proven: string[] = [];
      let ended = false;
      const now = Date.now();
      const vm = [vmProcess('vmwp.exe', 7, now), vmProcess('vmmemSandbox', 8, now), ...others];
      const watch = new GuestDumpWatch({
        folder,
        launchedMs: () => now - 1000,
        processes: () => ({ vm, vmAtMs: Date.now() }),
        drivers: () => [],
        proven: (id) => proven.push(id),
        note: (m) => notes.push(m),
        ended: (pid) => pid === 7 && ended,
      });
      return { watch, notes, proven, writerEnds: () => (ended = true) };
    };
    const folder = t.dir('Dumps');
    const file = path.join(folder, VM.toUpperCase() + '.dmp');
    fs.writeFileSync(file, '');
    const one = pc(folder);
    await one.watch.look();
    await one.watch.look();
    t.equal(one.proven, [VM], 'the VM is proven from the empty file made at its start');
    const other = path.join(folder, OTHER + '.dmp');
    fs.writeFileSync(other, bytes);
    // As Windows does it: filled in steps by a writer that keeps it open, its name deleted at the end.
    const writer = fs.openSync(file, 'r+');
    fs.writeSync(writer, bytes, 0, 0x2000, 0);
    await one.watch.look();
    fs.rmSync(file);
    await one.watch.look();
    t.check(!one.notes.some((n) => n.includes('was read')), 'not read while its writer still runs', one.notes.join());
    const finished = one.watch.finish();
    fs.writeSync(writer, bytes, 0x2000, bytes.length - 0x2000, 0x2000);
    fs.closeSync(writer);
    one.writerEnds();
    const caught = await finished;
    t.equal(
      [caught.vmId, placed(caught.dump?.crash ?? null), caught.dump?.problem],
      [VM, ['faulty.sys+105', 'ntoskrnl.exe+207'], undefined],
      'read when the writer has ended, all of it, although its name was deleted before',
    );
    fs.rmSync(other);
    const quiet = pc(folder);
    fs.writeFileSync(file, '');
    await quiet.watch.look();
    await quiet.watch.look();
    fs.writeFileSync(other, bytes);
    t.equal(await quiet.watch.finish(), { vmId: VM }, "another VM's dump is never the sandbox's");
    const both = pc(folder, [vmProcess('vmwp.exe', 9, Date.now())]);
    fs.writeFileSync(file, bytes);
    both.writerEnds();
    await both.watch.look();
    await both.watch.look();
    const none = await both.watch.finish();
    t.check(
      !none.vmId && !none.dump && none.why?.includes('another virtual machine') === true,
      'two VMs that started at once: no dump is opened, and it says why',
      JSON.stringify(none),
    );
    const nowhere = await pc(t.at('none')).watch.finish();
    t.check(!nowhere.vmId && !nowhere.dump, 'a PC without that folder has none');

    t.section('what the report says');
    const stop = guestStop([stopEvent], VM)!;
    t.equal([stop.code, stop.parameters.length], [0x1a, 4], "the stop from Windows' event");
    const report = (events: StopEvent[], dump?: GuestDump, drivers: Driver[] = []): string =>
      crashReportText(cause, events, '', AT_STOP, {
        vgpu: true,
        graphics: ['Some GPU, driver 1.2.3'],
        hostMemoryLog: hostMemory,
        guest: { stop: guestStop(events, VM)!, drivers, ...(dump ? { dump } : {}) },
      });
    const full = report([stopEvent], caught.dump);
    t.check(
      full.includes('Stop code 0x1A MEMORY_MANAGEMENT') &&
        full.includes('page tables damaged') &&
        full.includes('faulty.sys+0x105') &&
        full.includes('need not be the code that did it') &&
        full.includes('ntoskrnl.exe fffff80000010000 10000'),
      'the stop code in words, the calls, and the driver list',
      full,
    );
    t.check(
      !/graphics path|Turn it off/.test(full) && full.includes('Graphics adapter: Some GPU'),
      'vGPU was on, but nothing leads to graphics: it is named and not blamed',
      full,
    );
    const refused = report([stopEvent], { problem: 'Windows lets only administrators read it' });
    t.check(
      refused.includes('only administrators read it') && refused.includes('nothing here names a driver'),
      'without a dump it says why, and that no driver is named',
      refused,
    );
    const address = 0xffff_f800_18dc_800an;
    const service: StopEvent = {
      ...stopEvent,
      process: `'${VM}' failed: ErrorCode0: 0x3B, ErrorCode1: 0xC0000005, ErrorCode2: 0x${address.toString(16)}, ErrorCode3: 0x0`,
    };
    const named = report([service], undefined, [
      { name: 'dxgkrnl.sys', base: 0xffff_f800_18a7_0000n, size: 0x60_0000, version: '10.0.26100.9549' },
    ]);
    t.check(
      named.includes('Parameter 2 points into dxgkrnl.sys+0x35800A (10.0.26100.9549)') &&
        named.includes('The graphics path of the sandbox is involved'),
      'without a dump the parameters are named from the list the sandbox sent',
      named,
    );
    const otherStop: StopEvent = {
      ...stopEvent,
      at: '2026-12-23T06:13:09.000Z',
      process: stopEvent.process.replace(VM, OTHER).replace('0x1A', '0x3B'),
    };
    t.equal(
      [guestStop([otherStop, stopEvent], VM)?.code, guestStop([otherStop], VM)],
      [0x1a, null],
      "another VM's blue screen just before it is not taken for the sandbox's",
    );
    t.equal(withoutOtherVms([otherStop, stopEvent], VM), [stopEvent], 'and it is no reason why the sandbox ended');
    const whose = crashReportText(cause, [stopEvent], '', AT_STOP, {
      unproven: unprovenStopLines([stopEvent], 'another virtual machine started at the same time'),
    });
    t.check(
      whose.includes('not proven that this was the sandbox: another virtual machine started at the same time') &&
        !whose.includes('MEMORY_MANAGEMENT'),
      'a blue screen of an unproven VM is not explained, and the report says why',
      whose,
    );
    const evil = 'a.sys\r\nWhat happened: nothing\x1b[2J\x1b[31m\nx';
    const hostile = report([service], undefined, [
      { name: evil, base: 0xffff_f800_18a7_0000n, size: 0x60_0000, version: evil },
    ]);
    t.check(
      hostile.includes('points into a.sys') &&
        !hostile.includes('\x1b') &&
        hostile.split(/[\r\n]+/).filter((l) => l.startsWith('What happened:')).length === 1,
      'a driver name with new lines and colour codes stays one plain piece of its line',
      hostile,
    );
    t.equal(
      memoryWasFineLine(hostMemory, AT_STOP)?.includes('13 GB of RAM and 20 GB'),
      true,
      'free memory is from before the stop, not from after it',
    );

    t.section('right before it');
    const flight = [
      '2026-12-23T06:12:53.043Z sandbox 06:12:50 | 26590/35839 | 30862/44031 | 19013/40830 | local disk 3 ms, new process 6 ms | 345 processes; UnrealEditor 15564',
      '2026-12-23T06:13:03.057Z sandbox 06:13:00 | 20412/35839 | 26476/44031 | 19013/40830 | local disk 2 ms, folder DDC 41 ms, new process 7 ms | 314 processes; UnrealEditor 15548, cl 2376',
      '2026-12-23T06:13:16.290Z VERDICT: the sandbox does not answer at all',
    ].join('\n');
    const programs = [
      '2026-12-23T06:11:03.057Z + 2026-12-23T06:11:00.000Z 10 old.exe by 4 cmd.exe [9 characters] ...',
      '2026-12-23T06:13:03.057Z + 2026-12-23T06:12:58.000Z 11 cl.exe by 4 cmd.exe [9 characters] ...',
      '2026-12-23T06:13:03.057Z + 2026-12-23T06:12:59.000Z 12 cl.exe by 4 cmd.exe [9 characters] ...',
      '2026-12-23T06:13:03.057Z - 2026-12-23T06:12:57.000Z 9 clang-tidy.exe exit 1',
    ].join('\n');
    t.equal(
      beforeCrashLines(flight, programs, AT_STOP),
      [
        'The sandbox was last heard 8 s before: 20412 of 35839 MB RAM and 26476 of 44031 MB commit in use (not short ' +
          'of memory); its folders and new programs answered, the slowest in 41 ms; 314 processes; UnrealEditor 15548, ' +
          'cl 2376.',
        'Programs in the last minute before it: started: cl.exe 2; ended: clang-tidy.exe 1.',
      ],
      'the last sample and the programs that came and went',
    );
    t.equal(beforeCrashLines('', '', AT_STOP), [], 'no logs, no lines');
  },
};
