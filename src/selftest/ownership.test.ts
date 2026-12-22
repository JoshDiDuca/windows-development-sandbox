// Which background helper serves which launch: one per launch whatever became of the older ones, and none left behind.
// Temp storage folders only (slot names carry a hash of the folder, so no real helper's slot is ever touched); the
// helpers that hang or are killed are small stand-ins started here.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sandboxPage, syncProblem } from '../app/features/sandbox/index.js';
import { endsWithItsWork } from '../cli/argv.js';
import {
  heldSlots,
  helperRecord,
  launchPart,
  processEndArgs,
  setPart,
  slotName,
  takeSlot,
  type ProcessId,
} from '../host/helpers/index.js';
import { acquireLaunchLock, dataSlotName } from '../host/launch/index.js';
import { LifeRecord } from '../host/life/index.js';
import { ProjectRegistry } from '../host/projects/index.js';
import type { SandboxState } from '../host/sandbox/index.js';
import { stopWebServer, WebStore, type WebControl, type WebState } from '../host/web/index.js';
import { judgeSync, Tenure, watcherLog, watcherRunning, type TenureWorld } from '../sync/index.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

const OLD = '1700000000000-aaaaaa';
const NEW = '1700000100000-bbbbbb';

interface Place {
  readonly storage: string;
  readonly data: (set: string) => string;
  /** A launch goes on record, as launch.ts does it. */
  readonly record: (set: string, launchId: string) => void;
}

function place(t: Harness, name: string): Place {
  const storage = t.dir('ownership-' + name);
  const data = (set: string): string => path.join(storage, 'data', set);
  return {
    storage,
    data,
    record: (set, launchId) => {
      new ProjectRegistry(storage).start({
        launchId,
        protections: {},
        primary: { host: storage, guest: 'C:\\w' },
        roots: [],
        boot: [],
      });
      new LifeRecord(storage, data(set)).start(false, new Date(), launchId);
    },
  };
}

/** A PC where the sandbox seems to run all the time: what a look sees when it was closed and started in between. */
function world(p: Place, set: string, launchId: string | undefined, over: Partial<TenureWorld> = {}): TenureWorld {
  return {
    dataPath: p.data(set),
    ...(launchId ? { launchId } : {}),
    sandbox: () => Promise.resolve<SandboxState>('running'),
    startOf: () => '111',
    endProcess: () => false,
    exit: () => undefined,
    onExit: () => undefined,
    lookMs: 600_000,
    endDeadlineMs: 600_000,
    hungAfterMs: 600_000,
    ...over,
  };
}

const watchSlot = (p: Place, set: string, launchId: string): string =>
  slotName('watch', p.storage, setPart(p.data(set)), launchPart(launchId));

const logOf = (p: Place, set: string): string => {
  try {
    return fs.readFileSync(watcherLog(p.data(set)), 'utf8');
  } catch {
    return '';
  }
};

/** Another process that holds (or tries to hold) a slot; resolves with what it said. */
function holder(t: Harness, slot: string, mode = ''): Promise<{ child: ChildProcess; said: string }> {
  const script = path.join(t.packageRoot, 'src', 'selftest', 'fixtures', 'helpers', 'holder.cjs');
  const child = spawn(process.execPath, [script, '\\\\.\\pipe\\' + slot, mode], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.once('data', (text: Buffer) => resolve({ child, said: text.toString().trim() }));
  });
}

function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.kill();
  });
}

