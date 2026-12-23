// What a blue screen inside the sandbox says about its cause (pure): the stop code from Windows' event, the drivers its
// parameters point into, and the calls from the dump. It names what is seen and no more: a driver is only mentioned
// when an address leads to it. Every name comes from the sandbox (its dump or its recorder) and is shown with
// oneLine, so none can add a line to the report.
import { oneLine } from './freeze-record.js';
import type { GuestDump } from './guest-dump.js';
import { driverAt, type Driver } from './kernel-dump.js';
import { namesVm, type StopEvent } from './stop-events.js';

/** The stop as Windows logged it on this PC (Hyper-V-Worker 18590). */
export interface GuestStop {
  readonly code: number;
  readonly parameters: readonly bigint[];
}

export interface GuestCrashEvidence {
  readonly stop: GuestStop;
  /** What became of its dump, when one was seen. */
  readonly dump?: GuestDump;
  /** Windows still writes the dump; the report is completed when it is there. */
  readonly writing?: boolean;
  /** The drivers the sandbox named while it ran. */
  readonly drivers: readonly Driver[];
}

/** Names as on Microsoft Learn, "Bug check code reference". */
const STOP_NAMES: Readonly<Record<number, string>> = {
  0x0a: 'IRQL_NOT_LESS_OR_EQUAL',
  0x19: 'BAD_POOL_HEADER',
  0x1a: 'MEMORY_MANAGEMENT',
  0x1e: 'KMODE_EXCEPTION_NOT_HANDLED',
  0x24: 'NTFS_FILE_SYSTEM',
  0x3b: 'SYSTEM_SERVICE_EXCEPTION',
  0x4e: 'PFN_LIST_CORRUPT',
  0x50: 'PAGE_FAULT_IN_NONPAGED_AREA',
  0x7a: 'KERNEL_DATA_INPAGE_ERROR',
  0x7e: 'SYSTEM_THREAD_EXCEPTION_NOT_HANDLED',
  0x7f: 'UNEXPECTED_KERNEL_MODE_TRAP',
  0x9f: 'DRIVER_POWER_STATE_FAILURE',
  0xc2: 'BAD_POOL_CALLER',
  0xd1: 'DRIVER_IRQL_NOT_LESS_OR_EQUAL',
  0xef: 'CRITICAL_PROCESS_DIED',
  0x101: 'CLOCK_WATCHDOG_TIMEOUT',
  0x109: 'CRITICAL_STRUCTURE_CORRUPTION',
  0x116: 'VIDEO_TDR_FAILURE',
  0x133: 'DPC_WATCHDOG_VIOLATION',
  0x139: 'KERNEL_SECURITY_CHECK_FAILURE',
  0x13a: 'KERNEL_MODE_HEAP_CORRUPTION',
};
/** Stops where Windows found its own memory damaged, maybe long after it happened. */
const DAMAGE: readonly number[] = [0x19, 0x1a, 0x4e, 0x109, 0x139, 0x13a];
/** The first parameter of 0x1A, for the values about page tables (Microsoft Learn, "Bug Check 0x1A"). */
const PAGE_TABLE_DAMAGE: readonly bigint[] = [0x403n, 0x411n, 0x41790n, 0x41792n, 0x61941n];
const GRAPHICS_DRIVER = /^(dxgkrnl|dxgmms\d*|nvlddmkm|amdkmdag|igdkmd\w*|basicdisplay|basicrender)\.sys$/i;
const DRIVERS_PER_LINE = 3;

const hex = (value: bigint | number): string => '0x' + value.toString(16).toUpperCase();

const isGuestStop = (e: StopEvent): boolean => e.id === 18590 && /hyper-v-worker/i.test(e.provider);

/** The blue screen of the VM `vmId` among these events, or null. */
export function guestStop(events: readonly StopEvent[], vmId: string): GuestStop | null {
  const event = events.find((e) => isGuestStop(e) && namesVm(e, vmId));
  const codes = [0, 1, 2, 3, 4].map(
    (n) => new RegExp('ErrorCode' + n + ':\\s*(0x[0-9a-f]{1,16})\\b', 'i').exec(event?.process ?? '')?.[1],
  );
  if (!codes[0]) return null;
  return {
    code: Number(codes[0]),
    parameters: codes.slice(1).flatMap((c) => (c ? [BigInt(c)] : [])),
  };
}

