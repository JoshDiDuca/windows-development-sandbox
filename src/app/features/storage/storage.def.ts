// Storage: where the saved data (tools, logins, history, logs) lives, moving it to another folder or switching to one
// without moving, and contained storage (beta: a disk image). Pure: schemas, labels and the view; storage.run.ts does
// the work. Sizes come as bytes and as words (the run measures; bytesText formats).
import { z } from 'zod';
import {
  action,
  bytesText,
  defineOperation,
  defineQuery,
  defineView,
  plural,
  type Fact,
  type Page,
  type Section,
} from '../../kernel/index.js';
import { browseFolder } from '../files/files.def.js';

const MeasuredSchema = z.object({
  bytes: z.number().describe('Bytes counted'),
  files: z.number().describe('Files counted'),
  partial: z.boolean().describe('The count stopped at its limit: there is at least this much'),
});

export const StorageShowSchema = z.object({
  root: z.string().describe('The folder your saved data is in'),
  exists: z.boolean().describe('It exists'),
  holdsData: z.boolean().describe('Something is in it'),
  measured: MeasuredSchema.nullable().describe('Its size; null when not measured'),
  size: z.string().describe('Its size in words; "nothing in it yet" when empty; "not measured yet" when not counted'),
  defaultRoot: z.string().describe('The default folder'),
  defaultInUse: z.boolean().describe('The default folder is the one in use'),
  otherFoldersWithData: z.array(z.string()).describe('Other folders that hold data'),
});
export type StorageShow = z.output<typeof StorageShowSchema>;

export const showStorage = defineQuery({
  id: 'storage.show',
  title: 'Data folder',
  summary: 'where your saved data lives',
  input: z.object({ measure: z.boolean().default(true).describe('add up its size (big folders take a moment)') }),
  output: StorageShowSchema,
  text: (o) =>
    [
      'Your saved data is in: ' + o.root,
      '  ' + o.size,
      'The default folder is: ' + o.defaultRoot + (o.defaultInUse ? ' (in use)' : ''),
      ...o.otherFoldersWithData.map((f) => 'Another folder with data: ' + f),
      '',
      'Move it with: sandbox storage move <folder>  (or switch without moving: sandbox storage use <folder>)',
      'What takes the space: sandbox data',
    ].join('\n'),
  cli: {
    name: 'storage',
    action: 'show',
    json: true,
    // The --json shape `sandbox storage` has always printed.
    shapeJson: (o) => ({
      root: o.root,
      exists: o.exists,
      ...(o.measured ?? { bytes: 0, files: 0, partial: false }),
      defaultRoot: o.defaultRoot,
      otherFoldersWithData: o.otherFoldersWithData,
    }),
  },
});

const MoveOutputSchema = z.object({
  from: z.string().describe('The old folder'),
  to: z.string().describe('The new folder'),
  copied: z.boolean().describe('It was copied (another drive)'),
  files: z.number().describe('Files moved'),
  bytes: z.number().describe('Bytes moved'),
  pinned: z.string().describe('What storage.root now says'),
  removedOld: z.boolean().describe('The old folder is gone'),
  notes: z.array(z.string()).describe('Extra notes'),
  message: z.string().describe('What happened'),
});

export const moveStorage = defineOperation({
  id: 'storage.move',
  title: 'Move the data…',
  summary: 'move your saved data to another folder',
  input: z.object({
    folder: z.string().optional().describe('the folder to move to'),
    keepOld: z.boolean().default(false).describe('copy instead of moving: the old folder stays (needs room for both)'),
  }),
  output: MoveOutputSchema,
  text: (o) => o.message,
  cli: {
    name: 'storage',
    action: 'move',
    positional: ['folder'],
    flags: { keepOld: { flag: '--keep-old' } },
    json: true,
    shapeJson: ({ message: _message, ...result }) => result,
  },
});

export const useStorage = defineOperation({
  id: 'storage.use',
  title: 'Use another folder…',
  summary: 'use another folder for your saved data, without moving it',
  input: z.object({ folder: z.string().optional().describe('the folder to use') }),
  output: z.object({ message: z.string().describe('What happened') }),
  text: (o) => o.message,
  cli: { name: 'storage', action: 'use', positional: ['folder'] },
});

