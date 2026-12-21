// The parallel boot (docs/design/parallel-boot.md): the task runner, the pools, the boot graph and the toolchain
// scheduler's download phase and background split. Fake tasks and deferred promises only: no machine state.
import { BootRunner, checkGraph, duration, type BootTaskDef, type RunnerOptions } from '../guest/boot/runner.js';
import { BOOT_TASKS, STAGES, stageTitle } from '../guest/boot/graph.js';
import { backgroundNames, mergeParts, nodeHeapVars, runSplit } from '../guest/toolchains/split.js';
import { StepScheduler, type SchedulerSink } from '../guest/toolchains/step-scheduler.js';
import { StallLedger, watchLoop } from '../guest/boot/stalls.js';
import type { ToolchainStep } from '../guest/toolchains/step.js';
import { type ToolEnv } from '../guest/toolchains/tool-env.js';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { swapPendingUpdate } from '../guest/agents/pending-update.js';
import { CHECKED_MAX_AGE_MS, markChecked, programStamp, recentlyChecked } from '../guest/agents/checked-marker.js';
import {
  Limiter,
  asBackground,
  installerRetry,
  INSTALLER_RETRIES,
  net,
  heavy,
  installer,
} from '../shared/concurrency/index.js';
import { spawnAsync } from '../shared/download/index.js';
import { onceEach } from '../shared/concurrency/once-each.js';
import type { Suite } from './support/suite.js';

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
}

const deferred = (): Deferred => {
  let resolve = (): void => undefined;
  let reject = (_: Error): void => undefined;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Lets queued promise callbacks run (a few turns of the event loop). */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await sleep(1);
};

const def = (
  id: string,
  after: string[] = [],
  more: Partial<BootTaskDef> = {},
): BootTaskDef & { readonly stage: number } => ({
  id,
  stage: 1,
  title: id.toUpperCase(),
  after,
  critical: false,
  ...more,
});

interface Fixture {
  readonly lines: string[];
  readonly warnings: string[];
  /** What the progress view heard: "started X" / "finished X done". */
  readonly events: string[];
  readonly contexts: { quiet: boolean }[];
  options(extra?: Partial<RunnerOptions>): RunnerOptions;
}

const fixture = (): Fixture => {
  const lines: string[] = [];
  const warnings: string[] = [];
  const events: string[] = [];
  const contexts: { quiet: boolean }[] = [];
  return {
    lines,
    warnings,
    events,
    contexts,
    options: (extra = {}) => ({
      trace: (line) => void lines.push(line),
      observer: {
        started: (task) => void events.push('started ' + task.id),
        finished: (task, outcome) => void events.push('finished ' + task.id + ' ' + outcome.state),
      },
      warn: (line) => void warnings.push(line),
      now: () => Date.now(),
      dryRun: false,
      stages: 9,
      stageTitle: (n) => 'Stage ' + n,
      inContext: (ctx, work) => {
        contexts.push({ quiet: ctx.quiet });
        return work();
      },
      ...extra,
    }),
  };
};

const rejection = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return '';
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};

