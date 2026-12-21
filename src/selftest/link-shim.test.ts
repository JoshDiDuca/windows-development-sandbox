// The MSVC link shim (sandbox/csharp/LinkShim.cs): the real C# is compiled and run in front of a fake link.real.exe
// that records its arguments. Critical logic only: which outputs count as mapped, response files, the copy back, and
// that exit codes and untouched arguments pass through.
import fs from 'node:fs';
import path from 'node:path';
import type { Suite } from './support/suite.js';
import { runProcess } from './support/spawn.js';

const CSC = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

export const linkShimSuite: Suite = {
  name: 'link-shim',
  title: 'MSVC link shim: outputs on mapped folders are linked locally and copied back',
  live: true,
  covers: ['sandbox/csharp/LinkShim.cs', 'src/selftest/fixtures/link-shim/'],
  run: async (t) => {
    const bin = t.dir('bin');
    const compile = async (source: string, out: string): Promise<string> => {
      const r = await runProcess(CSC, ['/nologo', '/optimize', '/out:' + out, source]);
      return r.status === 0 ? '' : r.out + r.err;
    };
    t.section('build');
    const failed = [
      await compile(path.join(t.packageRoot, 'sandbox', 'csharp', 'LinkShim.cs'), path.join(bin, 'link.exe')),
      await compile(
        path.join(t.packageRoot, 'src', 'selftest', 'fixtures', 'link-shim', 'FakeLink.cs'),
        path.join(bin, 'link.real.exe'),
      ),
    ].filter(Boolean);
    t.check(!failed.length, 'LinkShim.cs and the fake linker compile', failed.join('\n'));
    if (failed.length) return;

    const base = fs.realpathSync.native(t.dir('base'));
    const run = (cwd: string, args: string[], env: Record<string, string> = {}) =>
      runProcess(path.join(bin, 'link.exe'), args, {
        cwd,
        env: { ...process.env, AGENT_LINK_SHIM_BASE: base, FAKE_LINK_EXIT: '0', ...env },
      });
    const recorded = (): string => fs.readFileSync(path.join(bin, 'args.txt'), 'utf8');
    const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '<missing>');

    t.section('an output on a mapped folder');
    // The temp folder may be spelled with 8.3 names; Windows reports the working folder with the long ones.
    const mappedRoot = fs.realpathSync.native(t.dir('mapped root'));
    const mappedEnv = { AGENT_MAPPED_ROOTS: mappedRoot };
    const under = (name: string): string => fs.realpathSync.native(t.dir('mapped root', name));
    const mapped = under('proj');
    fs.mkdirSync(path.join(mapped, 'out'));
    const first = await run(mapped, ['/nologo', '-OUT:out\\a.exe', '/pdb:out\\a.pdb', 'a.obj'], mappedEnv);
    // The fake writes into whatever folder it is told: the shim must have made the local one.
    t.equal(first.status, 0, 'exit code 0');
    t.includes(first.out, 'fake link ran', 'the linker output is passed through');
    t.includes(first.err, 'fake link warning', 'the linker error output is passed through');
    t.equal(read(path.join(mapped, 'out', 'a.exe')), 'linked OUT', 'the exe is copied back');
    t.equal(read(path.join(mapped, 'out', 'a.pdb')), 'linked PDB', 'the named pdb is copied back');
    t.equal(read(path.join(mapped, 'out', 'a.ilk')), 'ilk', 'the .ilk beside /OUT is copied back');
    const args = recorded().split('--raw--')[0]!;
    t.excludes(
      args.replace(/^\/PDBALTPATH:.*$/m, ''),
      mappedRoot,
      'the linker was told local paths only (but for the recorded pdb path)',
    );
    t.includes(args, base, 'the local folder is under the shim base');
    t.includes(args, '/PDBALTPATH:' + path.join(mapped, 'out', 'a.pdb'), 'the program records the real pdb path');
    t.check(
      fs.readdirSync(path.join(mapped, 'out')).every((n) => !n.includes('.shim')),
      'no temp copies are left',
    );

    t.section('a UTF-16 response file');
    const spaced = under('my project');
    const rsp = path.join(spaced, 'link.rsp');
    fs.writeFileSync(
      rsp,
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(
          '/NOLOGO\r\n"/OUT:' +
            path.join(spaced, 'b.dll') +
            '"\r\n"/IMPLIB:' +
            path.join(spaced, 'b.lib') +
            '"\r\nb.obj\r\n',
          'utf16le',
        ),
      ]),
    );
    const viaRsp = await run(spaced, ['@link.rsp'], mappedEnv);
    t.equal(viaRsp.status, 0, 'exit code 0');
    t.equal(read(path.join(spaced, 'b.dll')), 'linked OUT', 'the dll named in the response file is copied back');
    t.equal(read(path.join(spaced, 'b.lib')), 'linked IMPLIB', 'the import library is copied back');
    t.includes(recorded(), '/NOLOGO', 'the other lines of the response file arrive');
    t.excludes(recorded(), path.join(spaced, 'b.dll'), 'the rewritten response file names the local output');
    t.includes(fs.readFileSync(rsp, 'utf8').replace(/\0/g, ''), 'b.dll', 'the original response file is left alone');

    t.section('nothing on a mapped folder');
    const plain = t.dir('plain');
    const before = fs.readdirSync(base).length;
    const raw = ['/NOLOGO', '/OUT:' + path.join(plain, 'c exe.exe'), 'c.obj'];
    const through = await run(plain, raw, {});
    t.equal(through.status, 0, 'exit code 0');
    t.equal(read(path.join(plain, 'c exe.exe')), 'linked OUT', 'the linker wrote the output itself');
    t.includes(
      recorded().split('--raw--')[1]!,
      '"/OUT:' + path.join(plain, 'c exe.exe') + '"',
      'the command line is unchanged',
    );
    t.equal(fs.readdirSync(base).length, before, 'no local folder was made');

    t.section('a failed link');
    const broken = under('broken');
    const bad = await run(broken, ['/OUT:d.exe', 'd.obj'], { ...mappedEnv, FAKE_LINK_EXIT: '7' });
    t.equal(bad.status, 7, 'the linker exit code is the shim exit code');
    t.equal(read(path.join(broken, 'd.exe')), '<missing>', 'nothing is copied back');

    t.section('called by UnrealBuildTool');
    const fakeUbt = path.join(bin, 'UnrealBuildTool.exe');
    t.check(
      !(await compile(path.join(t.packageRoot, 'src', 'selftest', 'fixtures', 'link-shim', 'FakeParent.cs'), fakeUbt)),
      'the fake UnrealBuildTool compiles',
    );
    const ubt = under('ubt');
    const viaUbt = await runProcess(fakeUbt, [path.join(bin, 'link.exe'), '/OUT:f.exe', 'f.obj'], {
      cwd: ubt,
      env: { ...process.env, AGENT_LINK_SHIM_BASE: base, FAKE_LINK_EXIT: '0', ...mappedEnv },
    });
    t.equal(viaUbt.status, 0, 'exit code 0');
    t.includes(
      recorded().split('--raw--')[1]!,
      '/OUT:f.exe',
      'UnrealBuildTool as the caller: the arguments pass through',
    );
    t.equal(read(path.join(ubt, 'f.exe')), 'linked OUT', 'the linker wrote straight into the mapped folder');

    t.section('called by dotnet');
    const fakeDotnet = path.join(bin, 'dotnet.exe');
    t.check(
      !(await compile(
        path.join(t.packageRoot, 'src', 'selftest', 'fixtures', 'link-shim', 'FakeParent.cs'),
        fakeDotnet,
      )),
      'the fake dotnet compiles',
    );
    const viaDotnetUbt = under('dotnet-ubt');
    await runProcess(fakeDotnet, [path.join(bin, 'link.exe'), '/OUT:g.exe', 'g.obj', '/note:UnrealBuildTool.dll'], {
      cwd: viaDotnetUbt,
      env: { ...process.env, AGENT_LINK_SHIM_BASE: base, FAKE_LINK_EXIT: '0', ...mappedEnv },
    });
    t.excludes(
      recorded().split('--raw--')[0]!,
      base,
      'dotnet running UnrealBuildTool.dll as the caller: the arguments pass through',
    );
    const viaDotnetOther = under('dotnet-other');
    await runProcess(fakeDotnet, [path.join(bin, 'link.exe'), '/OUT:h.exe', 'h.obj'], {
      cwd: viaDotnetOther,
      env: { ...process.env, AGENT_LINK_SHIM_BASE: base, FAKE_LINK_EXIT: '0', ...mappedEnv },
    });
    t.includes(recorded().split('--raw--')[0]!, base, 'dotnet running anything else: the shim is used');

    t.section('turned off');
    const off = under('off');
    const offRun = await run(off, ['/OUT:e.exe'], { ...mappedEnv, AGENT_LINK_SHIM: '0' });
    t.equal(offRun.status, 0, 'exit code 0');
    t.includes(recorded().split('--raw--')[1]!, '/OUT:e.exe', 'AGENT_LINK_SHIM=0 passes the arguments through');
  },
};