export const changeDataFolder = defineOperation({
  id: 'storage.change',
  title: 'Data folder',
  summary: 'pick another folder for your saved data, then move it there or switch to it',
  input: z.object({}),
  output: z.object({ message: z.string().describe('What happened') }),
  text: (o) => o.message,
  surfaces: { except: { cli: 'the command line has storage move <folder> and storage use <folder>' } },
});

export const ContainedStatusSchema = z.object({
  setting: z.enum(['off', 'vhdx']).describe('storage.contained'),
  maxGb: z.number().describe('storage.containedMaxGb'),
  available: z.boolean().describe('This PC can use it'),
  reasons: z.array(z.string()).describe('Why not'),
  fixes: z.array(z.string()).describe('What would fix it'),
  image: z.string().describe('The disk image file'),
  imageExists: z.boolean().describe('It exists'),
  imageBytes: z.number().nullable().describe('Its size on disk'),
  mountFolder: z.string().describe('Where it is mounted'),
  recordedMounted: z.boolean().describe('The record says it is mounted'),
  holders: z.number().describe('Sandboxes using it'),
  mountedNow: z.boolean().nullable().describe('It is mounted now (null: not checked)'),
});
export type ContainedStatus = z.output<typeof ContainedStatusSchema>;

export const containedStatus = defineQuery({
  id: 'storage.containedStatus',
  title: 'Contained storage (beta)',
  summary: '(beta) the disk image for tools, state and logs',
  input: z.object({}),
  output: ContainedStatusSchema,
  text: (o) =>
    [
      'Contained storage (beta, untested on a real PC)',
      '  setting:      storage.contained = ' + o.setting + ' (limit ' + o.maxGb + ' GB)',
      '  this PC:      ' +
        (o.available ? 'can use it' : 'cannot use it: ' + o.reasons.join(' ') + ' ' + o.fixes.join(' ')),
      '  image:        ' +
        o.image +
        (o.imageExists ? ' (' + bytesText(o.imageBytes ?? 0) + ' on disk)' : ' (not made yet)'),
      '  mount folder: ' + o.mountFolder,
      ...(o.mountedNow === null
        ? []
        : [
            '  mounted now:  ' +
              (o.mountedNow ? 'yes' : 'no') +
              (o.recordedMounted !== o.mountedNow
                ? ' (the record says ' + (o.recordedMounted ? 'yes' : 'no') + '; sandbox doctor looks into it)'
                : ''),
          ]),
      '',
      'Turn it on with: sandbox storage contained on   Turn it off with: sandbox storage contained off',
    ].join('\n'),
  cli: { name: 'storage', action: 'contained status', json: true, shapeJson: ({ fixes: _fixes, ...rest }) => rest },
});

export const containedOn = defineOperation({
  id: 'storage.containedOn',
  title: 'Turn contained storage on…',
  summary: '(beta) keep tools, state and logs in a disk image',
  input: z.object({}),
  output: z.object({ message: z.string().describe('What happened') }),
  text: (o) => o.message,
  cli: { name: 'storage', action: 'contained on' },
});

export const containedOff = defineOperation({
  id: 'storage.containedOff',
  title: 'Turn contained storage off…',
  summary: '(beta) move tools, state and logs back into plain folders',
  danger: true,
  input: z.object({}),
  output: z.object({ message: z.string().describe('What happened') }),
  text: (o) => o.message,
  cli: { name: 'storage', action: 'contained off' },
});

