// The parallel test runner: which suites a change reaches (--affected), how suites are cut into lanes, and the markers
// a lane child prints. Critical: a wrong map skips tests silently, so it also checks every source file is claimed.
import fs from 'node:fs';
import path from 'node:path';
import {
  changedFiles,
  loadReach,
  matchesPattern,
  selectSuites,
  suiteSources,
  type SuiteReach,
} from './runner/affected.js';
import { LaneJobs } from './runner/lane-job.js';
import { logLines, runChild } from './runner/lanes-run.js';
import { planLanes, workerCount } from './runner/lanes.js';
import { doneMarker, parseLaneJobLine, parseMarkers, suiteMarker } from './runner/markers.js';
import { createFixtures } from './support/fixtures.js';
import { createHarness, SuiteStopped } from './support/harness.js';
import { runSuiteWork } from './runner/suite-run.js';
import { inParallel, runProcess } from './support/spawn.js';
import { findOnPath } from '../core/util/index.js';
import { SYSTEM } from '../shared/system.js';
import type { Suite } from './support/suite.js';

const fake = (name: string, extra: Partial<Suite> = {}): Suite => ({
  name,
  title: name,
  run: () => undefined,
  ...extra,
});
const GB = 1024 * 1024 * 1024;
const vcSelected = (sel: ReturnType<typeof selectSuites>): boolean => sel.suites.includes('config');
const reachOf = (files: string[], source = ''): SuiteReach => ({ files: new Set(files), source });

