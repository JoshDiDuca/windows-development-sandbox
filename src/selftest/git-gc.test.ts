// Live: the daemon's `git gc --auto` for the projects' repos. The critical rule: it never runs a hook the repo or its
// chained global hooks path names (pre-auto-gc), and a gc.pid left by a killed gc does not block a repo for ever.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findOnPath } from '../core/util/index.js';
import { gcAuto } from '../guest/daemon/git-gc.js';
import type { Suite } from './support/suite.js';

export const gitGcSuite: Suite = {
  name: 'git-gc',
  title: 'live: git gc --auto runs no hooks and takes over an old gc.pid',
  live: true,
  run: async (t) => {
    const git = findOnPath(['git.exe']);
    if (!git) {
      t.skip('git gc (no git.exe on PATH)');
      return;
    }
    const base = t.dir('git-gc');
    const run = (cwd: string, args: string[]): void => {
      spawnSync(git, args, { cwd, encoding: 'utf8', windowsHide: true });
    };
    // A repo whose gc --auto fires (many loose objects, gc.auto=1) and that has a pre-auto-gc hook writing a marker.
    const makeRepo = (name: string, repoLevelHooksPath: boolean): { repo: string; marker: string } => {
      const repo = path.join(base, name);
      fs.mkdirSync(repo, { recursive: true });
      run(repo, ['init', '-q']);
      run(repo, ['config', 'gc.auto', '0']);
      const marker = path.join(base, name + '.marker');
      const hook = '#!/bin/sh\necho ran > "' + marker.replace(/\\/g, '/') + '"\n';
      fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-auto-gc'), hook);
      if (repoLevelHooksPath) {
        const hooks = path.join(base, name + '-hooks');
        fs.mkdirSync(hooks);
        fs.writeFileSync(path.join(hooks, 'pre-auto-gc'), hook);
        run(repo, ['config', 'core.hooksPath', hooks.replace(/\\/g, '/')]);
      }
      // Reachable loose objects: a commit of 3000 files, then gc.auto=1 so that gc --auto has work (and packs them).
      for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(repo, 'f' + i + '.txt'), 'object ' + name + ' ' + i);
      run(repo, ['add', '-A']);
      run(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x']);
      run(repo, ['config', 'gc.auto', '1']);
      return { repo, marker };
    };
    const options = (repo: string): Parameters<typeof gcAuto>[0] => ({
      repo,
      git,
      budgetMs: 60000,
      slotWaitMs: 0,
      slotBase: path.join(base, 'slots'),
    });
    fs.mkdirSync(path.join(base, 'slots'));

    t.section('hooks never run');
    // The control: plain `git gc --auto` does run the hook here, so the check below is not vacuous.
    const control = makeRepo('control', false);
    run(control.repo, ['gc', '--auto', '--quiet']);
    t.check(fs.existsSync(control.marker), 'a plain git gc --auto runs the pre-auto-gc hook (the fixture fires)');
    for (const [name, own] of [
      ['plain', false],
      ['hookspath', true],
    ] as const) {
      const { repo, marker } = makeRepo(name, own);
      const done = await gcAuto(options(repo));
      t.check(done?.result === 'packed', name + ': the gc ran and packed', JSON.stringify(done));
      t.check(
        !fs.existsSync(marker),
        name + ': the pre-auto-gc hook (' + (own ? 'repo core.hooksPath' : '.git/hooks') + ') did not run',
      );
    }

    t.section('gc.recentObjectsHook');
    // The repo's config names a command that git runs inside gc (pack-objects --cruft, prune) once unreachable loose
    // objects are older than the prune time; `-c` cannot remove it, so the repo must be left alone.
    const makeHooked = (name: string): { repo: string; marker: string } => {
      const made = makeRepo(name, false);
      fs.rmSync(made.marker, { force: true });
      const marker = made.marker.replace(/\\/g, '/');
      run(made.repo, ['config', 'gc.recentObjectsHook', 'echo ran >> "' + marker + '"']);
      for (let i = 0; i < 20; i++) {
        const spare = path.join(made.repo, 'spare' + i + '.txt');
        fs.writeFileSync(spare, 'unreachable ' + name + ' ' + i);
        const out = spawnSync(git, ['hash-object', '-w', spare], {
          cwd: made.repo,
          encoding: 'utf8',
          windowsHide: true,
        });
        const id = out.stdout.trim();
        const object = path.join(made.repo, '.git', 'objects', id.slice(0, 2), id.slice(2));
        const old = new Date(Date.now() - 30 * 86400 * 1000);
        if (fs.existsSync(object)) fs.utimesSync(object, old, old);
        fs.rmSync(spare);
      }
      return made;
    };
    const hookedControl = makeHooked('hooked-control');
    run(hookedControl.repo, ['-c', 'core.hooksPath=' + path.join(base, 'slots'), 'gc', '--quiet']);
    t.check(fs.existsSync(hookedControl.marker), 'a plain git gc runs gc.recentObjectsHook (the fixture fires)');
    const hooked = makeHooked('hooked');
    const hookedDone = await gcAuto(options(hooked.repo));
    t.check(
      hookedDone?.result === 'kept: the repo sets gc.recentObjectsHook',
      'a repo that sets gc.recentObjectsHook is kept',
      JSON.stringify(hookedDone),
    );
    t.check(!fs.existsSync(hooked.marker), 'gc.recentObjectsHook did not run');

    t.section('gc.pid');
    const fresh = makeRepo('fresh-pid', false);
    const freshPid = path.join(fresh.repo, '.git', 'gc.pid');
    fs.writeFileSync(freshPid, '1 other-host');
    t.check((await gcAuto(options(fresh.repo))) === null, 'a gc.pid under 12 hours old skips the repo');
    const old = new Date(Date.now() - 13 * 3600 * 1000);
    fs.utimesSync(freshPid, old, old);
    const done = await gcAuto(options(fresh.repo));
    t.check(done !== null && done.result === 'packed', 'a gc.pid left by a killed gc (13 h old) does not block it');
  },
};