/** For a blue screen of a VM that could not be proven to be the sandbox; [] when there was none. */
export function unprovenStopLines(events: readonly StopEvent[], why: string | undefined): string[] {
  if (!events.some(isGuestStop)) return [];
  return [
    'Windows logged a blue screen inside a virtual machine (event 18590 below), but it is not proven that this was the sandbox: ' +
      (why ?? 'the background helper did not see it start') +
      '.',
    'So no dump was opened, and what the event says is left out: it may be about another virtual machine. Event Viewer has it (Hyper-V-Worker, Admin).',
  ];
}

/** "dxgkrnl.sys+0x35800A (10.0.26100.9549)", or null when the address is in no driver. */
function place(drivers: readonly Driver[], address: bigint): string | null {
  const driver = driverAt(drivers, address);
  if (!driver) return null;
  const version = driver.version ? ' (' + oneLine(driver.version) + ')' : '';
  return oneLine(driver.name) + '+' + hex(address - driver.base) + version;
}

/** The report's lines about a blue screen inside the sandbox. */
export function guestCrashLines({ stop, dump, writing, drivers }: GuestCrashEvidence): string[] {
  const loaded = loadedDriversOf({ stop, drivers, ...(dump ? { dump } : {}) });
  const name = STOP_NAMES[stop.code];
  const calls = dump?.crash?.calls ?? [];
  const pointed = stop.parameters.flatMap((p, i) => {
    const where = place(loaded, p);
    return where ? ['Parameter ' + (i + 1) + ' points into ' + where + '.'] : [];
  });
  const graphics = [...stop.parameters, ...calls].map((a) => driverAt(loaded, a)?.name).find(isGraphics);
  return [
    'Stop code ' +
      hex(stop.code) +
      (name ? ' ' + name : '') +
      ', parameters ' +
      stop.parameters.map(hex).join(', ') +
      '.',
    ...(stop.code === 0x1a && PAGE_TABLE_DAMAGE.includes(stop.parameters[0] ?? 0n)
      ? ['Windows found an entry of its page tables damaged (0x1A, ' + hex(stop.parameters[0]!) + ').']
      : []),
    ...pointed,
    ...(calls.length
      ? [
          'What the dump shows: the calls that led to the stop, newest first (some can be left over from earlier calls):',
          ...calls.map((a) => '  ' + place(loaded, a)),
        ]
      : []),
    ...(DAMAGE.includes(stop.code)
      ? ['This stop means that memory was found damaged: the code that found it need not be the code that did it.']
      : []),
    ...(graphics ? ['The graphics path of the sandbox is involved: ' + oneLine(graphics) + ' is named above.'] : []),
    ...(calls.length ? [] : [writing ? WRITING : noCalls(dump)]),
    ...(loaded.length ? [] : [NO_DRIVERS]),
    ...(pointed.length || calls.length ? [] : ['So nothing here names a driver as the cause.']),
  ];
}

const isGraphics = (name: string | undefined): boolean => name !== undefined && GRAPHICS_DRIVER.test(name);

const NO_DRIVERS =
  'Addresses have no names here: the sandbox names its drivers to this PC once its start-up is over, and no list came.';

const WRITING =
  "Windows was still writing the sandbox's dump when this report was made. What it shows is added to the crash report on " +
  'your PC when it is complete, and to its copy in the data folder unless a new sandbox has started by then.';

function noCalls(dump: GuestDump | undefined): string {
  const why = dump?.problem ?? dump?.crash?.missing;
  if (why) return "The calls that led to it could not be read from the sandbox's dump: " + oneLine(why) + '.';
  return "The sandbox's dump was not seen: Windows deletes it when the sandbox has closed, and no helper was watching.";
}

/** The drivers of the dump, with the versions the sandbox gave; without a dump the ones the sandbox named. */
export function loadedDriversOf({ dump, drivers }: GuestCrashEvidence): readonly Driver[] {
  const inDump = dump?.crash?.drivers;
  if (!inDump?.length) return drivers;
  return inDump.map((d) => {
    const version = d.version ?? drivers.find((k) => k.base === d.base)?.version;
    return version ? { ...d, version } : d;
  });
}

/** Every driver with where it was, its size, its link stamp (these two find its symbols) and its version. */
export function driverListLines(drivers: readonly Driver[]): string[] {
  const all = drivers.map((d) =>
    [
      oneLine(d.name),
      d.base.toString(16),
      d.size.toString(16),
      ...(d.stamp === undefined ? [] : [d.stamp.toString(16).toUpperCase().padStart(8, '0')]),
      ...(d.version ? [oneLine(d.version)] : []),
    ].join(' '),
  );
  const lines: string[] = [];
  for (let i = 0; i < all.length; i += DRIVERS_PER_LINE) lines.push(all.slice(i, i + DRIVERS_PER_LINE).join(' | '));
  return lines;
}
