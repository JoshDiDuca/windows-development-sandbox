// The node package-manager shim (sandbox/csharp/NodePmShim.cs) and BuildDisk.exe's bind-local refusals. The real C# is
// compiled and run in front of a fake npm and a fake BuildDisk that record how they were called. Critical logic only:
// which projects get a bound node_modules, that every other verb passes straight through, the bounded walk and the
// bounded read. BfSetupFilter itself runs only in acceptance.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Suite } from './support/suite.js';
import { runProcess } from './support/spawn.js';

const CSC = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

export const nodeBindSuite: Suite = {
  name: 'node-bind',
  title: 'node shim: workspace and file: installs get a bound node_modules, everything else passes through',
  live: true,
  covers: [
    'sandbox/csharp/NodePmShim.cs',
    'sandbox/csharp/NodeLauncher.cs',
    'sandbox/csharp/WorkspaceMembers.cs',
    'sandbox/csharp/HeavySlot.cs',
    'sandbox/csharp/BuildDisk.cs',
    'src/selftest/fixtures/node-bind/',
  ],
  run: async (t) => {
    const bin = t.dir('bin');
    const csharp = (file: string): string => path.join(t.packageRoot, 'sandbox', 'csharp', file);
    const compile = async (source: string | string[], out: string): Promise<string> => {
      const r = await runProcess(CSC, ['/nologo', '/optimize', '/out:' + out, ...[source].flat()]);
      return r.status === 0 ? '' : r.out + r.err;
    };
    t.section('build');
    const fake = path.join(t.packageRoot, 'src', 'selftest', 'fixtures', 'node-bind', 'FakePm.cs');
    const failed = [
      await compile(
        ['NodePmShim.cs', 'NodeLauncher.cs', 'WorkspaceMembers.cs', 'HeavySlot.cs'].map(csharp),
        path.join(bin, 'npm.exe'),
      ),
      await compile(
        ['NodePmShim.cs', 'NodeLauncher.cs', 'WorkspaceMembers.cs', 'HeavySlot.cs'].map(csharp),
        path.join(bin, 'pnpm.exe'),
      ),
      await compile(csharp('BuildDisk.cs'), path.join(bin, 'BuildDisk.exe')),
      await compile(fake, path.join(bin, 'fake-npm.exe')),
      await compile(fake, path.join(bin, 'fake-bd.exe')),
    ].filter(Boolean);
    t.check(!failed.length, 'NodePmShim.cs, BuildDisk.cs and the fake tools compile', failed.join('\n'));
    if (failed.length) return;

    const mappedRoot = fs.realpathSync.native(t.dir('mapped root'));
    const log = path.join(t.dir('log'), 'pm.log');
    const project = (name: string, files: Record<string, string>): string => {
      const dir = fs.realpathSync.native(t.dir('mapped root', name));
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), text);
      }
      return dir;
    };
    // Every shim run gets its own TEMP, so its heavy-I/O slots (HeavySlot.cs) are private to the test.
    const slotTemp = fs.realpathSync.native(t.dir('slot temp'));
    const shimEnv = (logFile: string, env: Record<string, string>): NodeJS.ProcessEnv => ({
      ...process.env,
      AGENT_REAL_NPM: path.join(bin, 'fake-npm.exe'),
      AGENT_REAL_PNPM: path.join(bin, 'fake-npm.exe'),
      AGENT_BUILD_DISK_EXE: path.join(bin, 'fake-bd.exe'),
      AGENT_MAPPED_ROOTS: mappedRoot,
      FAKE_PM_LOG: logFile,
      TEMP: slotTemp,
      TMP: slotTemp,
      WSBX_HEAVY_SLOT: '',
      AGENT_HEAVY_WAIT_MS: '3000',
      ...env,
    });
    const run = async (cwd: string, args: string[], env: Record<string, string> = {}, exe = 'npm.exe') => {
      fs.rmSync(log, { force: true });
      const r = await runProcess(path.join(bin, exe), args, { cwd, env: shimEnv(log, env) });
      const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
      return { ...r, calls };
    };
    const bound = (dir: string): string => 'fake-bd.exe|' + dir + '|bind-local "' + dir + '\\node_modules"';

    t.section('which projects are bound');
    const shapes: Record<string, Record<string, string>> = {
      'workspace array': { 'package.json': '{"name":"w","workspaces":["packages/*"]}' },
      'workspace object': { 'package.json': '{"name":"w","workspaces":{"packages":["a"]}}' },
      'pnpm workspace': { 'package.json': '{"name":"w"}', 'pnpm-workspace.yaml': 'packages:\n  - a\n' },
      'file: dependency': { 'package.json': '{"name":"w","dependencies":{"b":"file:../b"}}' },
      'relative dependency': { 'package.json': '{"name":"w","devDependencies":{"b":"../b"}}' },
    };
    for (const [label, files] of Object.entries(shapes)) {
      const dir = project(label.replace(/\W/g, '-'), files);
      const r = await run(dir, ['install']);
      t.equal(r.status, 0, label + ': exit code 0');
      t.equal(
        r.calls,
        [bound(dir), 'fake-npm.exe|' + dir + '|install'],
        label + ': bound first, then the real npm runs in place',
      );
    }
    const plain = project('plain', { 'package.json': '{"name":"p","dependencies":{"a":"1.0.0"}}' });
    t.equal(
      (await run(plain, ['install'])).calls,
      ['fake-npm.exe|' + plain + '|install'],
      'a plain project is not bound',
    );
    const exit = await run(plain, ['install'], { FAKE_PM_EXIT: '7' });
    t.equal(exit.status, 7, 'the real tool exit code is passed on');

    t.section('the walk and the bounds');
    const root = project('mono', { 'package.json': '{"name":"m","workspaces":["packages/*"]}' });
    const member = project('mono/packages/a', { 'package.json': '{"name":"a"}' });
    const fromMember = await run(member, ['install']);
    t.equal(fromMember.calls.length, 2, 'from a member the workspace root above is found');
    t.includes(
      fromMember.calls[0] ?? '',
      'bind-local "' + root + '\\node_modules"',
      'and its node_modules is the one bound',
    );
    fs.writeFileSync(path.join(mappedRoot, 'package.json'), '{"name":"above","workspaces":["*"]}');
    t.equal(
      (await run(plain, ['install'])).calls,
      ['fake-npm.exe|' + plain + '|install'],
      'the walk stops at the mapped root: a workspace above it is not used',
    );
    fs.rmSync(path.join(mappedRoot, 'package.json'), { force: true });
    const huge = project('huge', {
      'package.json': '{"name":"h","workspaces":["a"],"x":"' + 'y'.repeat(1_100_000) + '"}',
    });
    const big = await run(huge, ['install']);
    t.equal(
      big.calls,
      ['fake-npm.exe|' + huge + '|install'],
      'a package.json over 1 MB is not read, and nothing hangs',
    );
    const outside = fs.realpathSync.native(t.dir('outside'));
    fs.writeFileSync(path.join(outside, 'package.json'), '{"name":"o","workspaces":["a"]}');
    t.equal(
      (await run(outside, ['install'])).calls,
      ['fake-npm.exe|' + outside + '|install'],
      'outside a mapped folder nothing is bound',
    );

    t.section('workspace patterns cannot leave the workspace');
    // A decoy package one, two and zero levels outside each project: no pattern may bind its node_modules.
    const base = path.dirname(mappedRoot);
    for (const decoy of [path.join(mappedRoot, 'other'), path.join(base, 'x', 'y'), path.join(mappedRoot, 'x')]) {
      fs.mkdirSync(decoy, { recursive: true });
      fs.writeFileSync(path.join(decoy, 'package.json'), '{"name":"decoy"}');
    }
    const patterns = [
      '../other',
      '../../x/*',
      'packages/../../x',
      'C:/Windows',
      '/abs',
      './packages/*',
      'packages/*/..',
    ];
    for (const [i, pattern] of patterns.entries()) {
      const dir = project('escape-' + i, {
        'package.json': JSON.stringify({ name: 'e', workspaces: [pattern, 'good/*'] }),
        'good/a/package.json': '{"name":"a"}',
        'packages/b/package.json': '{"name":"b"}',
      });
      const r = await run(dir, ['install'], {}, 'pnpm.exe');
      t.equal(
        r.calls,
        [
          bound(dir),
          'fake-bd.exe|' + dir + '|bind-local "' + dir + '\\good\\a\\node_modules"',
          'fake-npm.exe|' + dir + '|install',
        ],
        'workspaces "' + pattern + '": only the member inside the workspace is bound',
      );
    }

    t.section('the heavy-I/O slot');
    const slotDir = (n: number): string => path.join(slotTemp, 'wsbx-heavy-' + n + '.lock');
    const freeSlots = (): void => {
      for (const n of [1, 2]) fs.rmSync(slotDir(n), { recursive: true, force: true });
    };
    const hold = (n: number, pid: number): void => {
      fs.mkdirSync(slotDir(n));
      fs.writeFileSync(
        path.join(slotDir(n), 'owner.json'),
        JSON.stringify({ pid, started: new Date().toISOString(), cwd: 'C:\\other', tool: 'npm ci' }),
      );
    };
    const ownerPid = (n: number): number | undefined => {
      try {
        return (JSON.parse(fs.readFileSync(path.join(slotDir(n), 'owner.json'), 'utf8')) as { pid: number }).pid;
      } catch {
        return undefined;
      }
    };
    const watch = { FAKE_PM_WATCH: path.join(slotDir(1), 'owner.json') };
    const watched = (calls: string[]): { pid: number; tool: string; cwd: string } | undefined => {
      const line = calls.find((c) => c.startsWith('watch|{'));
      return line ? (JSON.parse(line.slice(6)) as { pid: number; tool: string; cwd: string }) : undefined;
    };
    // A live process that is not an ancestor of the shim (the test itself is: the shim's parent).
    const stranger = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' });
    const alive = stranger.pid ?? 0;
    const dead = Number((await runProcess(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'])).out);

    freeSlots();
    const free = await run(root, ['ci'], watch);
    const owner = watched(free.calls);
    t.check(
      !!owner && owner.pid > 0 && owner.tool === 'npm ci' && owner.cwd === root,
      'free slots: slot 1 is taken for the install, with its owner record',
      JSON.stringify(owner),
    );
    t.check(!fs.existsSync(slotDir(1)) && !fs.existsSync(slotDir(2)), 'and both slots are gone after the run');

    const oldLeft = slotDir(1) + '.stale-1-1';
    const newLeft = slotDir(1) + '.stale-2-2';
    for (const dir of [oldLeft, newLeft]) fs.mkdirSync(dir);
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
    fs.utimesSync(oldLeft, twoHoursAgo, twoHoursAgo);
    await run(root, ['ci']);
    t.check(
      !fs.existsSync(oldLeft) && fs.existsSync(newLeft),
      'a takeover leftover older than 60 minutes is removed, a new one stays',
    );
    fs.rmSync(newLeft, { recursive: true, force: true });

    hold(1, alive);
    hold(2, alive);
    const busy = await run(root, ['install']);
    t.includes(busy.err, 'waiting for a heavy-I/O slot', 'both slots held by a live process: the shim says it waits');
    t.includes(busy.err, 'running without one', 'and runs without one after the wait');
    t.equal(busy.calls[busy.calls.length - 1], 'fake-npm.exe|' + root + '|install', 'the real tool still runs');
    t.check(ownerPid(1) === alive && ownerPid(2) === alive, 'the other process keeps both slots');

    freeSlots();
    hold(1, dead);
    hold(2, alive);
    const takeover = await run(root, ['install'], watch);
    t.check(!takeover.err.includes('waiting'), 'a slot held by a dead pid is taken over at once');
    const taken = watched(takeover.calls);
    t.check(!!taken && taken.pid !== dead, 'with the shim as its new owner');
    t.check(
      !fs.existsSync(slotDir(1)) && ownerPid(2) === alive,
      'and given back, while the live holder keeps its slot',
    );

    freeSlots();
    hold(1, process.pid);
    hold(2, process.pid);
    const byAncestor = await run(root, ['install']);
    t.check(
      !byAncestor.err.includes('waiting') && !byAncestor.err.includes('running without one'),
      'slots held by an ancestor of the shim (a shell that took them by hand): no wait',
    );
    t.equal(
      byAncestor.calls[byAncestor.calls.length - 1],
      'fake-npm.exe|' + root + '|install',
      'and the real tool runs',
    );
    const outer = t.dir('outer slot');
    t.check(
      !(await run(root, ['install'], { WSBX_HEAVY_SLOT: outer })).err.includes('waiting'),
      'WSBX_HEAVY_SLOT naming an existing folder: no wait, even with both slots held',
    );
    t.check(!(await run(root, ['run', 'x'])).err.includes('waiting'), 'npm run x never waits');
    t.check(
      !(await run(root, ['install'], { SANDBOX_NODEPM_SHIM: '1' })).err.includes('waiting'),
      'a nested install (SANDBOX_NODEPM_SHIM=1) never waits',
    );
    freeSlots();

    // Two shims race for one stale slot (slot 2 is held by a live process): exactly one may hold slot 1 at a time.
    freeSlots();
    hold(1, dead);
    hold(2, alive);
    const release = path.join(t.dir('race'), 'release');
    const racers = [1, 2].map((n) => {
      const logFile = path.join(t.dir('race'), 'pm' + n + '.log');
      const raceEnv = {
        FAKE_PM_WATCH: path.join(slotDir(1), 'owner.json'),
        FAKE_PM_HOLD: release,
        AGENT_HEAVY_WAIT_MS: '30000',
      };
      return {
        logFile,
        done: runProcess(path.join(bin, 'npm.exe'), ['install'], { cwd: root, env: shimEnv(logFile, raceEnv) }),
      };
    });
    const started = (logFile: string): boolean =>
      fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('watch|');
    const first = await t.waitFor(() => racers.find((r) => started(r.logFile)), 20000);
    const second = racers.find((r) => r !== first);
    t.check(!!first && !!second && !started(second.logFile), 'two racers: only one starts while it holds the slot');
    fs.writeFileSync(release, 'go');
    const results = await Promise.all(racers.map((r) => r.done));
    t.check(
      results.every((r) => r.status === 0),
      'and the other one gets the slot when it is given back',
    );
    t.check(
      racers.every((r) => started(r.logFile)),
      'so both installs ran, one after the other',
    );
    t.check(!fs.existsSync(slotDir(1)) && ownerPid(2) === alive, 'and the live holder still has its slot');
    stranger.kill();
    freeSlots();

    t.section('pass-through');
    for (const [label, args, env] of [
      ['npm run', ['run', 'build'], {}],
      ['npx-like verb', ['exec', 'x'], {}],
      ['a global install', ['install', '-g', 'x'], {}],
      ['bare npm', [], {}],
      ['AGENT_NODE_BIND=0', ['install'], { AGENT_NODE_BIND: '0' }],
      ['re-entry (SANDBOX_NODEPM_SHIM=1)', ['install'], { SANDBOX_NODEPM_SHIM: '1' }],
    ] as const) {
      const r = await run(root, [...args], env);
      t.equal(r.calls, ['fake-npm.exe|' + root + '|' + args.join(' ')], label + ': the binder is never called');
    }
    t.equal(
      (await run(root, ['-w', 'a', 'run', 'x'])).calls.length,
      1,
      'a workspace flag value is not taken for an install verb',
    );

    t.section('bind-local refuses');
    const refuse = async (target: string): Promise<number> =>
      (await runProcess(path.join(bin, 'BuildDisk.exe'), ['bind-local', target])).status ?? -1;
    t.equal(await refuse('C:\\Projects\\x\\modules'), 2, 'a leaf other than node_modules');
    t.equal(await refuse('C:\\Projects\\x\\.git\\node_modules'), 2, 'a .git part');
    t.equal(await refuse('C:\\Windows\\Temp\\node_modules'), 2, 'a protected path');
    t.equal(await refuse('C:\\Projects\\x\\..\\y\\node_modules'), 2, 'a .. part');
    t.equal(await refuse('node_modules'), 2, 'a relative path');
  },
};
