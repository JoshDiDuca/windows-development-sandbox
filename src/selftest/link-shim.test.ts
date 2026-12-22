// The MSVC link shim (sandbox/csharp/LinkShim.cs): the real C# is compiled and run in front of a fake link.real.exe
// that records its arguments. Critical logic only: which outputs count as mapped, response files, the copy back, and
// that exit codes and untouched arguments pass through. Then the installer on fake MSVC trees: what every boot does.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { installShim, shimSummary, type ShimSource } from '../guest/toolchains/native/link-shim-install.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';
import { runProcess } from './support/spawn.js';

const windows = process.env.WINDIR ?? 'C:\\Windows';
const system32 = path.join(windows, 'System32');
const CSC = path.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

export const linkShimSuite: Suite = {
  name: 'link-shim',
  title: 'MSVC link shim: outputs on mapped folders are linked locally and copied back',
  live: true,
  covers: ['sandbox/csharp/LinkShim.cs', 'src/selftest/fixtures/link-shim/'],
  run: async (t) => {
    const bin = t.dir('bin');
    const compile = async (source: string, out: string, options: string[] = []): Promise<string> => {
      const args = ['/nologo', '/optimize', ...options, '/out:' + out, path.join(t.packageRoot, source)];
      const r = await runProcess(CSC, args);
      return r.status === 0 ? '' : r.out + r.err;
    };
    t.section('build');
    const failed = [
      await compile('sandbox/csharp/LinkShim.cs', path.join(bin, 'link.exe'), ['/platform:x64']),
      await compile('src/selftest/fixtures/link-shim/FakeLink.cs', path.join(bin, 'link.real.exe')),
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

    await run(mapped, ['/LIB', '/OUT:out\\a.lib', 'a.obj'], mappedEnv);
    t.excludes(recorded(), 'PDBALTPATH', 'link.exe /LIB is not given an option only the linker knows');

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
    t.equal(read(path.join(spaced, 'b.exp')), 'exp', 'the .exp the linker adds beside it is copied back');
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

    t.section('a damaged or impossible copy');
    const zeros = under('zeros');
    const zeroRun = await run(zeros, ['/OUT:z.exe', 'z.obj'], { ...mappedEnv, FAKE_LINK_ZEROS: '1' });
    t.equal(zeroRun.status, 1, 'an output that is all zeros fails the link');
    t.includes(zeroRun.err, 'all zeros', 'the message says so');
    t.equal(read(path.join(zeros, 'z.exe')), '<missing>', 'the damaged file does not stay');
    fs.writeFileSync(path.join(zeros, 'blocked'), 'a file where the output folder should be');
    const blocked = await run(zeros, ['/OUT:blocked\\y.exe', 'y.obj'], mappedEnv);
    t.equal(blocked.status, 1, 'an output that cannot be copied back fails the link');
    t.includes(blocked.err, 'could not copy', 'the message names the copy');
    const unplanned = await run(zeros, ['/OUT:a|b.exe', 'y.obj'], mappedEnv);
    t.equal(unplanned.status, 1, 'a link the shim cannot plan fails instead of running onto the mapped folder');

    t.section('under Unreal Build Accelerator');
    // UbaDetours.dll in the process is what counts; UBA knows the linker by the name link.exe only.
    const uba = t.dir('uba');
    fs.mkdirSync(path.join(uba, 'sandbox-real'));
    fs.copyFileSync(path.join(bin, 'link.exe'), path.join(uba, 'link.exe'));
    fs.copyFileSync(path.join(bin, 'link.real.exe'), path.join(uba, 'link.real.exe'));
    fs.copyFileSync(path.join(bin, 'link.real.exe'), path.join(uba, 'sandbox-real', 'link.exe'));
    fs.copyFileSync(path.join(system32, 'version.dll'), path.join(uba, 'UbaDetours.dll'));
    const fakeUba = await compile('src/selftest/fixtures/link-shim/FakeUba.cs', path.join(uba, 'FakeUba.dll'), [
      '/target:library',
    ]);
    t.equal(fakeUba, '', 'the fake UBA compiles');
    fs.writeFileSync(
      path.join(uba, 'link.exe.config'),
      '<configuration><runtime><appDomainManagerType value="FakeUba"/><appDomainManagerAssembly value="FakeUba, ' +
        'Version=0.0.0.0, Culture=neutral, PublicKeyToken=null"/></runtime></configuration>',
    );
    const ubaOut = under('uba-out');
    const viaUba = await runProcess(path.join(uba, 'link.exe'), ['/OUT:f.exe', 'f.obj'], {
      cwd: ubaOut,
      env: { ...process.env, AGENT_LINK_SHIM_BASE: base, FAKE_LINK_EXIT: '5', ...mappedEnv },
    });
    t.equal(viaUba.status, 5, 'the exit code passes through ' + viaUba.err);
    t.includes(read(path.join(uba, 'sandbox-real', 'args.txt')), '--raw--', 'the real tool named link.exe ran');
    t.includes(
      read(path.join(uba, 'sandbox-real', 'args.txt')).split('--raw--')[1] ?? '',
      '/OUT:f.exe',
      'with the arguments unchanged: UBA writes the outputs itself',
    );
    t.equal(read(path.join(uba, 'args.txt')), '<missing>', 'link.real.exe, which UBA has no rules for, did not run');

    t.section('turned off');
    const off = under('off');
    const offRun = await run(off, ['/OUT:e.exe'], { ...mappedEnv, AGENT_LINK_SHIM: '0' });
    t.equal(offRun.status, 0, 'exit code 0');
    t.includes(recorded().split('--raw--')[1]!, '/OUT:e.exe', 'AGENT_LINK_SHIM=0 passes the arguments through');

    await installChecks(t, bin);
  },
};

/** The installer on fake trees. Windows' own programs stand in for Microsoft's tools: they are native programs too. */
async function installChecks(t: Harness, bin: string): Promise<void> {
  const REAL = path.join(system32, 'where.exe');
  const UPDATED = path.join(system32, 'whoami.exe');
  const REAL_LIB = path.join(system32, 'hostname.exe');
  const newShim = path.join(bin, 'link.exe');
  // The 1.42.2 shim was the same program built as AnyCPU; any .NET program built that way stands in for it.
  const oldShim = path.join(bin, 'link.real.exe');
  const same = (a: string, b: string): boolean =>
    fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
  const folder = (root: string, version = '14.44.1', host = 'Hostx64'): string =>
    path.join(root, 'VC', 'Tools', 'MSVC', version, 'bin', host, 'x64');
  const addFresh = (dir: string): void => {
    fs.mkdirSync(path.join(dir, '1033'), { recursive: true });
    fs.copyFileSync(REAL, path.join(dir, 'link.exe'));
    fs.copyFileSync(REAL_LIB, path.join(dir, 'lib.exe'));
    for (const name of ['mspdbcore.dll', 'c2.dll', 'c1xx.dll', 'cvtres.exe', 'cl.exe', '1033/linkui.dll'])
      fs.writeFileSync(path.join(dir, name), name);
  };
  /** What 1.42.2 leaves in the kept Visual Studio. */
  const addOld = (dir: string): void => {
    addFresh(dir);
    fs.renameSync(path.join(dir, 'link.exe'), path.join(dir, 'link.real.exe'));
    fs.renameSync(path.join(dir, 'lib.exe'), path.join(dir, 'lib.real.exe'));
    for (const name of ['link.exe', 'lib.exe']) fs.copyFileSync(oldShim, path.join(dir, name));
    fs.writeFileSync(path.join(dir, 'link.shim.json'), JSON.stringify({ shimHash: 'a', realHash: 'b' }));
  };
  let builds = 0;
  const warnings: string[] = [];
  const good: ShimSource = {
    source: 'v2',
    build: () => {
      builds++;
      return Promise.resolve(newShim);
    },
    warn: (m) => warnings.push(m),
  };
  const broken: ShimSource = { ...good, source: 'v3', build: () => Promise.reject(new Error('csc failed')) };
  const complete = (dir: string, link = REAL): string[] => {
    const wrong: string[] = [];
    const expect = (name: string, from: string): void => {
      if (!same(path.join(dir, name), from)) wrong.push(name);
    };
    expect('link.exe', newShim);
    expect('lib.exe', newShim);
    expect('link.real.exe', link);
    expect('lib.real.exe', REAL_LIB);
    expect('sandbox-real/link.exe', link);
    expect('sandbox-real/lib.exe', REAL_LIB);
    for (const name of ['mspdbcore.dll', 'c2.dll', 'cvtres.exe', '1033/linkui.dll'])
      expect('sandbox-real/' + name, path.join(dir, name));
    return wrong;
  };

  t.section('install: a fresh Visual Studio or portable MSVC');
  const fresh = t.dir('fresh');
  addFresh(folder(fresh));
  addFresh(folder(fresh, '14.44.1', 'Hostx86'));
  t.equal(await installShim(fresh, good), 'installed', 'the shim goes in');
  t.equal(complete(folder(fresh)), [], 'the shim, the real tools and their DLLs are in place');
  t.check(!fs.existsSync(path.join(folder(fresh), 'sandbox-real', 'c1xx.dll')), 'compiler-only files are not copied');
  t.check(same(path.join(folder(fresh, '14.44.1', 'Hostx86'), 'link.exe'), newShim), 'the 32-bit host gets it too');
  t.equal(builds, 1, 'one build for all folders');

  t.section('install: the next boot');
  const stamp = path.join(folder(fresh), 'link.shim.json');
  const written = fs.statSync(stamp).mtimeMs;
  t.equal(await installShim(fresh, good), 'current', 'nothing to do');
  t.equal(builds, 1, 'the shim is not built again');
  t.equal(fs.statSync(stamp).mtimeMs, written, 'nothing is written');
  fs.rmSync(path.join(folder(fresh), 'sandbox-real', 'mspdbcore.dll'));
  t.equal(await installShim(fresh, good), 'installed', 'a lost DLL is put back');
  t.equal(complete(folder(fresh)), [], 'and the folder is whole again');

  t.section('install: a new MSVC version and a Visual Studio update');
  addFresh(folder(fresh, '14.45.2'));
  t.equal(await installShim(fresh, good), 'installed', 'a later version folder gets the shim');
  t.equal(complete(folder(fresh, '14.45.2')), [], 'completely');
  fs.copyFileSync(UPDATED, path.join(folder(fresh), 'link.exe'));
  t.equal(await installShim(fresh, good), 'installed', 'a real link.exe put back by an update is noticed');
  t.equal(complete(folder(fresh), UPDATED), [], 'it becomes the real tool in both places');

  t.section('install: over the 1.42.2 shim');
  const old = t.dir('old');
  addOld(folder(old));
  t.equal(await installShim(old, good), 'installed', 'the old shim is replaced');
  t.equal(complete(folder(old)), [], 'and never taken for the real linker');
  fs.writeFileSync(path.join(folder(old), 'link.exe'), Buffer.alloc(16384));
  t.equal(await installShim(old, good), 'installed', 'a link.exe full of zeros (a crash) is replaced');
  t.equal(complete(folder(old)), [], 'and never taken for the real linker either');

  t.section('install: the shim cannot be built');
  t.equal(await installShim(old, broken), 'older', 'a shim that works stays');
  t.equal(complete(folder(old)), [], 'untouched');
  const oldBroken = t.dir('old-broken');
  addOld(folder(oldBroken));
  t.equal(await installShim(oldBroken, broken), 'removed', 'the 1.42.2 shim does not stay');
  t.check(same(path.join(folder(oldBroken), 'link.exe'), REAL), "link.exe is Microsoft's own again");
  t.check(same(path.join(folder(oldBroken), 'lib.exe'), REAL_LIB), "lib.exe is Microsoft's own again");
  t.includes(shimSummary('removed') ?? '', 'WARNING', 'the boot summary warns');
  t.check(
    warnings.some((w) => w.includes('csc failed')),
    'the boot log has the reason',
  );
  t.equal(await installShim(oldBroken, good), 'installed', 'the next boot that can build it repairs the folder');
  t.equal(complete(folder(oldBroken)), [], 'completely');
  const anyCpu = t.dir('any-cpu');
  addFresh(folder(anyCpu));
  const wrongBuild = { ...good, build: () => Promise.resolve(oldShim) };
  t.equal(await installShim(anyCpu, wrongBuild), 'removed', 'a shim that is not a 64-bit program is refused');
  t.check(same(path.join(folder(anyCpu), 'link.exe'), REAL), 'and the real linker stays');

  t.section('install: while a link runs');
  const busy = t.dir('busy');
  addFresh(folder(busy));
  const waiting = path.join(system32, 'more.com'); // waits for its input until it is closed
  fs.copyFileSync(waiting, path.join(folder(busy), 'link.exe'));
  const running = spawn(path.join(folder(busy), 'link.exe'), [], {
    stdio: ['pipe', 'ignore', 'ignore'],
    windowsHide: true,
  });
  const ended = new Promise<void>((resolve) => running.once('close', () => resolve()));
  t.equal(await installShim(busy, good), 'failed', 'a linker in use is not swapped');
  t.check(same(path.join(folder(busy), 'link.exe'), waiting), 'it is still whole');
  t.check(!fs.existsSync(path.join(folder(busy), 'link.exe.new')), 'no half swap is left');
  running.stdin.end();
  await ended;
  t.equal(await installShim(busy, good), 'installed', 'the next boot swaps it');
  t.equal(complete(folder(busy), waiting), [], 'completely');
}