async function handover(t: Harness): Promise<void> {
  t.section('the older helper is finishing');
  const p = place(t, 'finishing');
  p.record('main', OLD);
  const old = await Tenure.take(world(p, 'main', OLD, { sandbox: () => Promise.resolve<SandboxState>('stopped') }));
  t.equal((await old?.look())?.kind, 'closed', 'it saw its sandbox close');
  p.record('main', NEW);
  const next = await Tenure.take(world(p, 'main', NEW));
  t.check(next !== null && watcherRunning(p.data('main')), 'the new launch has its own helper all the same');
  let touched = false;
  const did = await old?.whileOurs(() => void (touched = true));
  t.check(did === false && !touched, 'the older one leaves the data folder to the new launch');
  old?.end();
  t.equal(heldSlots(watchSlot(p, 'main', NEW))?.length, 1, 'its end takes nothing from the new one');
  next?.end();
  await t.waitFor(() => !watcherRunning(p.data('main')) || null, 5000);
  t.check(!watcherRunning(p.data('main')), 'after both ended none is left');
  const log = logOf(p, 'main');
  t.check(
    log.includes('started: process ' + process.pid + ', version ') &&
      log.includes('launch ' + NEW) &&
      /ended: process \d+, version \S+, launch 1700000000000-aaaaaa: the sandbox closed/.test(log),
    'the log has a line at the start and one at the end: process, version, launch and why',
    log,
  );

  t.section('closed and started again between two looks');
  const q = place(t, 'quick');
  q.record('main', OLD);
  const before = await Tenure.take(world(q, 'main', OLD));
  t.equal(await before?.look(), null, 'while its launch is the last one it goes on');
  q.record('main', NEW);
  const after = await Tenure.take(world(q, 'main', NEW));
  await t.waitFor(() => before?.gone ?? null, 5000);
  t.equal(before?.gone, { kind: 'replaced', by: NEW }, 'the new helper makes the old one look at once, and it ends');
  t.equal(after?.gone, null, 'the new one serves on');
  before?.end();
  after?.end();
  t.equal(
    await Tenure.take(world(q, 'main', OLD)),
    null,
    'a helper that starts too late for its launch does not serve',
  );

  t.section('two at once');
  const r = place(t, 'race');
  r.record('main', NEW);
  const both = await Promise.all([1, 2, 3].map(() => Tenure.take(world(r, 'main', NEW))));
  t.equal(both.filter(Boolean).length, 1, 'of three for one launch exactly one serves it');
  for (const one of both) one?.end();
  const slot = watchSlot(r, 'main', OLD);
  const racers = await Promise.all([1, 2, 3, 4].map(() => holder(t, slot)));
  t.equal(racers.filter((x) => x.said === 'held').length, 1, 'also of four processes');
  await Promise.all(racers.map((x) => kill(x.child)));

  t.section('two data folders');
  const s = place(t, 'sets');
  s.record('main', OLD);
  const main = await Tenure.take(world(s, 'main', OLD));
  s.record('other', NEW);
  const other = await Tenure.take(world(s, 'other', NEW));
  await t.waitFor(() => main?.gone ?? null, 5000);
  t.equal(main?.gone, { kind: 'replaced', by: NEW }, "another data folder's sandbox means this one's is gone");
  t.check(main?.replaced() === false, 'its data folder is still its own');
  t.equal(await main?.whileOurs(() => undefined), true, 'so it does its last work there');
  main?.end();
  await t.waitFor(() => !watcherRunning(s.data('main')) || null, 5000);
  t.check(!watcherRunning(s.data('main')) && watcherRunning(s.data('other')), 'each data folder has its own helper');
  other?.end();
}

