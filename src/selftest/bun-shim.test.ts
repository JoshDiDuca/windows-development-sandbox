// The bun shim (sandbox/csharp/BunShim.cs): the real C# is compiled and run in front of a fake bun that records where
// and with what it ran. Critical logic only: when the shim acts, what the mirror holds, the file:/link: fallback, that
// a failed resolve copies nothing back, and the bound of the workspace walk.
import fs from 'node:fs';
import path from 'node:path';
import type { Suite } from './support/suite.js';
import { runProcess } from './support/spawn.js';

const CSC = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

export const bunShimSuite: Suite = {
  name: 'bun-shim',
  title: 'bun shim: the lockfile is resolved on the sandbox disk and copied back',
  live: true,
  covers: ['sandbox/csharp/BunShim.cs', 'sandbox/csharp/WorkspaceMembers.cs', 'src/selftest/fixtures/bun-shim/'],
  run: async (t) => {
    const bin = t.dir('bin');
    const compile = async (source: string | string[], out: string): Promise<string> => {
      const r = await runProcess(CSC, ['/nologo', '/optimize', '/out:' + out, ...[source].flat()]);
      return r.status === 0 ? '' : r.out + r.err;
    };
    t.section('build');
    const failed = [
      await compile(
        ['BunShim.cs', 'WorkspaceMembers.cs'].map((file) => path.join(t.packageRoot, 'sandbox', 'csharp', file)),
        path.join(bin, 'bun.exe'),
      ),
      await compile(
        path.join(t.packageRoot, 'src', 'selftest', 'fixtures', 'bun-shim', 'FakeBun.cs'),
        path.join(bin, 'fake-bun.exe'),
      ),
    ].filter(Boolean);
    t.check(!failed.length, 'BunShim.cs and the fake bun compile', failed.join('\n'));
    if (failed.length) return;

    const mappedRoot = fs.realpathSync.native(t.dir('mapped root'));
    const base = fs.realpathSync.native(t.dir('mirror base'));
    const log = path.join(t.dir('log'), 'bun.log');
    const project = (name: string, files: Record<string, string>): string => {
      const dir = fs.realpathSync.native(t.dir('mapped root', name));
      for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), text);
      }
      return dir;
    };
    const run = async (cwd: string, args: string[], env: Record<string, string> = {}) => {
      fs.rmSync(log, { force: true });
      const r = await runProcess(path.join(bin, 'bun.exe'), args, {
        cwd,
        env: {
          ...process.env,
          AGENT_REAL_BUN: path.join(bin, 'fake-bun.exe'),
          AGENT_MAPPED_ROOTS: mappedRoot,
          AGENT_BUN_MIRROR_BASE: base,
          FAKE_BUN_LOG: log,
          ...env,
        },
      });
      const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
      return { ...r, calls };
    };
    const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '<missing>');
    const pkg = '{"name":"p","dependencies":{"a":"1.0.0"}}';

    t.section('when it acts');
    const plain = project('plain', { 'package.json': pkg });
    const outside = fs.realpathSync.native(t.dir('outside'));
    fs.writeFileSync(path.join(outside, 'package.json'), pkg);
    for (const [label, cwd, args, env] of [
      ['outside a mapped folder', outside, ['install'], {}],
      ['bun run', plain, ['run', 'build'], {}],
      ['--no-save', plain, ['install', '--no-save'], {}],
      ['--frozen-lockfile', plain, ['install', '--frozen-lockfile'], {}],
      ['--lockfile-only', plain, ['install', '--lockfile-only'], {}],
      ['a global install', plain, ['add', '-g', 'x'], {}],
      ['AGENT_BUN_SHIM=0', plain, ['install'], { AGENT_BUN_SHIM: '0' }],
    ] as const) {
      const r = await run(cwd, [...args], env);
      t.equal(r.calls, [cwd + '|' + args.join(' ')], label + ': the real bun runs as asked, in place');
    }

    t.section('install in a mapped folder');
    const ok = await run(plain, ['add', 'zod', '--production']);
    t.equal(ok.status, 0, 'exit code 0');
    t.equal(ok.calls.length, 2, 'two runs: the mirror, then the install in place');
    t.includes(ok.calls[0]!, base, 'the first run is in the mirror');
    t.includes(
      ok.calls[0]!,
      '|add zod --production --lockfile-only',
      'with the verb, its arguments and --lockfile-only',
    );
    t.equal(
      ok.calls[1],
      plain + '|install --frozen-lockfile --production',
      'then a frozen install in place, with kept flags',
    );
    t.equal(read(path.join(plain, 'bun.lock')), 'locked\n', 'bun.lock is copied back');
    t.includes(read(path.join(plain, 'package.json')), '"fake":1', 'the changed package.json is copied back');

    t.section('what the mirror holds');
    const full = project('full', {
      'package.json':
        '{"name":"w","workspaces":["packages/*","apps/**"],"dependencies":{"a":"1.0.0","m":"workspace:*"}}',
      'bun.lock': 'old',
      'bunfig.toml': '[install]',
      '.npmrc': 'x=1',
      'patches/a@1.patch': 'patch',
      'src/index.ts': 'code',
      'node_modules/dep/package.json': '{}',
      'packages/one/package.json': '{"name":"one","dependencies":{"two":"workspace:*"}}',
      'packages/one/src/x.ts': 'code',
      'packages/two/package.json': '{"name":"two"}',
      'packages/no-package/readme.md': 'x',
      'apps/web/site/package.json': '{"name":"site"}',
      'apps/web/site/deep/er/er/package.json': '{"name":"toodeep"}',
    });
    const mirrored = await run(full, ['install'], { FAKE_BUN_EXIT: '0' });
    t.equal(mirrored.status, 0, 'the workspace install succeeds');
    const mirrorDir = mirrored.calls[0]!.split('|')[0]!;
    const held: string[] = [];
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else held.push(path.relative(mirrorDir, p).replace(/\\/g, '/'));
      }
    };
    walk(mirrorDir);
    t.equal(
      held.sort(),
      [
        '.npmrc',
        'apps/web/site/package.json',
        'bun.lock',
        'bunfig.toml',
        'package.json',
        'packages/one/package.json',
        'packages/two/package.json',
        'patches/a@1.patch',
      ],
      'package.json files of the members within 3 levels, the lockfile, bunfig, .npmrc and patches; no sources, no node_modules',
    );

    t.section('a dependency the mirror cannot resolve');
    for (const [label, dep, expectFallback] of [
      ['file: outside', '"x":"file:../elsewhere"', true],
      ['link: outside', '"x":"link:../elsewhere"', true],
      ['a relative path', '"x":"../elsewhere"', true],
      ['workspace:', '"x":"workspace:*"', false],
    ] as const) {
      const dir = project('dep-' + label.replace(/\W/g, ''), {
        'package.json': '{"name":"d","dependencies":{' + dep + '}}',
      });
      const r = await run(dir, ['install']);
      if (expectFallback) t.equal(r.calls, [dir + '|install --no-save'], label + ': --no-save in place, no mirror');
      else t.equal(r.calls.length, 2, label + ': resolved in the mirror');
      if (expectFallback) t.includes(r.err, 'bun.lock is not updated', label + ': says the lockfile was not updated');
    }

    t.section('a failed resolve');
    const bad = project('bad', { 'package.json': pkg, 'bun.lock': 'old' });
    const failedRun = await run(bad, ['install'], { FAKE_BUN_EXIT: '7' });
    t.equal(failedRun.status, 7, "the real bun's exit code is the shim's");
    t.equal(failedRun.calls.length, 1, 'no install in place after it');
    t.equal(read(path.join(bad, 'bun.lock')), 'old', 'the lockfile is untouched');
    t.equal(read(path.join(bad, 'package.json')), pkg, 'package.json is untouched');
  },
};