export const testRunnerSuite: Suite = {
  name: 'test-runner',
  title: 'test runner: --affected selection, lanes, markers, and that every source file is claimed by a suite',
  run: async (t) => {
    t.section('--affected picks suites');
    const suites = [
      fake('layout'),
      fake('test-guard'),
      fake('hostile-input'),
      fake('secrets'),
      fake('test-runner'),
      fake('sharing', { covers: ['native/scripts/**'] }),
      fake('config'),
      fake('daemon-live', { runsEntries: ['src/guest/entries/daemon.ts'] }),
    ];
    const reach = new Map<string, SuiteReach>([
      ['sharing', reachOf(['src/host/sharing/acl.ts'], "runs 'set-folder-access' with a script")],
      ['config', reachOf(['src/core/config/index.ts'])],
      ['daemon-live', reachOf(['src/guest/daemon/server.ts'])],
    ]);
    const pick = (files: string[]): ReturnType<typeof selectSuites> => selectSuites(files, suites, reach);
    t.equal(
      pick(['src/host/sharing/acl.ts']).suites.sort(),
      ['hostile-input', 'layout', 'secrets', 'sharing', 'test-guard', 'test-runner'],
      'a source file selects the suites whose closure has it, plus the always-run ones',
    );
    t.check(
      pick(['src/guest/daemon/server.ts']).suites.includes('daemon-live'),
      'a file behind a bundle entry selects the suite that runs it',
    );
    t.check(
      pick(['native/scripts/anything.ps1']).suites.includes('sharing'),
      'a changed script selects the suite whose covers match it',
    );
    t.check(
      pick(['native/other/set-folder-access.ps1']).suites.includes('sharing'),
      'a changed file named in a suite source selects that suite',
    );
    // A script is covered by the suite that reaches the code running it, not by a suite that merely lists its name.
    const viaCode = selectSuites(
      ['sandbox/scripts/get-file-version.ps1'],
      suites,
      new Map<string, SuiteReach>([
        ['config', reachOf(['src/guest/toolchains/native/vcruntime.ts'])],
        ['sharing', reachOf(['src/host/sharing/acl.ts'])],
      ]),
      (f) => (f.endsWith('get-file-version.ps1') ? ['src/guest/toolchains/native/vcruntime.ts'] : []),
    );
    t.check(
      vcSelected(viaCode) && !viaCode.suites.includes('sharing') && viaCode.everything === null,
      'a .ps1 named only in a source module selects the suites that reach that module',
    );
    const listed = selectSuites(
      ['sandbox/scripts/get-file-version.ps1'],
      suites,
      new Map<string, SuiteReach>([['layout', reachOf([], 'lists get-file-version.ps1 only as a name')]]),
    );
    t.check(
      listed.everything === null && listed.suites.includes('layout'),
      'a suite whose own text names the file still counts as covering it',
    );
    const docs = pick(['docs/README.md', 'CHANGELOG.md']);
    t.equal(
      docs.suites.sort(),
      ['hostile-input', 'layout', 'secrets', 'test-guard', 'test-runner'],
      'documents select only the always-run suites',
    );
    const none = pick([]);
    t.check(none.everything === null && none.suites.length === 5, 'no change: the always-run suites only');
    const pkg = pick(['package.json']);
    t.check(pkg.everything !== null && pkg.suites.length === suites.length, 'package.json selects everything');
    t.check(pick(['src/selftest/runner/lanes.ts']).everything !== null, 'a change to the runner selects everything');
    const unmapped = pick(['hooks/some-hook.cmd']);
    t.check(
      unmapped.everything !== null &&
        unmapped.everything.includes('not mapped') &&
        unmapped.suites.length === suites.length,
      'a file no suite claims selects everything and says why',
    );
    t.check(
      matchesPattern('a/b/c.ps1', '**/*.ps1') &&
        matchesPattern('c.ps1', '**/*.ps1') &&
        !matchesPattern('a/b/c.cs', '**/*.ps1') &&
        matchesPattern('sandbox/csharp/ClipboardBridge.cs', 'sandbox/csharp/Clipboard*.cs') &&
        !matchesPattern('sandbox/csharp/sub/ClipboardX.cs', 'sandbox/csharp/Clipboard*.cs') &&
        matchesPattern('web/src/a.tsx', 'web/**') &&
        !matchesPattern('webx/a', 'web'),
      'covers patterns: prefixes, * inside a folder, ** across folders',
    );

    t.section('lanes and markers');
    const many = [
      fake('contained'),
      fake('sharing'),
      fake('a'),
      fake('b'),
      fake('host-sim', { lane: 'timing' }),
      fake('live-x', { live: true }),
      fake('vm', { lane: 'live' }),
    ];
    const plan = planLanes(many, 2, { a: 9, b: 8 }, 16, false, 16 * GB);
    const all = [...plan.pool.flatMap((l) => l.suites), ...(plan.timing?.suites ?? []), ...(plan.live?.suites ?? [])];
    t.check(all.length === many.length && new Set(all).size === many.length, 'every suite is in exactly one lane');
    t.check(
      !plan.pool.some((l) => l.suites.some((n) => ['host-sim', 'live-x', 'vm'].includes(n))) &&
        plan.timing?.suites.join() === 'host-sim' &&
        plan.live?.suites.join() === 'live-x,vm',
      'live and timing suites stay out of the pool, in index order',
    );
    t.check(
      plan.pool[0].suites[0] === 'contained' && plan.pool.every((l) => l.suites.length > 0) && plan.pool.length === 2,
      'the heaviest suite starts a lane alone',
    );
    t.check(
      plan.alongside &&
        !planLanes(many, 2, {}, 4, false, 16 * GB).alongside &&
        !planLanes(many, 2, {}, 16, true, 16 * GB).alongside &&
        !planLanes(many, 2, {}, 16, false, 4 * GB).alongside,
      'live lanes run alongside only on 8+ cores, with 6 GB free, and not on GitHub',
    );
    t.check(
      workerCount({ SANDBOX_TEST_WORKERS: '5' }, 4, GB) === 5 &&
        workerCount({}, 32, 16 * GB) === 3 &&
        workerCount({}, 2, 16 * GB) === 1 &&
        workerCount({}, 32, 2 * GB) === 1 &&
        workerCount({}, 32, 3 * GB) === 3 &&
        workerCount({}, 32, 100 * 1024 * 1024) === 1,
      'worker count: the setting, else up to 3 below the core count, fewer when memory is short',
    );
    const m = parseMarkers(doneMarker('live-daemon', 41, 2, 12.34, 'skipped'));
    t.check(
      m?.kind === 'done' &&
        m.name === 'live-daemon' &&
        m.checks === 41 &&
        m.failed === 2 &&
        m.note === 'skipped' &&
        parseMarkers(suiteMarker('boot-runner'))?.kind === 'suite' &&
        parseMarkers('  ok  plain line') === null,
      'markers read back what a lane child prints, names with dashes included',
    );

    t.section('a lane that crashes after its suites passed');
    const mk = (m: string): string => m;
    const crashLane = (code: number): Promise<Awaited<ReturnType<typeof runChild>>> =>
      runChild('pool 1', ['alpha'], new Map([['alpha', fake('alpha')]]), () => undefined, {
        file: process.execPath,
        args: [
          '-e',
          'console.log(process.argv[1]);console.log(process.argv[2]);process.exit(' + code + ')',
          mk(suiteMarker('alpha')),
          mk(doneMarker('alpha', 3, 0, 0.5, undefined)),
        ],
      });
    const crashed = await crashLane(1);
    t.check(
      crashed.length === 2 &&
        crashed[0].name === 'alpha' &&
        crashed[0].failed === 0 &&
        crashed[1].name === 'pool 1' &&
        crashed[1].failed === 1 &&
        crashed[1].output.join('\n').includes('exited with code 1 after its suites'),
      'a lane that exits non-zero after every suite reported counts as a failure',
    );
    const clean = await crashLane(0);
    t.check(clean.length === 1 && clean[0].failed === 0, 'a lane that exits cleanly adds nothing');

    t.section('a suite stopped at its time limit');
    const printed: string[] = [];
    const inner = createHarness(t.packageRoot, (line) => printed.push(line));
    try {
      const file = inner.write(inner.at('wanted.json'), '{}');
      const fixtures = createFixtures(inner);
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const ends: unknown[] = [];
      const after = async (work: (h: typeof t) => unknown, h: typeof t): Promise<void> => {
        await held;
        try {
          await work(h);
        } catch (e) {
          ends.push(e);
        }
      };
      const slow = fake('slow', {
        timeoutMs: 50,
        run: async (h) => {
          h.check(true, 'before the limit');
          const waiting = h.waitFor(() => null, 60000, 10).catch((e: unknown) => ends.push(e));
          await Promise.all([
            waiting,
            after((x) => x.check(fs.existsSync(file), 'the file is there'), h),
            after((x) => x.throws(() => fs.readFileSync(file), 'something else', 'an expected error'), h),
            after((x) => x.dir('made again'), h),
          ]);
        },
      });
      const running = runSuiteWork(slow, inner, fixtures);
      await t.waitFor(() => printed.some((l) => l.includes('did not finish')), 10000, 5);
      fs.rmSync(file);
      release();
      const run = await running;
      t.equal([run.checks, run.failed], [2, 1], 'the limit is its only failure');
      t.check(
        printed.filter((l) => l.includes('FAIL')).length === 1 && !printed.join().includes('the file is there'),
        'what its work finds afterwards is not reported',
        printed.join('\n'),
      );
      t.check(
        ends.length === 4 && ends.every((e) => e instanceof SuiteStopped),
        'its checks, waits and new folders end its work',
        ends.map(String).join('\n'),
      );
      const next = await runSuiteWork(fake('next', { run: (h) => h.check(true, 'as usual') }), inner, fixtures);
      t.equal([next.checks, next.failed], [1, 0], 'the next suite in the same process is not touched by it');
    } finally {
      inner.dispose();
    }

    t.section('the lane helper');
    // A fake helper (a script in place of the exe): it runs what follows `--`, or says it cannot.
    const helper = t.write(
      t.at('fake-lane-job.cjs'),
      `const [mode, ...rest] = process.argv.slice(2);
if (mode === 'failed') { process.stderr.write('@@lane-job failed no job here\\n'); process.exitCode = 125; }
else {
  const [file, ...args] = rest.slice(rest.indexOf('--') + 1);
  require('node:child_process').spawn(file, args, { stdio: 'inherit' }).on('close', (code) => {
    if (mode === 'left') process.stderr.write('@@lane-job left 42 conhost.exe\\n');
    process.exitCode = code;
  });
}`,
    );
    const said: string[] = [];
    const throughHelper = async (mode: string, code: number): Promise<{ jobs: LaneJobs; text: string }> => {
      const jobs = new LaneJobs({ file: process.execPath, args: [helper, mode] }, (l) => said.push(l));
      const lane = [suiteMarker('alpha'), 'from the suite', doneMarker('alpha', 3, 0, 0.5)];
      const script = 'console.log(process.argv.slice(1).join("\\n"));process.exitCode=' + code;
      const outs = await runChild(
        'live',
        ['alpha'],
        new Map([['alpha', fake('alpha')]]),
        () => undefined,
        { file: process.execPath, args: ['-e', script, ...lane] },
        jobs,
      );
      return { jobs, text: outs.map((o) => o.name + ' ' + o.failed + ' ' + o.output.join('|')).join(';') };
    };
    const left = await throughHelper('left', 0);
    t.check(
      left.text === 'alpha 0 from the suite' && left.jobs.summary()?.includes('conhost.exe (live)') === true,
      'a leftover is counted for the summary and kept out of the suite output',
      left.text + ' / ' + left.jobs.summary(),
    );
    const refused = await throughHelper('failed', 0);
    t.check(
      refused.text === 'alpha 0 from the suite' && said.length === 1 && said[0].includes('no job here'),
      'a helper that could not start the lane: the lane runs directly and the run says so',
      refused.text + ' / ' + said.join('; '),
    );
    const own = await throughHelper('run', 125);
    t.check(
      own.text.includes('live 1') && own.text.includes('code 125') && said.length === 1,
      "exit code 125 without the marker is the lane's own exit code",
      own.text,
    );
    const lines = parseLaneJobLine('@@lane-job left 7 Some Tool.exe\r');
    const glued = parseLaneJobLine('half a line@@lane-job left 8 node.exe');
    t.check(
      lines?.kind === 'left' && lines.pid === 7 && lines.image === 'Some Tool.exe' && glued?.before === 'half a line',
      'an image name with spaces is read whole, and an unfinished lane line before the marker is kept',
    );
    const warnings: string[] = [];
    const without = await LaneJobs.build((l) => warnings.push(l), { root: t.dir('no-helper-source') });
    without.unavailable('again');
    const command = { file: 'x', args: [] };
    t.check(
      without.wrap(command) === command && warnings.length === 1,
      'no helper source: lanes run directly and it is said once',
      warnings.join('; '),
    );
    const flaky = { name: 'live-x', checks: 1, failed: 0, seconds: 1, note: null, output: ['second'] };
    const log = logLines([{ ...flaky, flaky: true, firstAttempt: ['first'] }]);
    t.check(
      log.indexOf('first') >= 0 && log.indexOf('first') < log.indexOf('second') && log[0].includes('FIRST ATTEMPT'),
      'the log keeps what a flaky suite printed when it failed',
      log.join('\n'),
    );

    // The real helper, end to end: a detached process holds the lane's stdout pipe and outlives the lane.
    if (process.platform !== 'win32' || !fs.existsSync(SYSTEM.csc())) t.skip('needs the .NET Framework compiler');
    else {
      const real = await LaneJobs.build((l) => said.push(l), { cacheDir: t.dir('lane-job-cache') });
      const leaves = `const c = require('node:child_process').spawn(process.execPath,
  ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'inherit' });
c.unref();
const [suite, done] = process.argv.slice(1);
console.log(suite); console.log(c.pid); console.log(done);`;
      const before = said.length;
      const started = Date.now();
      const outs = await runChild(
        'live',
        ['alpha'],
        new Map([['alpha', fake('alpha')]]),
        () => undefined,
        { file: process.execPath, args: ['-e', leaves, suiteMarker('alpha'), doneMarker('alpha', 1, 0, 0.1)] },
        real,
      );
      const pid = Number(outs[0].output[0]);
      const gone = await t.waitFor(() => {
        try {
          process.kill(pid, 0);
          return null;
        } catch {
          return true; // no such process: the job ended it
        }
      }, 10000);
      t.check(
        said.length === before && outs.length === 1 && outs[0].failed === 0 && Date.now() - started < 45000,
        'a lane ends although a process it left still holds its output pipe',
        said.join('; ') + ' / ' + outs.map((o) => o.output.join('|')).join(';'),
      );
      t.check(
        pid > 0 && gone === true && real.summary()?.includes('node.exe (live)') === true,
        'the helper ends what the lane left and names it',
        pid + ' / ' + real.summary(),
      );
    }

    t.section('--affected on master');
    const git = findOnPath(['git.exe']);
    if (!git) t.skip('needs git');
    else {
      const repo = t.dir('affected-repo');
      const g = async (...args: string[]): Promise<string> =>
        (
          await runProcess(git, ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, timeoutMs: 30000 })
        ).out.trim();
      await g('init', '-q', '-b', 'master');
      t.write(path.join(repo, 'a.txt'), '1');
      await g('add', '.');
      await g('commit', '-q', '-m', 'one');
      const alone = await changedFiles(repo);
      t.check(
        typeof alone === 'string' && alone.includes('origin/master'),
        'on master without origin/master it says it cannot tell',
      );
      await g('update-ref', 'refs/remotes/origin/master', 'HEAD');
      const level = await changedFiles(repo);
      t.check(
        typeof level === 'string' && level.includes('nothing ahead'),
        'on master with nothing ahead it says it cannot tell',
      );
      t.write(path.join(repo, 'b.txt'), '2');
      await g('add', '.');
      await g('commit', '-q', '-m', 'two');
      const ahead = await changedFiles(repo);
      t.check(
        typeof ahead !== 'string' && ahead.files.join() === 'b.txt',
        'on master the commits not yet pushed are compared',
      );
      await g('checkout', '-q', '-b', 'topic');
      t.write(path.join(repo, 'c.txt'), '3');
      const topic = await changedFiles(repo);
      t.check(
        typeof topic !== 'string' && topic.files.join() === 'c.txt',
        'on another branch only its own changes count',
      );
    }

    t.section('every suite declares the bundles it runs');
    // Loaded here, not at the top: index.ts imports this suite, and layout refuses import cycles.
    const { SUITES } = await import('./index.js');
    const declared = new Map(SUITES.map((s) => [s.name, new Set(s.runsEntries ?? [])]));
    const missing: string[] = [];
    for (const [name, { text }] of suiteSources(t.packageRoot)) {
      const need = new Set<string>();
      if (/\brunBin\(/.test(text)) need.add('src/bin/');
      if (/\brunGuest\(/.test(text)) need.add('src/guest/entries/main.ts');
      for (const m of text.matchAll(/'runtime',\s*'([\w-]+)\.js'/g)) need.add('src/guest/entries/' + m[1] + '.ts');
      for (const m of text.matchAll(/'dist',\s*'bin',\s*'([\w-]+)\.js'/g)) need.add('src/bin/' + m[1] + '.ts');
      for (const n of need) {
        const has = [...(declared.get(name) ?? [])].some((e) => (n.endsWith('/') ? e.startsWith(n) : e === n));
        if (!has) missing.push(name + ' runs ' + n + ' but does not list it in runsEntries');
      }
    }
    t.check(
      missing.length === 0,
      'a suite that runs a bundle lists it in runsEntries (or --affected skips it)',
      missing.join('\n'),
    );

    t.section('the map covers the code');
    const results = await inParallel([1, 2, 3], 2, (n) => Promise.resolve(n * 2));
    t.equal(results, [2, 4, 6], 'inParallel keeps the order of its items');
    const dist = path.join(t.packageRoot, 'dist');
    if (!fs.existsSync(path.join(dist, 'selftest', 'index.js'))) {
      t.skip('needs the build output (dist)');
      return;
    }
    const real = loadReach(t.packageRoot, SUITES);
    const claimed = new Set<string>();
    for (const r of real.values()) for (const f of r.files) claimed.add(f);
    const covers = SUITES.flatMap((s) => s.covers ?? []);
    const unreached: string[] = [];
    // Types only: the compiler leaves `export {};`, so no import points at the file and it cannot break a run.
    const typeOnly = (rel: string): boolean => {
      try {
        const js = fs.readFileSync(path.join(dist, rel.replace(/^src\//, '').replace(/\.ts$/, '.js')), 'utf8');
        return js.replace(/\/\/.*$/gm, '').trim() === 'export {};';
      } catch {
        return false;
      }
    };
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(path.join(t.packageRoot, dir), { withFileTypes: true })) {
        const rel = dir + '/' + e.name;
        if (e.isDirectory()) walk(rel);
        else if (
          rel.endsWith('.ts') &&
          !rel.endsWith('.d.ts') &&
          !rel.startsWith('src/selftest/') &&
          !claimed.has(rel)
        ) {
          if (!covers.some((c) => matchesPattern(rel, c)) && !typeOnly(rel)) unreached.push(rel);
        }
      }
    };
    walk('src');
    t.check(
      unreached.length === 0,
      'every source file is reached by a suite or its covers (a suite can claim it with runsEntries or covers)',
      unreached.join('\n'),
    );
  },
};
