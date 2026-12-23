// Git's copy on the sandbox's own disk (guest/toolchains/tools/git-local.ts): whole or not used, always the store's
// build, and nothing of the store's stray files. Fake trees in temp folders; robocopy is real.
import fs from 'node:fs';
import path from 'node:path';
import { GIT_COPY_STAMP, gitRoot } from '../guest/runtime/paths.js';
import { robocopyAsync } from '../guest/runtime/process.js';
import { localGit, type LocalGit, type LocalGitOptions } from '../guest/toolchains/tools/git-local.js';
import type { Suite } from './support/suite.js';

export const gitLocalSuite: Suite = {
  name: 'git-local',
  title: "Git's copy on the sandbox's own disk",
  run: async (t) => {
    const store = t.dir('git-local', 'store', 'git');
    const file = (...parts: string[]): string => path.join(store, ...parts);
    for (const f of ['cmd/git.exe', 'bin/bash.exe', 'usr/bin/msys-2.0.dll', 'ucrt64/bin/git.exe', 'etc/gitconfig'])
      t.write(file(f), 'build 1 ' + f);
    t.write(file('ucrt64', 'share', 'doc', 'git-doc', 'git.html'), 'manual');
    t.write(file('git-bash.exe'), 'x');
    const strays = [t.write(file('login.json'), '{"token":"x"}'), t.write(file('notes', 'a.txt'), 'x')];

    const at = (name: string): string => path.join(t.dir('git-local', name), 'git');
    const make = (local: string, o: Partial<LocalGitOptions> = {}): Promise<LocalGit> =>
      localGit({ store, local, inSession: false, assertRoom: () => undefined, works: async () => true, ...o });

    t.section('a whole copy');
    const local = at('good');
    t.check(gitRoot(store, local) === store, 'without a copy, Git runs from the store');
    const first = await make(local);
    t.equal(
      [first, gitRoot(store, local)],
      [{ root: local, problem: null, copied: true }, local],
      'the copy is made and used',
    );
    t.equal(
      fs.readdirSync(local).sort(),
      [GIT_COPY_STAMP, 'bin', 'cmd', 'etc', 'git-bash.exe', 'ucrt64', 'usr'],
      "only Git's own folders and files are copied",
    );
    t.check(!fs.existsSync(path.join(local, 'ucrt64', 'share', 'doc')), 'the manual stays in the store');
    t.check(
      strays.every((f) => fs.existsSync(f)),
      'the stray files in the store are left alone',
    );
    t.check(!(await make(local)).copied, 'a second call in the same boot reuses the copy');

    t.section('not used unless whole');
    const refused = async (name: string, o: Partial<LocalGitOptions>): Promise<void> => {
      const target = at(name);
      const git = await make(target, o);
      t.check(
        git.root === store && git.problem !== null && gitRoot(store, target) === store,
        name + ': the store is used, with a reason',
        String(git.problem),
      );
      t.check(
        !fs.readdirSync(path.dirname(target)).some((n) => n.includes('.staging-')),
        name + ': no half copy is left behind',
      );
    };
    const damaged =
      (damage: (to: string) => void): NonNullable<LocalGitOptions['copy']> =>
      async (from, to, without) => {
        await robocopyAsync(from, to, { excludeDirs: without });
        if (path.basename(from) === 'usr') damage(path.join(to, 'bin', 'msys-2.0.dll'));
      };
    await refused('a missing file', { copy: damaged((f) => fs.rmSync(f)) });
    await refused('a cut-off file', { copy: damaged((f) => fs.truncateSync(f, 3)) });
    await refused('a failed copy', { copy: () => Promise.reject(new Error('share gone')) });
    await refused('a full disk', {
      assertRoom: () => {
        throw new Error('no room');
      },
    });
    await refused('a Git that does not start', { works: async () => false });

    t.section('a changed copy');
    const dll = (root: string): string => fs.readFileSync(path.join(root, 'usr', 'bin', 'msys-2.0.dll'), 'utf8');
    const adapt = async (work: string): Promise<(root: string) => Promise<void>> => {
      fs.writeFileSync(path.join(work, 'usr', 'bin', 'msys-2.0.dll'), 'changed');
      return async (root) =>
        fs.copyFileSync(file('usr', 'bin', 'msys-2.0.dll'), path.join(root, 'usr', 'bin', 'msys-2.0.dll'));
    };
    const changed = await make(at('changed'), { adapt });
    t.equal([changed.root, dll(changed.root)], [path.join(at('changed')), 'changed'], 'a change that works is used');
    const back = await make(at('back'), { adapt, works: async (root) => dll(root) !== 'changed' });
    t.equal(
      [back.root, back.problem, dll(back.root)],
      [at('back'), null, 'build 1 usr/bin/msys-2.0.dll'],
      'one that does not start is taken back, and the copy is used all the same',
    );
    await refused('a copy that does not start either way', { adapt, works: async () => false });
    t.equal(dll(store), 'build 1 usr/bin/msys-2.0.dll', 'the store is never changed');

    t.section("the store's build");
    fs.writeFileSync(file('usr', 'bin', 'msys-2.0.dll'), 'build 2, updated');
    t.equal(
      await make(local, { inSession: true }),
      { root: local, problem: null, copied: false },
      'while sessions run, a changed store does not move Git',
    );
    const renewed = await make(local);
    t.check(
      renewed.copied && fs.readFileSync(path.join(local, 'usr', 'bin', 'msys-2.0.dll'), 'utf8') === 'build 2, updated',
      'at a boot, a store with another build is copied again',
    );
    t.check(
      fs.readdirSync(path.dirname(local)).some((n) => n.startsWith('git.old-')),
      'the earlier copy is moved aside, not deleted (programs may run from it)',
    );

    fs.writeFileSync(file('usr', 'bin', 'msys-2.0.dll'), 'build 3, updated again');
    const held = fs.openSync(path.join(local, 'cmd', 'git.exe'), 'r');
    try {
      const busy = await make(local);
      t.check(
        busy.root === store && gitRoot(store, local) === store && fs.existsSync(path.join(local, 'cmd', 'git.exe')),
        'an earlier copy that is in use stays where it is, and the store is used',
        String(busy.problem),
      );
    } finally {
      fs.closeSync(held);
    }
  },
};
