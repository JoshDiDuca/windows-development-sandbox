// Builds the repaired MSYS runtimes in sandbox/git-runtime (what they are and why: NOTICE.md there):
//   node scripts/build-git-runtime.mjs <work folder> [runtime, e.g. 3.6.10]
//
// Everything happens in the work folder: an MSYS2 is unpacked there, not installed. It must be on a local disk with
// 12 GB free, and the build takes about 15 minutes per runtime. The compiler packages are the ones Git's own
// SDK had for that runtime (git-for-windows/git-sdk-64, var/lib/pacman/local), checked by SHA-256, and the only date in
// the DLL is the commit's: a build in another folder differs in the linker's build ID and the file's checksum alone.
// To check a DLL, build it and compare; commit a new one only after a change.
// After a change of repair.patch: build every runtime again. The old SHA-256 of the DLL stays in repairs.json, behind
// the new one: that is how a sandbox knows the file it put there itself.
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const folder = path.join(scripts, '..', 'sandbox', 'git-runtime');
const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const [workArgument, only] = process.argv.slice(2);
if (!workArgument) {
  console.error('Usage: node scripts/build-git-runtime.mjs <work folder on a local disk> [runtime]');
  process.exit(1);
}
const work = path.resolve(workArgument);

const MSYS2 = {
  url: 'https://github.com/msys2/msys2-installer/releases/download/2026-12-16/msys2-base-x86_64-20261216.tar.xz',
  sha256: '4fc0648206189b7a97146dcd52ab305e26f64475910d7933f2e905d3d5c2b702',
};
const COMMON = {
  'binutils-2.47-1': 'b7ddaca6e8b63774cdb1f5ac2720963cd76f8f62ca7e2667b1b0f008ed7ecba2',
  'gmp-6.3.0-2': 'f84536138e618d47a1df2da83916cfebbd449f159ffad52f994a71060a41cf34',
  'isl-0.28-1': '20c8d3a623fe948c9175b236236ae31b09e77e66dc514f8467d35e81a8514f95',
  'mpc-1.4.1-1': '0f5073ec2e8be265854ee3c7cb1079b5e8e02264d53e659d8414988c6c182f16',
  'mpfr-4.2.2-1': '8f1b6c17c53e00494a488e03dfdf8fc742027ed03a5bd7b1b3a6a33f595a7498',
  'msys2-w32api-headers-14.0.0.r0.g9b3dd0125-1': 'fcadf735fb214d33c64e145f82490c8693aeb6cb6a20ee8479e9f408aa832613',
  'msys2-w32api-runtime-14.0.0.r0.g9b3dd0125-1': 'a9c5c922f5191f7e73333ea2d5392811282387986b9cb7f94a7c9156f717d4b3',
};
/** The compiler of Git's SDK when it built each runtime. */
const COMPILERS = {
  '3.6.10': {
    'gcc-15.3.0-1': 'f8e7e4bf21bb8f690058384fd6ee27bb3567edad49077e691d1f12f0a42119f1',
    'gcc-libs-15.3.0-1': '0d99a122c453c05ae21ba3dcea910f2e0d93d38ae067c677a112a315b0f3cec5',
  },
  '3.6.12': {
    'gcc-16.2.0-1': '5a6a7a9bbfdb6ee9505cb3ca185f3d8eea328c05c0f49c354be70b416374c05c',
    'gcc-libs-16.2.0-1': '50e1bbbb1b4186ba1ed8c08cdbb5c0a8c2343e4b5747bace24273e26fb148471',
  },
};

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const posix = (file) => '/' + file[0].toLowerCase() + file.slice(2).replaceAll('\\', '/');

/**
 * What our build says its commit is (uname -r shows the first eight characters). A runtime hands its memory to a child
 * with the same mark, and that works only between identical DLLs: with Git's own commit in it, a bash of another Git
 * copy could not start the programs of the repaired one. Its own mark makes them strangers, as two Git versions are.
 */
const markOf = (commit, patchHash) =>
  crypto
    .createHash('sha256')
    .update(commit + ' ' + patchHash)
    .digest('hex')
    .slice(0, 40);

