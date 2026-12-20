// The parallel test runner: which suites a change reaches (--affected), how suites are cut into lanes, and the markers
// a lane child prints. Critical: a wrong map skips tests silently, so it also checks every source file is claimed.
import fs from 'node:fs';
import path from 'node:path';
import { loadReach, matchesPattern, selectSuites, type SuiteReach } from './runner/affected.js';
import { planLanes, workerCount } from './runner/lanes.js';
import { doneMarker, parseMarkers, suiteMarker } from './runner/markers.js';
import { inParallel } from './support/spawn.js';
import type { Suite } from './support/suite.js';

const fake = (name: string, extra: Partial<Suite> = {}): Suite => ({
  name,
  title: name,
  run: () => undefined,
  ...extra,
});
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
    const plan = planLanes(many, 2, { a: 9, b: 8 }, 16, false);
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
      plan.alongside && !planLanes(many, 2, {}, 4, false).alongside && !planLanes(many, 2, {}, 16, true).alongside,
      'live lanes run alongside only on 8+ cores and not on GitHub',
    );
    t.check(
      workerCount({ SANDBOX_TEST_WORKERS: '5' }, 4) === 5 && workerCount({}, 32) === 3 && workerCount({}, 2) === 1,
      'worker count: the setting, else up to 3 below the core count',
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

    t.section('the map covers the code');
    const results = await inParallel([1, 2, 3], 2, (n) => Promise.resolve(n * 2));
    t.equal(results, [2, 4, 6], 'inParallel keeps the order of its items');
    const dist = path.join(t.packageRoot, 'dist');
    if (!fs.existsSync(path.join(dist, 'selftest', 'index.js'))) {
      t.skip('needs the build output (dist)');
      return;
    }
    // Loaded here, not at the top: index.ts imports this suite, and layout refuses import cycles.
    const { SUITES } = await import('./index.js');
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
