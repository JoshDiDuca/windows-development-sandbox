// sandbox.clipboard and sandbox.clipboardDirection: modes, directions, and how both sides keep their helper running and
// connected. What the helpers copy, and when, is in clipboard-live.
import fs from 'node:fs';
import path from 'node:path';
import {
  asDirection,
  clipboardLine,
  compareDirection,
  directionOf,
  HCS_CLIPBOARD_NOTE,
  narrowDirection,
  NETWORK_CLIPBOARD_NOTE,
  resolveClipboard,
  SHARED_PC_NOTE,
  sharedDirectionNote,
  sidesOf,
  type ClipboardDirection,
  type ClipboardMode,
  type ClipboardPlan,
} from '../core/clipboard.js';
import { DEFAULTS } from '../core/config/index.js';
import type { Config } from '../core/types.js';
import { launchSummary, type GeneratedSandbox } from '../cli/commands/launch/summary.js';
import { clipboardFinding } from '../cli/commands/repair/checks/sandbox.js';
import {
  HostClipboardBridge,
  readClipboardSettings,
  removeOldClipboardFolder,
  saveClipboardSettings,
  type ClipboardSettings,
  type HostClipboardPort,
} from '../host/clipboard/index.js';
import { SecretsFileSchema } from '../shared/channel/secrets.js';
import { lineFeed, newClipboardLink, type ClipboardLink } from '../shared/clipboard/index.js';
import { CLIPBOARD_RULE, hostRuleCommands } from '../shared/network/index.js';
import { GuestClipboardBridge, type GuestClipboardHelper } from '../guest/daemon/clipboard-bridge.js';
import { buildWsb } from '../host/launch/index.js';
import { hostStateFile } from '../host/storage/index.js';
import type { Suite } from './support/suite.js';

type Engine = Config['sandbox']['engine'];

const plan = (
  clipboard: ClipboardMode,
  clipboardDirection: ClipboardDirection,
  engine: Engine,
  protectedClient = true,
): ClipboardPlan => resolveClipboard({ ...DEFAULTS.sandbox, clipboard, clipboardDirection, engine, protectedClient });

const summary = (p: ClipboardPlan): unknown[] => [
  p.mode,
  p.sharedClipboard,
  p.protectedClient,
  p.bridge,
  p.toPc,
  p.toSandbox,
  p.note,
];