const throws = (work: () => unknown): string => {
  try {
    work();
    return '';
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};

/** The transitive dependencies of a task in the boot graph. */
const ancestors = (id: string): Set<string> => {
  const seen = new Set<string>();
  const visit = (name: string): void => {
    for (const a of BOOT_TASKS.find((d) => d.id === name)?.after ?? [])
      if (!seen.has(a)) {
        seen.add(a);
        visit(a);
      }
  };
  visit(id);
  return seen;
};

const step = (name: string, o: Partial<ToolchainStep> = {}): ToolchainStep => ({
  name,
  enabled: true,
  install: () => undefined,
  ...o,
});

const sink = (): SchedulerSink & { warnings: string[] } => {
  const warnings: string[] = [];
  return { warnings, warn: (m) => void warnings.push(m), status: () => undefined };
};

export const bootRunnerSuite: Suite = {
  name: 'boot-runner',
  title: 'parallel boot: task runner, pools, boot graph, toolchain download phase and background split',
  run: async (t) => {
    t.section('runner: ordering');
    {
      const f = fixture();
      const log: string[] = [];
      const gates = new Map<string, Deferred>();
      const defs = [def('a'), def('b', ['a']), def('c', ['a']), def('d', ['b', 'c']), def('e')];
      const impl = Object.fromEntries(
        defs.map((d) => [
          d.id,
          async () => {
            log.push('start ' + d.id);
            gates.set(d.id, deferred());
            await gates.get(d.id)!.promise;
            log.push('end ' + d.id);
          },
        ]),
      );
      const runner = new BootRunner(defs, impl, f.options());
      const running = runner.run('foreground');
      for (let i = 0; i < 30 && log.filter((l) => l.startsWith('end')).length < defs.length; i++) {
        await settle();
        // Finish the oldest task that has started and not ended, newest dependencies last.
        const open = [...gates.keys()].filter((id) => !log.includes('end ' + id));
        if (open.length) gates.get(open[open.length - 1])!.resolve();
      }
      await running;
      const at = (l: string): number => log.indexOf(l);
      t.check(
        defs.every((d) => d.after.every((a) => at('end ' + a) < at('start ' + d.id))),
        'every task starts after all the tasks it comes after have ended',
        log.join(', '),
      );
      t.check(
        at('start e') < at('end a') && at('start a') < at('start d'),
        'a task with no dependencies starts at once, next to a running one',
        log.join(', '),
      );
    }
    {
      const f = fixture();
      const order: string[] = [];
      // Declared out of dependency order on purpose: x needs z, z needs y.
      const defs = [def('x', ['z']), def('p'), def('y'), def('z', ['y']), def('q', ['p'])];
      const impl = Object.fromEntries(defs.map((d) => [d.id, () => void order.push(d.id)]));
      await new BootRunner(defs, impl, f.options({ parallel: 1 })).run('foreground');
      t.equal(
        order,
        ['p', 'y', 'z', 'x', 'q'],
        'with one task at a time the order is the declaration-order topological sort',
      );
    }

    t.section('runner: limits');
    {
      const f = fixture();
      let now = 0;
      let peak = 0;
      const defs = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => def(id));
      const impl = Object.fromEntries(
        defs.map((d) => [
          d.id,
          async () => {
            now++;
            peak = Math.max(peak, now);
            await sleep(15);
            now--;
          },
        ]),
      );
      await new BootRunner(defs, impl, f.options({ parallel: 2 })).run('foreground');
      t.check(peak === 2, '6 independent tasks with parallel 2 never run more than 2 at once', 'peak ' + peak);
    }
    {
      const f = fixture();
      let now = 0;
      let exclusiveSaw = -1;
      let startedDuring = 0;
      let exclusiveRunning = false;
      const tick = (id: string) => async (): Promise<void> => {
        if (exclusiveRunning) startedDuring++;
        if (id === 'x') {
          exclusiveRunning = true;
          exclusiveSaw = now;
        }
        now++;
        await sleep(15);
        now--;
        if (id === 'x') exclusiveRunning = false;
      };
      const defs = [def('a'), def('b'), def('x', [], { exclusive: true }), def('c'), def('d')];
      await new BootRunner(defs, Object.fromEntries(defs.map((d) => [d.id, tick(d.id)])), f.options()).run(
        'foreground',
      );
      t.check(
        exclusiveSaw === 0 && startedDuring === 0,
        'an exclusive task runs alone and holds back the ones declared after it',
        exclusiveSaw + ' / ' + startedDuring,
      );
    }

    t.section('runner: failures');
    {
      const f = fixture();
      const ran: string[] = [];
      const defs = [def('a'), def('b', ['a']), def('c', ['b']), def('d')];
      const impl = {
        a: () => {
          ran.push('a');
          throw new Error('boom');
        },
        b: () => void ran.push('b'),
        c: () => void ran.push('c'),
        d: () => void ran.push('d'),
      };
      const out = await new BootRunner(defs, impl, f.options()).run('foreground');
      t.check(
        f.warnings.some((w) => w.includes('A failed (continuing): boom')) &&
          [...ran].sort().join('') === 'abcd' &&
          out.find((o) => o.id === 'a')?.state === 'failed' &&
          out.find((o) => o.id === 'c')?.state === 'done',
        'a soft failure is a warning "failed (continuing)", the siblings and dependants still run, the outcome is failed',
        f.warnings.join(' | ') + ' / ' + ran.join(''),
      );
    }
    {
      const f = fixture();
      const ran: string[] = [];
      const slow = deferred();
      const defs = [def('a', [], { critical: true }), def('b', ['a']), def('c', ['b']), def('slow')];
      const impl = {
        a: async () => {
          await sleep(5);
          ran.push('a');
          throw new Error('fatal');
        },
        b: () => void ran.push('b'),
        c: () => void ran.push('c'),
        slow: async () => {
          await slow.promise;
          ran.push('slow');
        },
      };
      const runner = new BootRunner(defs, impl, f.options());
      const result = rejection(runner.run('foreground'));
      await sleep(40);
      let early = true;
      void result.then(() => (early = false));
      await settle();
      t.check(early, 'run() waits for the tasks that are still running before it rejects');
      slow.resolve();
      const message = await result;
      const by = new Map(runner.results().map((o) => [o.id, o]));
      t.check(
        message === 'fatal' &&
          ran.join(',') === 'a,slow' &&
          by.get('b')?.state === 'skipped' &&
          by.get('c')?.state === 'skipped' &&
          by.get('slow')?.state === 'done' &&
          f.lines.some((l) => l.includes('B: skipped (A failed)')),
        'a critical failure skips what comes after it, an independent long task completes, run() rejects',
        message + ' / ' + ran.join(',') + ' / ' + [...by.values()].map((o) => o.id + ':' + o.state).join(' '),
      );
    }

    t.section('runner: background');
    {
      const f = fixture();
      const ran: string[] = [];
      const defs = [def('a'), def('bg', ['a'], { background: true })];
      const impl = { a: () => void ran.push('a'), bg: () => void ran.push('bg') };
      const runner = new BootRunner(defs, impl, f.options());
      await runner.run('foreground');
      await settle();
      const before = ran.join(',');
      const quietBefore = f.contexts.map((c) => c.quiet).join(',');
      await runner.run('background');
      t.check(
        before === 'a' && quietBefore === 'false' && ran.join(',') === 'a,bg' && f.contexts[1]?.quiet === true,
        'a background task starts only on run("background"), in a quiet (file-only) log context',
        before + ' / ' + quietBefore,
      );
      t.check(
        !f.events.some((e) => e.includes(' bg')) && f.events.join(',') === 'started a,finished a done',
        'the progress view hears only the foreground tasks (the background ones are file-only)',
        f.events.join(','),
      );
    }

    t.section('runner: graph checks');
    t.check(throws(() => checkGraph([def('a', ['b']), def('b', ['a'])])).includes('circle'), 'a cycle is refused');
    t.check(
      throws(() => checkGraph([def('a', ['nope'])])).includes('does not exist'),
      'an unknown dependency is refused',
    );
    t.check(throws(() => checkGraph([def('a'), def('a')])).includes('twice'), 'a duplicate id is refused');
    t.check(
      throws(() => checkGraph([def('bg', [], { background: true }), def('fg', ['bg'])])).includes('background task'),
      'a foreground task that waits for a background one is refused',
    );
    t.check(
      throws(() => new BootRunner([def('a', ['a'])], { a: () => undefined }, fixture().options())).length > 0,
      'the constructor runs the same checks',
    );

    t.section('onceEach');
    {
      let made = 0;
      const gate = deferred();
      const once = onceEach(async (k: string) => {
        made++;
        await gate.promise;
        return k + '!';
      });
      const [a, b] = [once('x'), once('x')];
      gate.resolve();
      t.check(a === b && (await a) === 'x!' && made === 1, 'two calls with one key run the job once and share it');
      t.check((await once('y')) === 'y!' && made === 2, 'another key runs its own job');
      let tries = 0;
      const flaky = onceEach(async (k: string) => {
        if (++tries === 1) throw new Error('first try fails');
        return k;
      });
      await flaky('z').catch(() => undefined);
      t.check((await flaky('z')) === 'z' && tries === 2, 'a rejected job is forgotten: the next call tries again');
    }

    t.section('pools');
    {
      const pool = new Limiter(2, 'p');
      let now = 0;
      await Promise.all(
        Array.from({ length: 6 }, () =>
          pool.run(async () => {
            now++;
            await sleep(10);
            now--;
          }),
        ),
      );
      t.check(pool.peak === 2 && now === 0, 'Limiter(2) peaks at 2', 'peak ' + pool.peak);
    }
    {
      const pool = new Limiter(1, 'p');
      const order: string[] = [];
      const hold = deferred();
      const first = pool.run(() => hold.promise);
      const back = asBackground(() => pool.run(() => void order.push('background')));
      const front = pool.run(() => void order.push('foreground'));
      await settle();
      hold.resolve();
      await Promise.all([first, back, front]);
      t.equal(order, ['foreground', 'background'], 'foreground work queued after background work still goes first');
    }
    {
      const a = new Limiter(1, 'a');
      const b = new Limiter(1, 'b');
      const message = await rejection(a.run(() => b.run(() => undefined)));
      const again = await rejection(a.run(() => a.run(() => undefined)));
      t.check(
        message.includes('nested pool') && again.includes('nested pool'),
        'taking a second pool (or the same one) while holding one throws "nested pool"',
        message,
      );
      t.check((await a.run(() => 7)) === 7 && a.running === 0, 'the slot is free again after a nested-pool error');
    }
    {
      // At most 3 downloads + 2 unpacks + 1 installer run at once, whatever the boot tasks, steps and apps ask for.
      const busy = async (pool: Limiter): Promise<number> => {
        await Promise.all(Array.from({ length: 12 }, () => pool.run(() => sleep(5))));
        return pool.peak;
      };
      t.check(
        (await busy(net)) <= 3 && (await busy(heavy)) <= 2 && (await busy(installer)) <= 1,
        'the shared pools cap at net 3, heavy 2 and installer 1',
        'net ' + net.peak + ', heavy ' + heavy.peak + ', installer ' + installer.peak,
      );
      const script = 'setTimeout(() => process.exit(require("os").getPriority() > 0 ? 0 : 3), 400)';
      const low = await spawnAsync(process.execPath, ['-e', script], { lowPriority: true });
      const normal = await spawnAsync(process.execPath, ['-e', script]);
      t.check(
        low === 0 && normal === 3 && os.getPriority() <= 0,
        'lowPriority starts a program below normal priority; the default stays normal',
        'low ' + low + ', normal ' + normal,
      );
    }
    t.check(
      installerRetry(1618, 1) &&
        installerRetry(1618, INSTALLER_RETRIES) &&
        !installerRetry(1618, INSTALLER_RETRIES + 1) &&
        !installerRetry(0, 1) &&
        !installerRetry(1603, 1) &&
        !installerRetry(null, 1),
      'an installer that exits 1618 is retried up to the limit; 0 and 1603 are not',
    );

    t.section('timing');
    {
      const defs = [def('a'), def('b'), def('c')];
      const impl = Object.fromEntries(defs.map((d) => [d.id, () => sleep(100)]));
      const began = Date.now();
      await new BootRunner(defs, impl, fixture().options({ parallel: 3 })).run('foreground');
      const took = Date.now() - began;
      t.check(took < 250, '3 independent 100 ms tasks with parallel 3 finish in under 250 ms', took + ' ms');
      const pool = new Limiter(1, 'one');
      const start = Date.now();
      await Promise.all([1, 2, 3].map(() => pool.run(() => sleep(100))));
      const serial = Date.now() - start;
      // setTimeout may fire a millisecond early: 3 x 100 ms in a row is at least 295 ms.
      t.check(serial >= 295, '3 100 ms jobs on Limiter(1) take 300 ms', serial + ' ms');
    }

    t.section('boot graph');
    {
      const defs = BOOT_TASKS as unknown as BootTaskDef[];
      t.check(throws(() => checkGraph(defs)) === '', 'the boot graph is acyclic and every dependency exists');
      const foreground = BOOT_TASKS.filter((d) => !('background' in d && d.background));
      const reach = ancestors('session');
      t.equal(
        foreground.map((d) => d.id).filter((id) => id !== 'session' && !reach.has(id)),
        [],
        'session depends, directly or not, on every foreground task',
      );
      const pre = BOOT_TASKS.find((d) => d.id === 'hooksPreAgent') as BootTaskDef | undefined;
      t.check(
        !ancestors('env').has('shellPath') && BOOT_TASKS.find((d) => d.id === 'shellPath')?.critical === false,
        'the shell start-up PATH is not critical and the environment does not wait for it',
      );
      t.check(pre?.exclusive === true, 'the pre-agent hooks run exclusively');
      t.check(
        !ancestors('session').has('headroomReady') &&
          BOOT_TASKS.some((d) => d.id === 'headroomReady' && 'background' in d && d.background),
        'the first session does not wait for Headroom (its proxy task is a background one)',
      );
      const before = (first: string, second: string): boolean => ancestors(second).has(first);
      const orders: [string, string][] = [
        ['network', 'toolchains'],
        ['toolchains', 'allowOnly'],
        ['allowOnly', 'env'],
        ['vpn', 'githubLogin'],
        ['vpn', 'agentProvision'],
        ['gitConfig', 'githubLogin'],
        ['headroomSpawn', 'managedSettings'],
        ['managedSettings', 'guide'],
        ['bootEnv', 'guide'],
        ['claudeProfile', 'mcpServers'],
        ['audit', 'session'],
        ['profileLinks', 'agentProvision'],
        ['toolchains', 'vpn'],
        ['hooksPreProvision', 'toolchains'],
        ['hooksPreAgent', 'session'],
        ['toolchains', 'shellPath'],
        ['shellPath', 'hooksPreAgent'],
      ];
      t.equal(
        orders.filter(([a, b]) => !before(a, b)).map(([a, b]) => a + ' < ' + b),
        [],
        'the required orderings hold (network < toolchains < allowOnly < env, vpn before git and the agent, ...)',
      );
      const writers = new Map<string, string[]>();
      for (const d of BOOT_TASKS) for (const w of d.writes) writers.set(w, [...(writers.get(w) ?? []), d.id]);
      t.equal(
        [...writers].filter(([, w]) => w.length !== 1).map(([k]) => k),
        [],
        'every boot state field has exactly one writing task',
      );
      const unread = BOOT_TASKS.flatMap((d) =>
        d.reads
          .filter((r) => {
            const writer = writers.get(r)?.[0];
            return !writer || !ancestors(d.id).has(writer);
          })
          .map((r) => d.id + ' reads ' + r),
      );
      t.equal(unread, [], 'every task that reads boot state comes after the task that writes it');
      t.check(
        STAGES === 9 &&
          [1, 2, 3, 4, 5, 6, 7, 8, 9].every((n) => stageTitle(n).length > 0) &&
          stageTitle(4, { vpnServer: 'x' }).includes('x') &&
          stageTitle(4) === 'VPN (off)',
        'there are nine stage titles, the VPN one names the server or says off',
      );
    }
    t.section('agent-checked marker');
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsbx-marker-'));
      const file = path.join(dir, 'agent-checked.json');
      const exe = path.join(dir, 'claude.exe');
      fs.writeFileSync(exe, 'a');
      const stamp = programStamp(exe)!;
      t.check(!recentlyChecked(file, 'claude', stamp, 1000), 'no marker: the agent is checked');
      markChecked(file, 'claude', stamp, 1000);
      t.check(recentlyChecked(file, 'claude', stamp, 1000 + 60000), 'a check a minute ago is not repeated');
      t.check(!recentlyChecked(file, 'claude', stamp, 1000 + CHECKED_MAX_AGE_MS), 'a check 10 minutes ago is repeated');
      t.check(!recentlyChecked(file, 'claude', 'other', 2000), 'a changed program is checked again');
      t.check(!recentlyChecked(file, 'codex', stamp, 2000), 'another agent is checked');
      fs.writeFileSync(file, '{bad');
      t.check(!recentlyChecked(file, 'claude', stamp, 2000), 'a damaged marker means check');
      fs.rmSync(dir, { recursive: true, force: true });
    }
    t.section('agent update swap');
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsbx-swap-'));
      const exe = path.join(dir, 'claude.exe');
      const pending = exe + '.new';
      fs.writeFileSync(exe, 'old');
      fs.writeFileSync(pending, 'new');
      const reasons: string[] = [];
      const broken = (from: string, to: string): void => {
        if (to === exe && from === pending) throw new Error('scanned');
        fs.renameSync(from, to);
      };
      t.check(!swapPendingUpdate(exe, pending, broken, (w) => reasons.push(w)), 'a failed rename is not an update');
      t.check(
        fs.readFileSync(exe, 'utf8') === 'old' && fs.existsSync(pending) && reasons.length === 1,
        'the old program is back and the update waits; the reason is reported',
      );
      t.check(
        swapPendingUpdate(exe, pending) && fs.readFileSync(exe, 'utf8') === 'new' && !fs.existsSync(pending),
        'a working rename puts the update in place',
      );
      t.check(fs.readdirSync(dir).length === 1, 'the moved-aside program is deleted');
      fs.rmSync(dir, { recursive: true, force: true });
    }
    t.equal(
      [duration(0), duration(4630), duration(59949), duration(60000), duration(422400)],
      ['0.0s', '4.6s', '59.9s', '1m00s', '7m02s'],
      'durations: tenths of a second under a minute, then minutes and seconds',
    );

    t.section('toolchain scheduler');
    {
      const events: string[] = [];
      const gate = deferred();
      const steps = [
        step('A', {
          install: async () => {
            events.push('A installing');
            await gate.promise;
            events.push('A done');
          },
        }),
        step('B', {
          after: ['A'],
          fetch: async () => void events.push('B fetch'),
          install: () => void events.push('B install'),
        }),
      ];
      const scheduler = new StepScheduler(sink());
      const run = scheduler.run(steps, {});
      await settle();
      t.check(
        events.includes('B fetch') && !events.includes('A done'),
        "a step's download starts at once, before the steps it comes after have finished",
        events.join(','),
      );
      gate.resolve();
      await run;
      t.equal(
        events,
        ['B fetch', 'A installing', 'A done', 'B install'],
        'the install follows its dependencies after the download',
      );
    }
    {
      // Two slow steps fill both slots; a ready step still runs at once, and the environments stay in plan order.
      const gate = deferred();
      const order: string[] = [];
      const slow = (name: string): ToolchainStep =>
        step(name, {
          install: async (env: ToolEnv) => {
            await gate.promise;
            env.prepend.push(name);
          },
        });
      const quick = step('Quick', {
        ready: () => true,
        install: (env: ToolEnv) => {
          order.push('Quick');
          env.prepend.push('Quick');
        },
      });
      const run = new StepScheduler(sink(), 2).run([slow('S1'), slow('S2'), quick], {});
      await settle();
      t.check(order.includes('Quick'), 'a ready step runs although every slot is taken');
      gate.resolve();
      const envs = await run;
      t.equal(
        [...envs.keys()].flatMap((k) => envs.get(k)!.prepend),
        ['S1', 'S2', 'Quick'],
        'PATH entries stay in plan order whatever order the steps finished in',
      );
    }
    {
      const s = sink();
      const steps = [
        step('A', {
          fetch: () => Promise.reject(new Error('offline')),
          install: () => undefined,
        }),
      ];
      const envs = await new StepScheduler(s).run(steps, {});
      t.check(
        envs.has('A') && !s.warnings.length,
        'a failed download is ignored: the install downloads again and reports',
      );
    }
    {
      const names = backgroundNames([
        step('Visual Studio', { background: true }),
        step('Unreal', { after: ['Visual Studio'] }),
        step('Rust', { after: ['Unreal'] }),
        step('Go'),
        step('Kotlin', { after: ['Go'] }),
      ]);
      t.equal(
        [...names].sort(),
        ['Rust', 'Unreal', 'Visual Studio'],
        'a step that comes after a background step is a background step too',
      );
    }
    {
      const events: string[] = [];
      const open = deferred();
      const steps = [
        step('VS', {
          background: true,
          install: async (env: ToolEnv) => {
            events.push('VS install');
            env.prepend.push('vs');
          },
        }),
        step('Unreal', { after: ['VS'], install: () => void events.push('Unreal install') }),
        step('Go', { install: () => void events.push('Go install') }),
      ];
      const split = await runSplit(new StepScheduler(sink()), steps, {}, { gate: open.promise });
      await settle();
      t.check(
        split.nowNames.join(',') === 'Go' &&
          split.laterNames.join(',') === 'VS,Unreal' &&
          [...split.now.keys()].join(',') === 'Go' &&
          events.join(',') === 'Go install',
        'background steps (and their dependants) are left out of the foreground result and wait for the gate',
        events.join(',') + ' / ' + split.nowNames.join(',') + ' / ' + split.laterNames.join(','),
      );
      open.resolve();
      const later = await split.later!;
      t.check(
        events.join(',') === 'Go install,VS install,Unreal install' && [...later.keys()].join(',') === 'VS,Unreal',
        'they start once the gate opens and return only their own parts',
        events.join(','),
      );
    }
    {
      // The plan's Unreal steps: only the installers (after everything that stays in the foreground) wait for the gate.
      const events: string[] = [];
      const note = (name: string) => (env: ToolEnv) => {
        events.push(name);
        env.summary.push(name);
      };
      const steps = [
        step('Visual Studio', { install: note('Visual Studio') }),
        step('Unreal', { after: ['Visual Studio'], install: note('Unreal') }),
        step('Unreal engines', { after: ['Unreal'], install: note('Unreal engines') }),
        step('Unreal installers', { after: ['Unreal engines'], background: true, install: note('Unreal installers') }),
        step('Rust', { after: ['Unreal'], install: note('Rust') }),
      ];
      t.equal(
        [...backgroundNames(steps)],
        ['Unreal installers'],
        'only the Unreal installers step is a background step (nothing comes after it)',
      );
      const open = deferred();
      const split = await runSplit(new StepScheduler(sink()), steps, {}, { gate: open.promise });
      await settle();
      t.check(
        events.includes('Rust') && events.includes('Unreal engines') && !events.includes('Unreal installers'),
        'Rust and the Unreal engines are done before the gate opens; the installers have not started',
        events.join(','),
      );
      open.resolve();
      const later = await split.later!;
      const names = steps.map((s) => s.name);
      const merged = mergeParts(names, new Map([...split.now, ...later]), { environment: {}, bin: 'bin' });
      t.check(
        events[events.length - 1] === 'Unreal installers' && merged.summary.join(',') === names.join(','),
        'the installers run after the gate and the merged summary keeps plan order',
        events.join(',') + ' / ' + merged.summary.join(','),
      );
    }
    {
      // The first step finishes last: PATH order still follows the plan.
      const slow = deferred();
      const steps = [
        step('First', {
          install: async (env: ToolEnv) => {
            await slow.promise;
            env.prepend.push('first');
          },
        }),
        step('Second', {
          install: (env: ToolEnv) => {
            env.prepend.push('second');
          },
        }),
      ];
      const running = new StepScheduler(sink()).run(steps, {});
      await settle();
      slow.resolve();
      const parts = await running;
      const merged = mergeParts(['First', 'Second'], parts, { environment: { X: '1' }, bin: 'bin' });
      t.equal(
        merged.prepend,
        ['bin', 'first', 'second'],
        'the merged PATH order equals the plan order whichever step finishes first',
      );
      t.check(merged.vars.X === '1', "the config's own variables are merged in");
      t.equal(nodeHeapVars(8192), { NODE_OPTIONS: '--max-old-space-size=8192' }, 'node.maxHeapMb sets NODE_OPTIONS');
      t.equal(nodeHeapVars(0), {}, "node.maxHeapMb 0 leaves Node's own default");
    }
    {
      const events: string[] = [];
      const steps = [step('One', { install: () => sleep(40) }), step('Two', { install: () => sleep(10) })];
      const seen: { step: string; phase: string; slotWaitMs?: number }[] = [];
      await new StepScheduler(sink(), 1).run(steps, {
        trace: (e) => {
          seen.push(e);
          events.push(e.step + ' ' + e.phase);
        },
      });
      const doneTwo = seen.find((e) => e.step === 'Two' && e.phase === 'done');
      t.check(
        (doneTwo?.slotWaitMs ?? 0) > 0,
        'trace: the second of two steps with one slot reports how long it waited for the slot',
        JSON.stringify(doneTwo),
      );
      t.check(
        steps.every((s) => events.indexOf(s.name + ' started') < events.indexOf(s.name + ' done')),
        'trace: each step is reported started before done',
        events.join(', '),
      );
    }

    {
      // Scheduler: a step that others wait for starts first; locks are by name or `lock`, and come before the slot.
      const started: string[] = [];
      const trace = (e: { step: string; phase: string }): void => {
        if (e.phase === 'started') started.push(e.step);
      };
      await new StepScheduler(sink(), 1).run(
        [
          step('A', { install: () => sleep(5) }),
          step('B', { install: () => sleep(5) }),
          step('C', { after: ['B'], install: () => sleep(5) }),
        ],
        { trace },
      );
      t.equal(
        started,
        ['B', 'A', 'C'],
        'with one slot, the step that another step waits for starts before one nobody waits for',
      );
    }
    {
      let now = 0;
      let peak = 0;
      const work = async (): Promise<void> => {
        now++;
        peak = Math.max(peak, now);
        await sleep(20);
        now--;
      };
      await new StepScheduler(sink(), 2).run(
        [step('Visual Studio', { install: work }), step('Visual C++ runtime', { install: work })],
        {},
      );
      t.check(
        peak === 2,
        "'Visual Studio' and 'Visual C++ runtime' run at the same time (the lock is the whole name)",
        'peak ' + peak,
      );
    }
    {
      let now = 0;
      let peak = 0;
      const work = async (): Promise<void> => {
        now++;
        peak = Math.max(peak, now);
        await sleep(20);
        now--;
      };
      await new StepScheduler(sink(), 2).run(
        [step('Node 20', { lock: 'node', install: work }), step('Node 22', { lock: 'node', install: work })],
        {},
      );
      t.check(peak === 1, "two steps with lock 'node' never run at once", 'peak ' + peak);
    }
    {
      // Two steps share a lock, a third does not: with two slots the third runs while the second waits for the lock.
      const events: string[] = [];
      const hold = deferred();
      await Promise.all([
        new StepScheduler(sink(), 2).run(
          [
            step('X1', { lock: 'k', install: async () => void (events.push('X1'), await hold.promise) }),
            step('X2', { lock: 'k', install: () => void events.push('X2') }),
            step('Y', {
              install: () => {
                events.push('Y');
                hold.resolve();
              },
            }),
          ],
          {},
        ),
      ]);
      t.equal(
        events,
        ['X1', 'Y', 'X2'],
        'a step waiting for a lock does not hold a slot: the third step runs meanwhile',
      );
    }

    t.section('stalls: who held a task up');
    {
      const ledger = new StallLedger();
      ledger.add({ from: 1000, to: 6000, owner: 'A', what: 'copy' });
      t.equal(ledger.heldUp('A', 0, 10000).ms, 0, "a task's own blocking work is not held against it");
      t.equal(ledger.heldUp('B', 0, 10000), { ms: 5000, by: ['A'] }, "another task's blocking work is");
      t.equal(ledger.heldUp('B', 5000, 10000).ms, 1000, 'only the part inside the task counts');
      // A watchdog tick that saw the same freeze (overlap by half or more) is dropped; a different one is kept.
      ledger.add({ from: 1100, to: 6000, owner: null, what: null });
      t.equal(ledger.all().length, 1, 'an unnamed stall that overlaps a named one is the same freeze');
      ledger.add({ from: 8000, to: 9000, owner: null, what: null });
      t.equal(
        ledger.heldUp('B', 0, 10000),
        { ms: 6000, by: ['A', 'unnamed blocking work'] },
        'disjoint stalls add up; owners are listed once, in order, and an unknown one is named',
      );
      ledger.add({ from: 7000, to: 7500, owner: 'C', what: 'netsh' });
      t.equal(ledger.heldUp('B', 0, 10000).by, ['A', 'C', 'unnamed blocking work'], 'owners come in time order');
    }
    {
      const spans: [number, number][] = [];
      const stop = watchLoop({ now: () => Date.now(), stalled: (a, b) => void spans.push([a, b]), tickMs: 20 });
      await sleep(60);
      for (const end = Date.now() + 800; Date.now() < end;) {
        /* freeze the loop on purpose */
      }
      await sleep(80);
      stop();
      t.check(
        spans.length === 1 && spans[0][1] - spans[0][0] >= 600,
        'watchLoop reports one stall of at least 600 ms after the loop was frozen for 800 ms',
        JSON.stringify(spans),
      );
    }
    {
      const f = fixture();
      const lines = f.lines;
      const runner = new BootRunner(
        [def('a')],
        { a: () => sleep(5) },
        f.options({
          heldUp: () => ({ ms: 19000, by: ['B'] }),
          now: (() => {
            const times = [0, 21400];
            return () => times.shift() ?? 21400;
          })(),
        }),
      );
      await runner.run('foreground');
      const outcome = runner.results()[0];
      t.check(
        lines.some((l) => l.includes('done in 21.4s (19.0s of it held up by B)')) &&
          outcome.ownMs === 2400 &&
          outcome.heldBy?.join() === 'B',
        'a held-up task says so and keeps its own time',
        lines.join(' | ') + ' ' + outcome.ownMs,
      );
      const plain = fixture();
      const again = new BootRunner([def('a')], { a: () => undefined }, plain.options());
      await again.run('foreground');
      t.check(
        again.results()[0].ownMs === undefined && plain.lines.every((l) => !l.includes('held up')),
        'without a ledger the line and the outcome are as before',
      );
    }
  },
};