/** The Storage page: the data folder (change, move, use another), then contained storage (beta). */
export function storagePage(o: StorageShow, c: ContainedStatus): Page {
  // Move and use another folder are the two ways to change it (the same choice as the Data folder setting).
  const data: Section = {
    id: 'folder',
    title: 'Data folder',
    description: 'Where your tools, logins, history and logs are kept between sandboxes.',
    facts: [
      { id: 'folder', label: 'Folder', value: o.root, valueKind: 'machine' },
      { id: 'size', label: 'Size', value: o.size },
      {
        id: 'default',
        label: 'Default folder',
        value: o.defaultRoot + (o.defaultInUse ? ' (in use)' : ''),
        valueKind: 'machine',
      },
      ...o.otherFoldersWithData.map((f, i): Fact => ({
        id: 'other:' + i,
        label: 'Other folder with data',
        value: f,
        valueKind: 'machine',
      })),
    ],
    actions: [action(moveStorage, {}), action(useStorage, {})],
  };
  const contained: Section = {
    id: 'contained',
    title: 'Contained storage (beta)',
    description:
      'Beta, and not yet tested on a real PC: keeps the sandbox tools, state and logs in one disk image file.',
    facts: [
      {
        id: 'setting',
        label: 'Turned on',
        value: c.setting === 'vhdx' ? 'yes' : 'no',
        tone: c.setting === 'vhdx' ? 'ok' : 'muted',
      },
      {
        id: 'pc',
        label: 'This PC',
        value: c.available ? 'can use it' : 'cannot use it',
        tone: c.available ? 'ok' : 'warn',
        ...(c.available ? {} : { description: [...c.reasons, ...c.fixes].join(' ') }),
      },
      {
        id: 'image',
        label: 'Image',
        value: c.imageExists ? bytesText(c.imageBytes ?? 0) + ' on disk' : 'not made yet',
        description: c.image,
      },
      { id: 'mount', label: 'Mount folder', value: c.mountFolder, valueKind: 'machine' },
      {
        id: 'mounted',
        label: 'Mounted now',
        value: c.mountedNow === null ? 'not checked' : c.mountedNow ? 'yes' : 'no',
      },
    ],
    actions: c.setting === 'off' ? [action(containedOn, {})] : [action(containedOff, {})],
  };
  return { title: 'Storage', sections: [data, contained] };
}

export const storageView = defineView({
  id: 'storage',
  title: 'Storage',
  summary: 'Where your saved data lives: move it, switch folders, (beta) a disk image.',
  queries: { storage: showStorage, contained: containedStatus },
  operations: [changeDataFolder, moveStorage, useStorage, containedOn, containedOff],
  pickers: [browseFolder],
  inputs: () => ({ storage: { measure: true } }),
  build: ({ storage, contained }) => storagePage(storage, contained),
});

const BuildDiskGuestSchema = z.object({
  state: z.enum(['ready', 'preparing', 'off', 'failed']).describe('What the sandbox says it is doing with the disk'),
  message: z.string().describe('Its last message'),
  sizeGb: z.number().describe('Size of the disk inside the sandbox in GB'),
  usedGb: z.number().describe('Used inside it in GB'),
  bound: z.number().describe('Folders kept on it'),
  paused: z.boolean().optional().describe("This PC's drive is nearly full and the sandbox stopped growing the disk"),
});

export const BuildDiskStatusSchema = z.object({
  enabled: z.boolean().describe('storage.buildDisk.enabled'),
  maxGb: z.number().describe('storage.buildDisk.maxGb'),
  minFreeGb: z.number().describe('storage.buildDisk.minFreeGb'),
  copyBinaries: z.boolean().describe('storage.buildDisk.copyBinaries'),
  folders: z.array(z.string()).describe('storage.buildDisk.folders'),
  folder: z.string().describe('The folder on this PC that holds the image'),
  image: z.string().describe('The image file'),
  imageBytes: z.number().nullable().describe('Its size on this PC; null when there is none'),
  freeGb: z.number().nullable().describe("Free space on this PC's drive in GB; null when unknown"),
  running: z.boolean().describe('A sandbox is running (only then the sandbox status below is current)'),
  guest: BuildDiskGuestSchema.nullable().describe('What the sandbox reports; null when none runs or it said nothing'),
});
export type BuildDiskStatus = z.output<typeof BuildDiskStatusSchema>;

/** Something the owner should act on (null: nothing): a nearly full PC drive, or a file near its limit. */
export function buildDiskWarning(
  o: Pick<BuildDiskStatus, 'maxGb' | 'minFreeGb' | 'imageBytes' | 'freeGb' | 'guest'>,
): string | null {
  const fix = ' Free space, or run: sandbox build-disk reset';
  if (o.guest?.paused) return "This PC's drive is nearly full, so the sandbox stopped copying." + fix;
  if (o.freeGb !== null && o.freeGb < o.minFreeGb + 10)
    return "This PC's drive has only " + Math.floor(o.freeGb) + ' GB free, and the build disk file only grows.' + fix;
  if (o.imageBytes !== null && o.imageBytes > 0.8 * o.maxGb * 1024 ** 3)
    return 'The build disk file is over 80% of its ' + o.maxGb + ' GB limit.' + fix;
  return null;
}

