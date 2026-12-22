// The repaired MSYS runtime (sandbox/git-runtime): the files are the ones repairs.json and the patch describe, and only
// a DLL we know is ever replaced, from every state a stopped boot can leave.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GitRuntimeRepairsSchema, installGitRuntime } from '../guest/toolchains/tools/git-runtime.js';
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
    for (const repair of manifest.repairs) {
      if (!repair.file) continue;
      const content = fs.readFileSync(path.join(real, repair.file));
      t.equal(sha256(content), repair.repaired[0], repair.file + ' is the build repairs.json names');
      t.check(
        content.includes(sha256(repair.commit + ' ' + manifest.patch).slice(0, 8)) &&
          !content.includes(repair.commit.slice(0, 8)),
        repair.file + " has a mark of its own: with Git's, a bash of another Git copy cannot start its programs",
      );
    }

    t.section('installing');
    const folder = t.dir('git-runtime', 'repairs');
    const describe = (file: string | undefined, repaired: string[]): void => {
      const repair = { git: '2', runtime: '3.6.10', commit: 'c', shipped: sha256('shipped'), file, repaired };
      t.write(
        path.join(folder, 'repairs.json'),
        JSON.stringify({ source: 's', patch: sha256('p'), repairs: [repair] }),
      );
    };
    t.write(path.join(folder, 'good.dll'), 'repaired');
    let count = 0;
    /** A Git whose usr\bin holds these files, by what follows msys-2.0.dll in their name. */
    const run = async (
      files: Record<string, string>,
      inUse = false,
    ): Promise<{ state: string; dll: string | null; names: string }> => {
      const gitRoot = t.dir('git-runtime', 'git-' + count++);
      const dll = path.join(gitRoot, 'usr', 'bin', 'msys-2.0.dll');
      for (const [suffix, text] of Object.entries(files)) t.write(dll + suffix, text);
      const state = await installGitRuntime({ folder, gitRoot, inUse }).then(
        (r) => r.state,
        () => 'failed',
      );
      return {
        state,
        dll: fs.existsSync(dll) ? fs.readFileSync(dll, 'utf8') : null,
        names: fs
          .readdirSync(path.dirname(dll))
          .map((name) => name.slice('msys-2.0.dll'.length))
          .sort()
          .join(' ')
          .trim(),
      };
    };
    const now = [sha256('repaired'), sha256('repaired before')];
    describe('good.dll', now);
    const done = { state: 'repaired', dll: 'repaired', names: '.shipped' };
    t.equal(await run({ '': 'shipped' }), done, "Git's own runtime is replaced and kept beside it");
    t.equal(await run({ '': 'repaired before', '.shipped': 'shipped' }), done, 'an earlier repair is renewed');
    t.equal(await run({ '.old': 'shipped', '.new': 'repa' }), done, 'a boot stopped between the renames is finished');
    t.equal(await run({ '': 'shipped', '.new': 'repa', '.shipped': 'shi' }), done, 'half-written copies are redone');
    t.equal(await run({ '': 'repaired' }), { ...done, state: 'current', names: '' }, 'a repaired one is left alone');
    const other = { state: 'unknown', dll: 'other', names: '' };
    t.equal(await run({ '': 'other' }), other, 'a runtime we do not know is never touched');
    t.equal(await run({ '.old': 'other' }), other, 'and comes back when it was missing');
    const waiting = { state: 'waiting', dll: 'shipped', names: '' };
    t.equal(await run({ '': 'shipped' }, true), waiting, 'nothing is swapped while sessions run');
    t.write(path.join(folder, 'good.dll'), 'damaged');
    const refused = { state: 'failed', dll: 'shipped', names: '' };
    t.equal(await run({ '': 'shipped' }), refused, 'a damaged repair is not installed');
    describe(undefined, now);
    const restored = { state: 'restored', dll: 'shipped', names: '.shipped' };
    t.equal(await run({ '': 'repaired', '.shipped': 'shipped' }), restored, "a withdrawn repair gives Git's own back");
  },
};