export const clipboardSuite: Suite = {
  name: 'clipboard',
  title: 'clipboard: modes, directions, and the two bridges',
  run: async (t, f) => {
    t.section('modes');
    t.equal(
      [
        summary(plan('off', 'both', 'windows-sandbox')),
        summary(plan('off', 'toPc', 'hcs', false)),
        summary(plan('text', 'both', 'windows-sandbox')),
        summary(plan('text', 'toPc', 'windows-sandbox', false)),
        summary(plan('text', 'toSandbox', 'hcs')),
        summary(plan('shared', 'both', 'windows-sandbox')),
        summary(plan('shared', 'both', 'windows-sandbox', false)),
        summary(plan('shared', 'toPc', 'windows-sandbox')),
        summary(plan('shared', 'toSandbox', 'windows-sandbox', false)),
        summary(plan('shared', 'both', 'hcs')),
      ],
      [
        ['off', false, true, false, false, false, null],
        ['off', false, false, false, false, false, null],
        ['text', false, true, true, true, true, null],
        ['text', false, false, true, true, false, null],
        ['text', false, true, false, false, true, null],
        ['shared', true, false, false, true, true, SHARED_PC_NOTE],
        ['shared', true, false, false, true, true, null],
        ['text', false, true, true, true, false, sharedDirectionNote('toPc')],
        ['text', false, false, true, false, true, sharedDirectionNote('toSandbox')],
        ['text', false, true, false, true, true, HCS_CLIPBOARD_NOTE],
      ],
      'every row of the behaviour table',
    );
    t.equal(
      [plan('shared', 'toPc', 'windows-sandbox').direction, plan('shared', 'both', 'hcs').direction],
      ['toPc', 'both'],
      'the plan keeps your direction',
    );

    const offline = { ...DEFAULTS.sandbox, networking: false } as const;
    t.equal(
      [
        summary(resolveClipboard(offline)),
        resolveClipboard({ ...offline, clipboard: 'shared' }).mode,
        resolveClipboard({ ...offline, engine: 'hcs' }).mode,
      ],
      [['off', false, true, false, false, false, NETWORK_CLIPBOARD_NOTE], 'shared', 'text'],
      'without networking the text clipboard is off and says why; the others do not need it',
    );

    t.section('the one-line texts');
    t.equal(
      [
        clipboardLine(plan('off', 'both', 'windows-sandbox'), 'windows-sandbox'),
        clipboardLine(plan('text', 'both', 'windows-sandbox'), 'windows-sandbox'),
        clipboardLine(plan('text', 'toPc', 'windows-sandbox', false), 'windows-sandbox'),
        clipboardLine(plan('text', 'toSandbox', 'windows-sandbox'), 'windows-sandbox'),
        clipboardLine(plan('text', 'both', 'hcs'), 'hcs'),
        clipboardLine(plan('shared', 'both', 'windows-sandbox'), 'windows-sandbox'),
      ],
      [
        'off',
        'text both ways (Protected Client on)',
        'text from the sandbox to this PC only (Protected Client off)',
        'text from this PC into the sandbox only (Protected Client on)',
        'text through attached terminals',
        'shared: text, images and files both ways (Protected Client off)',
      ],
      'what each mode says about itself',
    );

    t.section('directions');
    t.equal(
      [sidesOf('both'), sidesOf('toPc'), sidesOf('toSandbox')],
      [
        { toPc: true, toSandbox: true },
        { toPc: true, toSandbox: false },
        { toPc: false, toSandbox: true },
      ],
      'sidesOf',
    );
    t.equal(
      [
        directionOf({ toPc: true, toSandbox: true }),
        directionOf({ toPc: true, toSandbox: false }),
        directionOf({ toPc: false, toSandbox: true }),
        directionOf({ toPc: false, toSandbox: false }),
      ],
      ['both', 'toPc', 'toSandbox', null],
      'directionOf',
    );
    t.equal(
      [
        narrowDirection('both', 'toPc'),
        narrowDirection('toSandbox', 'both'),
        narrowDirection('toPc', 'toPc'),
        narrowDirection('toPc', 'toSandbox'),
      ],
      ['toPc', 'toSandbox', 'toPc', null],
      'narrowDirection keeps what both allow',
    );
    t.equal(
      [
        compareDirection('both', 'toPc'),
        compareDirection('toPc', 'both'),
        compareDirection('toPc', 'toPc'),
        compareDirection('toPc', 'toSandbox'),
      ],
      [1, -1, 0, 1],
      'compareDirection: narrower = 1, wider = -1, same = 0, incomparable = 1',
    );
    t.equal(
      [asDirection('toPc'), asDirection(undefined), asDirection('nonsense')],
      ['toPc', 'both', 'both'],
      'asDirection',
    );

    t.section('launch');
    const wsbOf = (over: Partial<Config['sandbox']>): string =>
      buildWsb({ ...f.baseConfig, sandbox: { ...f.baseConfig.sandbox, ...over } }, 4096, []);
    const devices = (wsb: string): string[] => [
      /<ClipboardRedirection>(\w+)</.exec(wsb)?.[1] ?? '',
      /<ProtectedClient>(\w+)</.exec(wsb)?.[1] ?? '',
    ];
    t.equal(
      [
        devices(wsbOf({ clipboard: 'text' })),
        devices(wsbOf({ clipboard: 'shared' })),
        devices(wsbOf({ clipboard: 'off' })),
        devices(wsbOf({ clipboard: 'shared', clipboardDirection: 'toPc' })),
        devices(wsbOf({ clipboard: 'text', protectedClient: false })),
      ],
      [
        ['Disable', 'Enable'],
        ['Enable', 'Disable'],
        ['Disable', 'Enable'],
        ['Disable', 'Enable'],
        ['Disable', 'Disable'],
      ],
      'the .wsb: text = no RDP clipboard and Protected Client on; shared = clipboard on and Protected Client off; shared + toPc = text',
    );

    const run = await f.run();
    const gen = await f.generate(run);
    t.equal(
      gen.clipboard.mode + '/' + gen.clipboard.bridge,
      'text/true',
      'generateSandbox returns what the launch really gets',
    );
    t.equal(
      f.readJson(gen.sessionPath).clipboard,
      { bridge: true, toPc: true, toSandbox: true, line: 'text both ways (Protected Client on)' },
      'session.json tells the guest about the bridge',
    );
    const given = readClipboardSettings(run.storageRoot, run.dataPath)?.link;
    const handed = SecretsFileSchema.parse(f.readJson(path.join(run.dataPath, 'secrets', gen.launchId + '.json')));
    t.equal(handed.clipboard, given, 'the one-shot secrets file and the watcher get the same port and token');
    t.check(
      given !== undefined && !fs.readFileSync(gen.sessionPath, 'utf8').includes(given.token),
      'the token is not in session.json, which the guest keeps',
    );
    const rows = launchSummary(run, gen as GeneratedSandbox, null);
    t.check(
      rows.some((r) => r[0] === 'Clipboard' && r[1] === 'text both ways (Protected Client on)'),
      'the launch summary has a Clipboard row',
      JSON.stringify(rows),
    );
    const shared = await f.generate(
      await f.run({}, { ...f.baseConfig, sandbox: { ...f.baseConfig.sandbox, clipboard: 'shared' } }),
    );
    const sharedRows = launchSummary(run, shared as GeneratedSandbox, null);
    const at = sharedRows.findIndex((r) => r[0] === 'Clipboard');
    t.equal(
      [sharedRows[at], sharedRows[at + 1]],
      [
        ['Clipboard', 'shared: text, images and files both ways (Protected Client off)'],
        ['', SHARED_PC_NOTE],
      ],
      'shared says that Protected Client is off, in a row of its own',
    );

    t.section('doctor');
    const sb = (over: Partial<Config['sandbox']>): Config['sandbox'] => ({ ...DEFAULTS.sandbox, ...over });
    t.equal(
      [
        clipboardFinding(sb({ clipboard: 'shared', protectedClient: true }), true).detail,
        clipboardFinding(sb({ clipboard: 'shared', protectedClient: false, clipboardDirection: 'toPc' }), true).detail,
        clipboardFinding(sb({}), false).detail,
        clipboardFinding(sb({}), true).detail,
        clipboardFinding(sb({ clipboard: 'off' }), false).status,
      ],
      [
        'the shared clipboard turns Protected Client off',
        'sandbox.clipboardDirection only works with "text"',
        'text copy and paste needs HostTools.exe',
        'text both ways (Protected Client on)',
        'ok',
      ],
      'doctor: the four findings',
    );

    t.section('host-only settings');
    const storage = f.at('clip-storage');
    const data = f.at('clip-storage', 'data', 'one');
    const link: ClipboardLink = newClipboardLink();
    saveClipboardSettings(storage, data, plan('text', 'toPc', 'windows-sandbox'), link);
    t.equal(
      readClipboardSettings(storage, data),
      { mode: 'text', bridge: true, toPc: true, toSandbox: false, link },
      'the settings round-trip',
    );
    t.check(newClipboardLink().token !== link.token, 'every launch has a token of its own');
    t.equal(readClipboardSettings(storage, f.at('clip-storage', 'data', 'two')), null, 'no file gives null');
    fs.writeFileSync(hostStateFile(storage, data, '-clipboard.json'), '{ damaged', 'utf8');
    t.equal(readClipboardSettings(storage, data), null, 'a damaged file gives null');

    t.section('the folder of older versions');
    const old = f.at('clip-old');
    fs.mkdirSync(path.join(old, 'clipboard'), { recursive: true });
    fs.writeFileSync(path.join(old, 'clipboard', 'to-pc.json'), '{}', 'utf8');
    removeOldClipboardFolder(old);
    t.check(!fs.existsSync(path.join(old, 'clipboard')), 'a launch removes it');
    if (process.platform === 'win32') {
      const victim = f.at('clip-victim');
      fs.mkdirSync(victim, { recursive: true });
      fs.writeFileSync(path.join(victim, 'keep.txt'), 'x', 'utf8');
      fs.symlinkSync(victim, path.join(old, 'clipboard'), 'junction');
      removeOldClipboardFolder(old);
      t.check(fs.existsSync(path.join(victim, 'keep.txt')), 'a planted junction is not followed');
    }

    t.section('firewall');
    const [drop, add] = hostRuleCommands(CLIPBOARD_RULE, 'C:\\x\\clipboardbridge.exe', 43210);
    t.check(
      drop?.[2] === 'delete' &&
        [
          'dir=in',
          'protocol=tcp',
          'remoteip=LocalSubnet',
          'program=C:\\x\\clipboardbridge.exe',
          'localport=43210',
        ].every((part) => add?.includes(part)),
      'only this program, on this port, from the PC side',
      JSON.stringify(add),
    );

    const waits = async (happened: () => boolean, name: string): Promise<void> =>
      t.check(Boolean(await t.waitFor(happened, 10000, 5)), name);

    t.section('PC bridge');
    class FakePort implements HostClipboardPort {
      readonly sent: string[] = [];
      stopped = false;
      private lines: (line: string) => void = () => undefined;
      private exits: () => void = () => undefined;
      onLine(listener: (line: string) => void): void {
        this.lines = listener;
      }
      onExit(listener: () => void): void {
        this.exits = listener;
      }
      send(line: string): void {
        this.sent.push(line);
      }
      stop(): void {
        this.stopped = true;
      }
      says(line: string): void {
        this.lines(line);
      }
      ends(): void {
        this.exits();
      }
    }
    const settings: ClipboardSettings = { mode: 'text', bridge: true, toPc: true, toSandbox: true, link };
    const command = 'link 172.20.0.2 ' + link.port + ' ' + link.token;
    const hostOf = (
      over: Partial<ClipboardSettings> = {},
      address: () => Promise<string | null> = () => Promise.resolve('172.20.0.2'),
      refused = 5,
    ): { bridge: HostClipboardBridge; ports: FakePort[]; notes: string[] } => {
      const ports: FakePort[] = [];
      const notes: string[] = [];
      const bridge = new HostClipboardBridge({
        dataPath: data,
        settings: { ...settings, ...over },
        open: () => {
          const port = new FakePort();
          ports.push(port);
          return port;
        },
        note: (line) => notes.push(line),
        address,
        delays: { connect: [5], refused, reopen: [5] },
      });
      return { bridge, ports, notes };
    };
    const connects = (port: FakePort | undefined): number => port?.sent.filter((l) => l === command).length ?? 0;
    {
      const h = hostOf({ toPc: false });
      h.bridge.start();
      await waits(() => connects(h.ports[0]) === 1, 'the helper is told to connect');
      t.equal(h.ports[0]!.sent[0], 'sides 0 1', 'the direction is set before anything is connected');
      h.ports[0]!.says('unlinked');
      await waits(() => connects(h.ports[0]) === 2, 'a sandbox that does not answer yet is tried again');
      h.ports[0]!.says('linked');
      for (const line of ['stat copied', 'stat sent', 'stat sent', 'stat refused', 'stat older', 'stat failed'])
        h.ports[0]!.says(line);
      h.ports[0]!.ends();
      await waits(() => connects(h.ports[1]) === 1, 'a helper that ended is started and connected again');
      h.bridge.stop();
      t.check(h.ports[1]!.stopped, 'stop ends the helper');
      t.check(
        h.notes.includes('copied 1 to this PC, 2 into the sandbox, refused 1, overtaken 1, failed 1'),
        'stop notes the totals',
        h.notes.join('\n'),
      );
      t.check(!h.notes.join('\n').includes(link.token), 'no note holds the token');
    }
    {
      let asked = 0;
      const h = hostOf({}, () => Promise.resolve(++asked < 3 ? null : '172.20.0.2'));
      h.bridge.start();
      await waits(() => connects(h.ports[0]) === 1, 'without an address yet it asks again, then connects');
      h.bridge.stop();
    }
    {
      // An updated PC and a sandbox of the version before: said once, nothing is started, nothing hangs.
      const h = hostOf({ link: undefined });
      h.bridge.start();
      h.bridge.stop();
      t.check(
        h.ports.length === 0 && h.notes.length === 1 && /older version started it/.test(h.notes[0]!),
        'a sandbox started by an older version: said clearly',
        h.notes.join('\n'),
      );
      const other = hostOf({}, undefined, 60000);
      other.bridge.start();
      await waits(() => connects(other.ports[0]) === 1, 'connecting');
      other.ports[0]!.says('refused');
      other.ports[0]!.says('refused');
      t.equal(other.notes.filter((n) => /refused this PC/.test(n)).length, 1, 'a helper that refuses: said once');
      t.equal(connects(other.ports[0]), 1, 'and not asked again at once');
      other.bridge.stop();
    }

    t.section('sandbox bridge');
    class FakeHelper implements GuestClipboardHelper {
      says: (line: string) => void = () => undefined;
      ends: () => void = () => undefined;
      onLine(listener: (line: string) => void): void {
        this.says = listener;
      }
      onExit(listener: () => void): void {
        this.ends = listener;
      }
      stop(): void {}
    }
    {
      const helpers: FakeHelper[] = [];
      const log: string[] = [];
      const bridge = new GuestClipboardBridge({
        open: () => {
          const helper = new FakeHelper();
          helpers.push(helper);
          return helper;
        },
        log: (line) => log.push(line),
        reopenMs: 5,
        expectMs: 20,
      });
      const silent = (): number => log.filter((l) => /clipboard helper is not connected/.test(l)).length;
      bridge.start();
      await waits(() => silent() === 1, 'a PC whose helper does not run is named in the log');
      helpers[0]!.says('linked');
      helpers[0]!.says('stat late');
      helpers[0]!.says('stat late');
      t.equal(log.filter((l) => /a paste got nothing/.test(l)).length, 1, 'missed pastes are logged once, not each');
      helpers[0]!.says('unlinked');
      await waits(() => silent() === 2, 'and again when the connection is lost');
      helpers[0]!.ends();
      await waits(() => helpers.length === 2, 'a helper that ended is started again');
      bridge.stop();
    }
    {
      const lines: string[] = [];
      const feed = lineFeed((line) => lines.push(line));
      ['lin', 'ked\r\nsta', 't late\n', 'x'.repeat(5000), 'x\nready\n'].forEach(feed);
      t.equal(lines, ['linked', 'stat late', 'ready'], 'lines in pieces are joined, an endless one is dropped');
    }
  },
};