/** The one line of the disk's state: "ready, 12 GB of 128 GB used, 9 folders", "on, starts with the next sandbox". */
export function buildDiskLine(o: Pick<BuildDiskStatus, 'enabled' | 'maxGb' | 'imageBytes' | 'guest'>): string {
  if (o.guest && o.guest.state !== 'off')
    return (
      (o.guest.state === 'ready'
        ? 'ready, ' +
          o.guest.usedGb.toFixed(1) +
          ' of ' +
          o.guest.sizeGb +
          ' GB used, ' +
          plural(o.guest.bound, 'folder')
        : o.guest.state) + (o.guest.message ? ': ' + o.guest.message : '')
    );
  if (!o.enabled)
    return o.imageBytes === null ? 'off' : 'off (the file is still on this PC; sandbox build-disk reset removes it)';
  return o.imageBytes === null ? 'on, made by the next sandbox' : 'on, used by the next sandbox';
}

export const buildDiskStatus = defineQuery({
  id: 'storage.buildDiskStatus',
  title: 'Build disk',
  summary: 'the disk image that keeps build outputs off the shared project folder',
  input: z.object({}),
  output: BuildDiskStatusSchema,
  text: (o) =>
    [
      'Build disk: ' + buildDiskLine(o),
      ...(buildDiskWarning(o) ? ['  WARNING:  ' + buildDiskWarning(o)] : []),
      '  setting:  storage.buildDisk.enabled = ' +
        o.enabled +
        ' (limit ' +
        o.maxGb +
        ' GB, needs ' +
        o.minFreeGb +
        ' GB free on this PC)',
      '  file:     ' +
        o.image +
        (o.imageBytes === null ? ' (not made yet)' : ' (' + bytesText(o.imageBytes) + ' on this PC)'),
      '  Binaries: ' + (o.copyBinaries ? 'copied back to the project folder after a build' : 'stay on the disk'),
      ...(o.folders.length ? ['  extra folders: ' + o.folders.join(', ')] : []),
      '',
      'Delete the file (a fresh start, or a new limit): sandbox build-disk reset',
    ].join('\n'),
  cli: { name: 'build-disk', action: 'status', json: true },
});

export const buildDiskReset = defineOperation({
  id: 'storage.buildDiskReset',
  title: 'Reset the build disk…',
  summary: 'delete the build disk file: builds start from scratch',
  danger: true,
  input: z.object({}),
  output: z.object({ message: z.string().describe('What happened'), bytes: z.number().describe('Bytes freed') }),
  text: (o) => o.message,
  cli: { name: 'build-disk', action: 'reset' },
});

/** The Build disk page. */
export function buildDiskPage(o: BuildDiskStatus): Page {
  const line = buildDiskLine(o);
  const section: Section = {
    id: 'build-disk',
    title: 'Build disk',
    description:
      'Unreal Intermediate and Binaries (and extra folders you list) live in a disk image the sandbox mounts as a local drive: faster, and kept between sandboxes. This PC never opens the image.',
    facts: [
      {
        id: 'state',
        label: 'State',
        value: line,
        valueKind: 'sentence',
        tone: o.guest?.state === 'failed' || buildDiskWarning(o) ? 'warn' : o.guest?.state === 'ready' ? 'ok' : 'muted',
        ...(buildDiskWarning(o) ? { description: buildDiskWarning(o) ?? '' } : {}),
      },
      {
        id: 'setting',
        label: 'Turned on',
        value: o.enabled ? 'yes' : 'no',
        description: 'Setting: storage.buildDisk.enabled',
      },
      {
        id: 'file',
        label: 'File on this PC',
        value: o.imageBytes === null ? 'not made yet' : bytesText(o.imageBytes),
        description: o.image,
      },
      { id: 'limit', label: 'Limit', value: o.maxGb + ' GB' },
      { id: 'binaries', label: 'Binaries', value: o.copyBinaries ? 'copied back after a build' : 'stay on the disk' },
    ],
    actions: o.imageBytes === null ? [] : [action(buildDiskReset, {})],
  };
  return { title: 'Build disk', sections: [section] };
}

export const buildDiskView = defineView({
  id: 'buildDisk',
  title: 'Build disk',
  summary: 'The disk image for build outputs: its size and a reset.',
  queries: { buildDisk: buildDiskStatus },
  operations: [buildDiskReset],
  build: ({ buildDisk }) => buildDiskPage(buildDisk),
});