async function gone(t: Harness): Promise<void> {
  t.section('the older helper hangs');
  const p = place(t, 'hung');
  p.record('main', OLD);
  const slot = watchSlot(p, 'main', OLD);
  const { child } = await holder(t, slot, 'hang');
  helperRecord(p.storage, slot).write({
    pid: child.pid ?? 0,
    start: '222',
    version: '1.0.0',
    launch: OLD,
    since: 'then',
    data: 'main',
  });
  p.record('main', NEW);
  const asked: ProcessId[] = [];
  const end = (id: ProcessId): boolean => {
    asked.push(id);
    return child.kill();
  };
  const next = await Tenure.take(world(p, 'main', NEW, { endProcess: end, hungAfterMs: 300 }));
  t.check(next !== null, 'the new launch has its helper at once');
  await t.waitFor(() => (heldSlots(slot)?.length === 0 ? true : null), 15000);
  t.equal(
    asked.map((id) => [id.pid, id.start]),
    [[child.pid, '222']],
    'the one that hangs is ended, by its process id together with when it started',
  );
  t.includes(logOf(p, 'main'), 'did not end by itself', 'and the log says so');
  next?.end();
  await kill(child);

  t.section('the helper was killed');
  const q = place(t, 'killed');
  q.record('main', NEW);
  const mine = watchSlot(q, 'main', NEW);
  const victim = await holder(t, mine);
  // The record names a process id that is somebody else's by now (this test's own).
  helperRecord(q.storage, mine).write({
    pid: process.pid,
    start: '333',
    version: '1.0.0',
    launch: OLD,
    since: 'then',
    data: 'main',
  });
  t.equal(await Tenure.take(world(q, 'main', NEW)), null, 'while it runs its launch is taken');
  await kill(victim.child);
  const ended: ProcessId[] = [];
  const watch = (id: ProcessId): boolean => ended.push(id) > 0;
  const again = await Tenure.take(world(q, 'main', NEW, { endProcess: watch, hungAfterMs: 50 }));
  t.check(again !== null, 'the moment it is gone the same launch can be served again');
  again?.end();
  const later = place(t, 'reused');
  later.record('main', OLD);
  const stale = watchSlot(later, 'main', OLD);
  helperRecord(later.storage, stale).write({
    pid: process.pid,
    start: '333',
    version: '1.0.0',
    launch: OLD,
    since: 'then',
    data: 'main',
  });
  later.record('main', NEW);
  const fresh = await Tenure.take(world(later, 'main', NEW, { endProcess: watch, hungAfterMs: 50 }));
  await t.waitFor(() => (logOf(later, 'main').includes('never said why it ended') ? true : null), 5000);
  await fresh?.pause(200);
  t.equal(ended, [], 'a process id that was reused is never touched: nobody holds that slot');
  t.check(!fs.existsSync(helperRecord(later.storage, stale).file), 'the log names the one that vanished, once');
  fresh?.end();
  t.equal(
    [processEndArgs({ pid: 42, start: '' }), processEndArgs({ pid: 0, start: '1' })],
    [null, null],
    'without the start time nothing proves which process it is, so nothing is ended',
  );

  t.section('its last work hangs');
  const s = place(t, 'deadline');
  s.record('main', NEW);
  let exited = false;
  const closed = (): Promise<SandboxState> => Promise.resolve('stopped');
  const slow = await Tenure.take(
    world(s, 'main', NEW, { sandbox: closed, endDeadlineMs: 50, exit: () => (exited = true) }),
  );
  await slow?.look();
  await t.waitFor(() => exited || null, 5000);
  t.check(exited && logOf(s, 'main').includes('took too long'), 'it ends at its deadline and says so');
  const unsure = await Tenure.take(world(s, 'main', NEW, { sandbox: () => Promise.resolve<SandboxState>('unknown') }));
  t.equal(await unsure?.look(), null, 'a process list that cannot be read never ends it');
  unsure?.end();
}

async function launches(t: Harness): Promise<void> {
  t.section('one launch at a time');
  const p = place(t, 'launches');
  const quick = { launchWaitMs: 0, syncWaitMs: 0 };
  const first = await acquireLaunchLock(p.storage, p.data('main'), quick);
  const second = await t.thrownMessage(() => acquireLaunchLock(p.storage, p.data('main'), quick));
  const elsewhere = await t.thrownMessage(() => acquireLaunchLock(p.storage, p.data('other'), quick));
  t.check(
    second.includes('Another launch') && elsewhere.includes('Another launch'),
    'a second launch waits its turn, also one of another data folder (Windows runs one sandbox)',
  );
  await first();
  await first();
  await (
    await acquireLaunchLock(p.storage, p.data('main'), quick)
  )();
  t.check(true, 'after the first lets go (twice does no harm) the next one starts');

  const finishing = await takeSlot(dataSlotName(p.storage, p.data('main')));
  const waiting = acquireLaunchLock(p.storage, p.data('main'), { launchWaitMs: 0, syncWaitMs: 10_000 });
  await finishing?.release();
  await (
    await waiting
  )();
  t.check(true, 'a launch waits for the last work of the helper before it');

  const { child } = await holder(t, dataSlotName(p.storage, p.data('main')), 'hang');
  helperRecord(p.storage, watchSlot(p, 'main', OLD)).write({
    pid: child.pid ?? 0,
    start: '444',
    version: '1.0.0',
    launch: OLD,
    since: 'then',
    data: 'main',
  });
  const past = await acquireLaunchLock(p.storage, p.data('main'), { ...quick, end: () => child.kill() });
  await past();
  t.check(true, 'a helper that hangs in its last work is ended and does not block the launch');
  await kill(child);
}

