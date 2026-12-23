// The repaired MSYS runtime (sandbox/git-runtime): the files are the ones repairs.json and the patch describe, and in a
// new copy of Git only a DLL we know is replaced, with Git's own as the way back.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GitRuntimeRepairsSchema, repairGitRuntime, restoreGitRuntime } from '../guest/toolchains/tools/git-runtime.js';
import type { Suite } from './support/suite.js';

const sha256 = (content: string | Buffer): string => crypto.createHash('sha256').update(content).digest('hex');

export const gitRuntimeSuite: Suite = {
  name: 'git-runtime',
  title: 'Git Bash runtime: the repaired build goes into the Git it was made for, and nowhere else',
  covers: ['sandbox/git-runtime/', 'scripts/build-git-runtime.mjs', 'scripts/build-git-runtime.sh'],
  run: async (t) => {
    t.section('the files');
    const real = path.join(t.packageRoot, 'sandbox', 'git-runtime');
    const manifest = GitRuntimeRepairsSchema.parse(
      JSON.parse(fs.readFileSync(path.join(real, 'repairs.json'), 'utf8')),
    );
    t.equal(
      sha256(fs.readFileSync(path.join(real, 'repair.patch'))),
      manifest.patch,
      'built with this repair.patch (node scripts/build-git-runtime.mjs)',
    );
    const notice = fs.readFileSync(path.join(real, 'NOTICE.md'), 'utf8');
    for (const repair of manifest.repairs) {
      const content = fs.readFileSync(path.join(real, repair.file));
      t.equal(sha256(content), repair.repaired, repair.file + ' is the build repairs.json names');
      t.check(
        content.includes(sha256(repair.commit + ' ' + manifest.patch).slice(0, 8)) &&
          !content.includes(repair.commit.slice(0, 8)),
        repair.file + " has a mark of its own: with Git's, a bash of another Git copy cannot start its programs",
      );
      t.includes(
        notice,
        manifest.source + '/archive/' + repair.commit,
        repair.file + ': the notice says where its source is',
      );
    }
    const shipped = JSON.parse(fs.readFileSync(path.join(t.packageRoot, 'package.json'), 'utf8')) as {
      files: string[];
    };
    t.check(
      ['mjs', 'sh'].every((end) => shipped.files.includes('scripts/build-git-runtime.' + end)),
      'the package has the build scripts: the licence wants them to go with the DLLs',
    );

    t.section('in a new copy of Git');
    const folder = t.dir('git-runtime', 'repairs');
    const describe = (repaired: string): string =>
      t.write(
        path.join(folder, 'repairs.json'),
        JSON.stringify({
          source: 's',
          patch: sha256('p'),
          repairs: [{ git: '2', runtime: '3.6.10', commit: 'c', shipped: sha256('shipped'), file: 'a.dll', repaired }],
        }),
      );
    t.write(path.join(folder, 'a.dll'), 'repaired');
    describe(sha256('repaired'));
    const bin = (name: string): string => path.join(t.dir('git-runtime', name), 'usr', 'bin');
    const make = (name: string, dll: string): string => {
      t.write(path.join(bin(name), 'msys-2.0.dll'), dll);
      return path.join(bin(name), '..', '..');
    };
    /** Every file of its usr\bin with what is in it. */
    const holds = (name: string): Record<string, string> =>
      Object.fromEntries(fs.readdirSync(bin(name)).map((f) => [f, fs.readFileSync(path.join(bin(name), f), 'utf8')]));

    const git = make('known', 'shipped');
    t.equal(
      [await repairGitRuntime(folder, git), holds('known')],
      ['3.6.10', { 'msys-2.0.dll': 'repaired', 'msys-2.0.dll.shipped': 'shipped' }],
      'the runtime we know is replaced',
    );
    await restoreGitRuntime(git);
    t.equal(
      holds('known'),
      { 'msys-2.0.dll': 'shipped', 'msys-2.0.dll.repaired': 'repaired' },
      "Git's own comes back when the repaired one does not start",
    );
    const taken = make('taken', 'shipped');
    await repairGitRuntime(folder, taken);
    fs.rmSync(path.join(bin('taken'), 'msys-2.0.dll'));
    await restoreGitRuntime(taken);
    t.equal(holds('taken'), { 'msys-2.0.dll': 'shipped' }, 'also when a virus scanner took the repaired one away');
    t.equal(
      [await repairGitRuntime(folder, make('other', 'other')), holds('other')],
      [null, { 'msys-2.0.dll': 'other' }],
      'a runtime we do not know is never touched',
    );
    describe(sha256('something else'));
    const refused = await repairGitRuntime(folder, make('damaged', 'shipped')).then(
      () => false,
      () => true,
    );
    t.check(refused && holds('damaged')['msys-2.0.dll'] === 'shipped', "a damaged repair leaves Git's own in place");
  },
};