async function download(url, expected) {
  const file = path.join(work, 'downloads', path.basename(new URL(url).pathname));
  if (!fs.existsSync(file) || sha256(file) !== expected) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(url + ': HTTP ' + response.status);
    fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  }
  if (sha256(file) !== expected) throw new Error(file + ' does not have the expected SHA-256');
  return file;
}

function git(cwd, ...args) {
  // schannel: Windows' own certificates, so it works with every copy of Git.
  return execFileSync('git', ['-c', 'http.sslBackend=schannel', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

fs.mkdirSync(path.join(work, 'downloads'), { recursive: true });
os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); // everything started below inherits it
const msys = path.join(work, 'msys64');
if (!fs.existsSync(path.join(msys, 'usr', 'bin', 'bash.exe')))
  execFileSync(path.join(system32, 'tar.exe'), ['-xf', await download(MSYS2.url, MSYS2.sha256), '-C', work]);

const manifest = path.join(folder, 'repairs.json');
const content = JSON.parse(fs.readFileSync(manifest, 'utf8'));
const patch = path.join(folder, 'repair.patch');
for (const repair of content.repairs.filter((r) => !only || r.runtime === only)) {
  const compiler = COMPILERS[repair.runtime];
  if (!compiler) throw new Error('No compiler is named for runtime ' + repair.runtime);
  const packages = [];
  for (const [name, hash] of Object.entries({ ...COMMON, ...compiler }))
    packages.push(await download('https://repo.msys2.org/msys/x86_64/' + name + '-x86_64.pkg.tar.zst', hash));

  const source = path.join(work, 'source-' + repair.runtime);
  const build = path.join(work, 'build-' + repair.runtime);
  for (const old of [source, build]) fs.rmSync(old, { recursive: true, force: true });
  for (const made of [source, build, path.join(work, 'tmp')]) fs.mkdirSync(made, { recursive: true });
  git(source, 'init', '-q');
  git(source, 'config', 'core.autocrlf', 'false');
  git(source, 'config', 'core.symlinks', 'false');
  git(source, 'fetch', '-q', '--depth', '1', content.source, repair.commit);
  git(source, '-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD');

  const out = path.join(work, repair.file);
  const log = path.join(work, 'build-' + repair.runtime + '.log');
  const output = fs.openSync(log, 'w');
  console.log('Building ' + repair.runtime + ', output in ' + log + ' ...');
  const done = spawnSync(
    path.join(msys, 'usr', 'bin', 'bash.exe'),
    ['-l', posix(path.join(scripts, 'build-git-runtime.sh'))],
    {
      cwd: work,
      windowsHide: true,
      stdio: ['ignore', output, output],
      timeout: 60 * 60_000,
      env: {
        SystemRoot: process.env.SystemRoot,
        SystemDrive: process.env.SystemDrive,
        ComSpec: path.join(system32, 'cmd.exe'),
        PATH: system32,
        TEMP: path.join(work, 'tmp'),
        TMP: path.join(work, 'tmp'),
        USERNAME: process.env.USERNAME,
        MSYSTEM: 'MSYS',
        MSYS: 'nowincmdln',
        MSYS2_PATH_TYPE: 'minimal',
        CHERE_INVOKING: '1',
        RELEASE: repair.runtime,
        MARK: markOf(repair.commit, sha256(patch)),
        SOURCE: posix(source),
        BUILD: posix(build),
        PATCH: posix(patch),
        OUT: posix(out),
        PACKAGES: packages.map(posix).join('\n'),
        SOURCE_DATE_EPOCH: git(source, 'log', '-1', '--format=%ct'),
      },
    },
  );
  fs.closeSync(output);
  if (done.status !== 0) throw new Error('The build of ' + repair.runtime + ' failed: see ' + log);

  fs.copyFileSync(out, path.join(folder, repair.file));
  const built = sha256(out);
  repair.repaired = [built, ...repair.repaired.filter((hash) => hash !== built)];
  content.patch = sha256(patch);
  fs.writeFileSync(manifest, JSON.stringify(content, null, 2) + '\n');
  console.log(repair.file + ': ' + fs.statSync(out).size + ' bytes, ' + built);
}