async function web(t: Harness): Promise<void> {
  t.section('the web UI server');
  const storage = t.dir('ownership-web');
  const store = new WebStore(storage, () => undefined);
  const state: WebState = { pid: 1234, port: 1, token: 'a'.repeat(64), startedAt: 'then' };
  store.write(state);
  const control = {
    status: () => Promise.resolve({ running: false, state: store.read() }),
    stop: () => Promise.resolve(false),
    clear: () => store.clear(),
  } as unknown as WebControl;
  const slot = slotName('web', storage);
  const { child } = await holder(t, slot, 'hang');
  helperRecord(storage, slot).write({
    pid: child.pid ?? 0,
    start: '555',
    version: '1.0.0',
    launch: '',
    since: 'then',
    data: '',
  });
  const kept = await stopWebServer(storage, control, 0, () => false);
  t.check(!kept && store.read() !== null, 'one that does not stop keeps its state file: it can still be reached');
  await stopWebServer(storage, control, 0, (id) => id.start === '555' && child.kill());
  await kill(child);
  t.check(await stopWebServer(storage, control, 5000, () => false), 'one that hangs is ended by its record');
  t.equal(store.read(), null, 'and only then the state file goes');

  t.check(
    [['_watch', '--launch', 'x'], ['_web'], ['update', '--unattended'], ['resume', '--auto']].every(endsWithItsWork) &&
      ![['menu'], ['update'], ['resume'], ['claude', '-t']].some(endsWithItsWork),
    'programs nobody sees end with their work, whatever they left open',
  );
}

function seen(t: Harness): void {
  t.section('what you see');
  const minute = 60_000;
  const launch = { id: NEW, startedAt: 0, lastSeen: 60 * minute };
  const judge = (over: Partial<Parameters<typeof judgeSync>[0]>): string =>
    judgeSync({ launch, current: NEW, held: true, now: 61 * minute, ...over });
  t.equal(
    [
      judge({}),
      judge({ held: false }),
      judge({ now: 90 * minute }),
      judge({ current: OLD }),
      judge({ held: null }),
      judge({ held: false, now: minute }),
      judge({ launch: null }),
    ],
    ['serving', 'off', 'silent', 'unknown', 'unknown', 'unknown', 'unknown'],
    'off and silent only on evidence: not while it starts, nor for a sandbox of another data folder',
  );
  const page = (sync: 'serving' | 'off' | 'silent'): ReturnType<typeof sandboxPage> =>
    sandboxPage({
      sandbox: { running: true, phase: 'ready', startedAt: 0, daemon: '-', account: null, syncWatcher: true, sync },
      here: { folder: 'x', project: null, guest: null },
      roots: [],
      projects: [],
      otherSessions: [],
      repoGuard: { guarded: 0, findings: [] },
    });
  t.check(
    page('off').notice?.tone === 'warn' &&
      page('off').sections[0].facts?.find((f) => f.id === 'sync')?.tone === 'warn' &&
      page('silent').notice?.tone === 'warn' &&
      page('serving').notice === undefined &&
      syncProblem({ running: false, sync: 'off' }) === null,
    'a sandbox without a working background sync warns at the top of its page and in its facts',
  );
}

export const ownershipSuite: Suite = {
  name: 'ownership',
  title: 'background helpers: one per launch, none left behind',
  live: true,
  lane: 'live',
  covers: ['src/selftest/fixtures/helpers/'],
  run: async (t) => {
    await handover(t);
    await gone(t);
    await launches(t);
    await web(t);
    seen(t);
  },
};
