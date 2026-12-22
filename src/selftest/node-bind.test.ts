// The node package-manager shim (sandbox/csharp/NodePmShim.cs) and BuildDisk.exe's bind-local refusals. The real C# is
// compiled and run in front of a fake npm and a fake BuildDisk that record how they were called. Critical logic only:
// which projects get a bound node_modules, that every other verb passes straight through, the bounded walk and the
// bounded read. BfSetupFilter itself runs only in acceptance.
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
    'sandbox/csharp/WorkspaceMembers.cs',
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
      await compile([csharp('NodePmShim.cs'), csharp('WorkspaceMembers.cs')], path.join(bin, 'npm.exe')),
      await compile([csharp('NodePmShim.cs'), csharp('WorkspaceMembers.cs')], path.join(bin, 'pnpm.exe')),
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
    const run = async (cwd: string, args: string[], env: Record<string, string> = {}, exe = 'npm.exe') => {
      fs.rmSync(log, { force: true });
      const r = await runProcess(path.join(bin, exe), args, {
        cwd,
        env: {
          ...process.env,
          AGENT_REAL_NPM: path.join(bin, 'fake-npm.exe'),
          AGENT_REAL_PNPM: path.join(bin, 'fake-npm.exe'),
          AGENT_BUILD_DISK_EXE: path.join(bin, 'fake-bd.exe'),
          AGENT_MAPPED_ROOTS: mappedRoot,
          FAKE_PM_LOG: log,
          ...env,
        },
      });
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
