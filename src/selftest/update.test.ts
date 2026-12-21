// The managed install layout, the shims, the update decision and the updater (installs, failures, rollback), all in
// temp folders. The updater runs real packages: a tiny tarball per version whose sandbox.js prints its version, started
// through the shim with a real cmd.exe. Releases come from a folder feed, never from the network.
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extractArchive } from '../shared/download/index.js';
import { InstallLayout, InstallRecordFile, readBins, shimText, writeShims } from '../host/install/index.js';
import {
  FolderFeed,
  HoldFile,
  Updater,
  UpdateStateFile,
  decideUpdate,
  isTooSoon,
  parseGithubReleases,
} from '../host/update/index.js';
import { NODE, SHA_WRONG, installFirst, packTarball, publish, runShim } from './support/releases.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

export const updateSuite: Suite = {
  name: 'update',
  title: 'install layout, shims, update decision, updater with rollback',
  run: async (t) => {
    t.section('install layout');
    // A space in the path, as in Program Files.
    const root = t.dir('install root');
    const layout = InstallLayout.at(root, 'user');
    const detected = InstallLayout.detect(path.join(root, 'versions', '1.2.3', 'package'));
    t.check(
      detected?.root === root &&
        detected.scope === 'user' &&
        InstallLayout.detect(t.at('npm', 'lib', 'windows-development-sandbox')) === null &&
        InstallLayout.detect(t.at('versions', 'x.y', 'package')) === null,
      'a versions\\x.y.z\\package folder is a managed install; an npm global or odd folder names are not',
    );

    for (const v of ['1.10.0', '1.9.0', '1.0.0']) t.dir('sorted', 'versions', v);
    t.dir('sorted', 'versions', '1.11.0.staging');
    t.equal(
      InstallLayout.at(t.at('sorted'), 'user').installedVersions(),
      ['1.0.0', '1.9.0', '1.10.0'],
      'installed versions sort by number, staging ignored',
    );
    const badVersion = await t.thrownMessage(() => layout.versionDir('../evil'));
    const badNode = await t.thrownMessage(() => layout.nodeDir('22.3.0'));
    t.check(
      badVersion.includes('not a version number') && badNode.includes('not a Node version'),
      'version and Node folder names are checked',
      badVersion + ' / ' + badNode,
    );

    // The private Node: a hard link to this process's node.exe (a copy when the volumes differ).
    const nodeExe = layout.nodeExe(NODE);
    fs.mkdirSync(path.dirname(nodeExe), { recursive: true });
    try {
      fs.linkSync(process.execPath, nodeExe);
    } catch {
      fs.copyFileSync(process.execPath, nodeExe);
    }
    // The first install, made by hand (what the installer does): one version, the pointers, the shims.
    const feed = t.at('feed');
    await extractArchive(packTarball(t, '1.0.0', 'good'), layout.versionDir('1.0.0'));
    layout.setActive('1.0.0', NODE);
    writeShims(layout, { sandbox: 'dist/bin/sandbox.js' });
    const notInstalled = await t.thrownMessage(() => layout.setActive('9.9.9', NODE));
    t.check(
      layout.activeVersion() === '1.0.0' && layout.activeNode() === NODE && notInstalled.includes('is not installed'),
      'the active pointers are read back; setActive refuses a version not installed',
      notInstalled,
    );

    t.section('shims');
    const sh = shimText('sandbox', 'sh');
    t.check(
      shimText('sandbox', 'cmd') ===
        [
          '@echo off',
          'setlocal',
          'set /p V=<"%~dp0..\\active-version"',
          'set /p N=<"%~dp0..\\active-node"',
          '"%~dp0..\\node\\%N%\\node.exe" "%~dp0..\\versions\\%V%\\package\\dist\\bin\\sandbox.js" %*',
          '',
        ].join('\r\n') &&
        sh.startsWith('#!/bin/sh\n') &&
        !sh.includes('\r') &&
        sh.includes(
          'exec "$root/node/$node_version/node.exe" "$root/versions/$version/package/dist/bin/sandbox.js" "$@"',
        ),
      'the cmd shim has the exact text with CRLF; the sh shim is a POSIX script with LF that execs the active node and version',
    );
    const badShim = await t.thrownMessage(() => shimText('bad name;', 'cmd'));
    const badBin = await t.thrownMessage(() => readBins({ bin: { 'a b': 'x.js' } }));
    t.check(
      badShim.includes('not a command name') && badBin.includes('invalid name'),
      'a shim name must be a plain command name; a bad bin name in package.json is refused',
      badShim + ' / ' + badBin,
    );

    t.section('the update decision');
    const now = new Date('2026-10-14T12:00:00Z');
    const latest = (version: string) => ({ version, tarball: { url: 'file:///x.tgz', sha256: SHA_WRONG } });
    const base = { current: '1.0.0', now, sandboxRunning: false, minHoursBetweenChecks: 24 };
    const none = { lastCheck: undefined };
    const kinds = (over: object, version: string | null, state: object = none): unknown =>
      decideUpdate({ ...base, ...over, latest: version ? latest(version) : null, state });
    const recent = { lastCheck: new Date(now.getTime() - 3600_000).toISOString() };
    const failed = { failed: { version: '1.0.2', at: now.toISOString(), reason: 'x' } };
    const install = (v: string): unknown => ({ kind: 'install', release: latest(v) });
    const skip = (reason: string): unknown => ({ kind: 'skip', reason });
    t.equal(
      [
        kinds({}, '1.0.1'),
        kinds({}, null),
        kinds({}, '1.0.0'),
        kinds({}, '0.9.0'),
        kinds({ sandboxRunning: true }, '1.0.1'),
        kinds({}, '1.0.1', recent),
        kinds({ force: true }, '1.0.1', recent),
        kinds({}, '1.0.2', failed),
        kinds({}, '1.0.1', failed),
        kinds({}, '1.0.3', failed),
      ],
      [
        install('1.0.1'),
        skip('no-release'),
        skip('up-to-date'),
        skip('up-to-date'),
        install('1.0.1'),
        skip('too-soon'),
        install('1.0.1'),
        skip('failed-before'),
        skip('failed-before'),
        install('1.0.3'),
      ],
      'only a newer release installs, also while a sandbox runs; an hour after the last check is too soon unless forced; a failed version (and older) is not retried',
    );
    t.check(!isTooSoon({ lastCheck: 'not a date' }, now, 24), 'a damaged last-check time does not block updates');

    t.section('updater: install, failure, rollback');
    const clock = { at: new Date('2026-10-14T12:00:00Z') };
    const updater = new Updater(layout, new FolderFeed(feed), { now: () => clock.at, minHoursBetweenChecks: 0 });
    const firstRun = runShim(layout);

    publish(t, feed, '1.0.1', 'good');
    const first = await updater.run({ sandboxRunning: false });
    t.check(
      firstRun === '1.0.0' &&
        JSON.stringify(first) === JSON.stringify({ kind: 'installed', version: '1.0.1', previous: '1.0.0' }) &&
        layout.activeVersion() === '1.0.1' &&
        runShim(layout) === '1.0.1' &&
        new UpdateStateFile(root).read().previous === '1.0.0',
      'the shim runs the pointed version; a good release installs, becomes active, and the old one is kept for a rollback',
      JSON.stringify(first),
    );

    publish(t, feed, '1.0.2', 'broken');
    clock.at = new Date(clock.at.getTime() + 60 * 60 * 1000);
    const bad = await updater.run({ sandboxRunning: false });
    t.check(
      bad.kind === 'failed' &&
        bad.version === '1.0.2' &&
        bad.reason.includes('did not start') &&
        layout.activeVersion() === '1.0.1' &&
        runShim(layout) === '1.0.1' &&
        !fs.existsSync(layout.versionDir('1.0.2')) &&
        new UpdateStateFile(root).read().failed?.version === '1.0.2',
      'a version that does not start fails with the reason; the working version stays active, the failed one is deleted and recorded',
      JSON.stringify(bad),
    );

    const gated = new Updater(layout, new FolderFeed(feed), { now: () => clock.at, minHoursBetweenChecks: 24 });
    t.equal(
      [
        await gated.run({ sandboxRunning: false }),
        await gated.run({ sandboxRunning: false, force: true }),
        await updater.run({ sandboxRunning: true }),
      ],
      [
        { kind: 'skipped', reason: 'too-soon', current: '1.0.1' },
        { kind: 'skipped', reason: 'failed-before', current: '1.0.1' },
        { kind: 'skipped', reason: 'failed-before', current: '1.0.1' },
      ],
      'no second look within 24 hours, no retry of the failed version (a running sandbox is not a reason to skip)',
    );

    publish(t, feed, '1.0.3', 'good');
    const third = await updater.run({ sandboxRunning: false });
    t.check(
      JSON.stringify(third) === JSON.stringify({ kind: 'installed', version: '1.0.3', previous: '1.0.1' }) &&
        JSON.stringify(layout.installedVersions()) === JSON.stringify(['1.0.0', '1.0.1', '1.0.3']),
      'a newer good release after a failure installs; the active, the previous and the version a rollback pointed at before are kept',
      JSON.stringify(third),
    );

    publish(t, feed, '1.0.4', 'good', undefined, 'some-other-package');
    const named = await updater.run({ sandboxRunning: false });
    publish(t, feed, '1.0.5', 'good', SHA_WRONG);
    const hash = await updater.run({ sandboxRunning: false });
    t.check(
      named.kind === 'failed' &&
        named.reason.includes('is not windows-development-sandbox') &&
        hash.kind === 'failed' &&
        hash.reason.includes('Checksum mismatch') &&
        layout.activeVersion() === '1.0.3' &&
        new UpdateStateFile(root).read().failed?.version === '1.0.5',
      'a release of another package is refused; a wrong sha256 is refused before extracting, changes nothing and is recorded',
      JSON.stringify([named, hash]),
    );

    const rolledBack =
      (await updater.rollback()) === '1.0.1' &&
      layout.activeVersion() === '1.0.1' &&
      runShim(layout) === '1.0.1' &&
      new UpdateStateFile(root).read().previous === '1.0.3';
    publish(t, feed, '1.0.6', 'good');
    t.check(
      rolledBack &&
        (await updater.run({ sandboxRunning: false, explicit: true })).kind === 'installed' &&
        runShim(layout) === '1.0.6',
      'rollback moves the pointers back (a second one goes forward again); after a rollback only a typed update installs, and a newer release does',
    );

    t.section('updater: a failed download is retried, not blocked');
    const before = new UpdateStateFile(root).read().failed;
    publish(t, feed, '1.0.7', 'good');
    const tarball = path.join(feed, 'windows-development-sandbox-1.0.7.tgz');
    const copy = t.at('pack', 'kept-1.0.7.tgz');
    fs.copyFileSync(tarball, copy);
    fs.rmSync(tarball);
    const missing = await updater.run({ sandboxRunning: false, explicit: true });
    const downloadHeld =
      missing.kind === 'failed' &&
      missing.blocked === false &&
      JSON.stringify(new UpdateStateFile(root).read().failed) === JSON.stringify(before) &&
      new UpdateStateFile(root).read().lastResult?.ok === false &&
      layout.activeVersion() === '1.0.6';
    fs.copyFileSync(copy, tarball);
    // A failure on this PC (a read-only shim) must not block the version either.
    const shim = path.join(layout.binDir, 'sandbox.cmd');
    fs.chmodSync(shim, 0o444);
    const local = await updater.run({ sandboxRunning: false, explicit: true });
    fs.chmodSync(shim, 0o666);
    t.check(
      downloadHeld && local.kind === 'failed' && local.blocked === false && layout.activeVersion() === '1.0.6',
      'a failed download or a failure on this PC (a read-only shim) is reported but does not block the version',
      JSON.stringify([missing, local]),
    );
    const retried = await updater.run({ sandboxRunning: false, explicit: true });
    t.check(
      JSON.stringify(retried) === JSON.stringify({ kind: 'installed', version: '1.0.7', previous: '1.0.6' }) &&
        (await new FolderFeed(t.dir('empty-feed')).latest()) === null,
      'the next run retries the same version and installs it; a folder with no feed.json has no release',
      JSON.stringify(retried),
    );

    await olderVersions(t);
    await settingsAcrossVersions(t);
    await holdOrdering(t);
    await waiterTest(t);
  },
};

/** Going to an older version (a hold), rollback with no record, and what only a person ends. */
async function olderVersions(t: Harness): Promise<void> {
  t.section('updater: older versions, the hold and rollback');
  const root = t.dir('hold root');
  const layout = await installFirst(t, root, 'user', true);
  const feed = t.dir('hold feed');
  const entries = ['1.0.1', '1.0.2', '1.0.3'].map((version) => {
    const tgz = packTarball(t, version, 'good');
    const file = 'windows-development-sandbox-' + version + '.tgz';
    fs.copyFileSync(tgz, path.join(feed, file));
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
    return { version, file, sha256, date: '2026-12-0' + version.slice(-1) };
  });
  t.writeJson(path.join(feed, 'feed.json'), { ...entries[2], releases: entries });
  const source = new FolderFeed(feed);
  const clock = { at: new Date('2026-12-10T12:00:00Z') };
  const updater = new Updater(layout, source, { now: () => clock.at, minHoursBetweenChecks: 0 });
  const hold = new HoldFile(root);
  const record = (): { autoUpdate: boolean } => t.readJson(path.join(root, 'install.json'));
  const release = async (v: string) => (await source.byVersion(v))!;

  t.equal(
    (await source.list()).map((e) => e.version),
    ['1.0.3', '1.0.2', '1.0.1'],
    'a feed lists the releases it has, newest first',
  );
  t.equal(
    parseGithubReleases([
      {
        tag_name: 'v1.8.0',
        draft: false,
        prerelease: false,
        published_at: '2026-01-02T03:04:05Z',
        assets: [pkg('1.8.0')],
      },
      { tag_name: 'v1.9.0', draft: true, prerelease: false, assets: [pkg('1.9.0')] },
      { tag_name: 'v1.9.1', draft: false, prerelease: true, assets: [pkg('1.9.1')] },
      { tag_name: 'v1.9.2', draft: false, prerelease: false, assets: [] },
      { tag_name: 'v1.6.0', draft: false, prerelease: false, assets: [pkg('1.6.0')] },
      { tag_name: 'v1.7.0', draft: false, prerelease: false, assets: [pkg('1.7.0')] },
    ]),
    [
      { version: '1.8.0', date: '2026-01-02' },
      { version: '1.7.0', date: null },
    ],
    'the GitHub list drops drafts, prereleases, releases with no package and versions below 1.7.0',
  );

  const now = new Date('2026-12-10T12:00:00Z');
  const latest = { version: '1.0.3', tarball: { url: 'file:///x.tgz', sha256: SHA_WRONG } };
  const input = { current: '1.0.2', latest, state: {}, now, sandboxRunning: false, minHoursBetweenChecks: 0 };
  t.equal(
    [
      decideUpdate({ ...input, held: '1.0.2' }),
      decideUpdate({ ...input, held: '1.0.2', explicit: true }),
      decideUpdate({ ...input, held: null }),
    ],
    [
      { kind: 'skip', reason: 'held' },
      { kind: 'install', release: latest },
      { kind: 'install', release: latest },
    ],
    'a hold stops every update nobody typed; typing one ends it',
  );

  // The newest first, then two steps down: the hold keeps what automatic updates were before it.
  const first = await updater.run({ sandboxRunning: false });
  t.check(
    first.kind === 'installed' && !('held' in first),
    'the newest release installs with no hold',
    JSON.stringify(first),
  );
  const down = await updater.installVersion(await release('1.0.1'), false, '1.0.3');
  t.check(
    down.kind === 'installed' &&
      down.held === true &&
      layout.activeVersion() === '1.0.1' &&
      runShim(layout) === '1.0.1',
    'an older release installs and runs through the shim, marked as held',
    JSON.stringify(down),
  );
  const held1 = hold.read();
  t.check(
    held1?.version === '1.0.1' &&
      held1.autoUpdateBefore === true &&
      held1.reason === 'downgrade' &&
      !record().autoUpdate,
    'hold.json remembers that automatic updates were on; install.json turns them off',
    JSON.stringify(held1),
  );
  const down2 = await updater.installVersion(await release('1.0.2'), false, '1.0.3');
  t.check(
    down2.kind === 'installed' &&
      hold.read()?.autoUpdateBefore === true &&
      hold.read()?.version === '1.0.2' &&
      new UpdateStateFile(root).read().previous === '1.0.1' &&
      layout.installedVersions().includes('1.0.1') &&
      layout.installedVersions().includes('1.0.3'),
    'a second step down keeps the first answer, and the versions around it are kept for a rollback',
    JSON.stringify([down2, hold.read(), layout.installedVersions()]),
  );
  t.equal(
    [
      await updater.run({ sandboxRunning: false }),
      await updater.run({ sandboxRunning: false, force: true, explicit: false }),
    ],
    [
      { kind: 'skipped', reason: 'held', current: '1.0.2' },
      { kind: 'skipped', reason: 'held', current: '1.0.2' },
    ],
    'while held, automatic runs do nothing',
  );

  // The newest is installed again from the folder, with its package file gone: it is already here, so no download.
  fs.rmSync(path.join(feed, 'windows-development-sandbox-1.0.3.tgz'));
  const up = await updater.run({ sandboxRunning: false, force: true, explicit: true });
  t.check(
    up.kind === 'installed' &&
      up.endedHold === true &&
      !hold.read() &&
      record().autoUpdate &&
      layout.activeVersion() === '1.0.3' &&
      runShim(layout) === '1.0.3',
    'an installed version needs no download; the newest ends the hold and puts automatic updates back',
    JSON.stringify(up),
  );

  // Rollback with no update record: the newest installed version below this one.
  const state = new UpdateStateFile(root);
  state.update(({ previous: _gone, ...rest }) => rest);
  const back = await updater.rollback();
  t.check(
    back === '1.0.2' &&
      layout.activeVersion() === '1.0.2' &&
      runShim(layout) === '1.0.2' &&
      hold.read()?.reason === 'rollback',
    'rollback with nothing recorded goes to the newest installed version below, and holds',
    back + ' ' + JSON.stringify(hold.read()),
  );

  // A version that does not start is never switched to: the pointers stay.
  t.write(
    path.join(layout.packageDir('1.0.1'), 'dist/bin/sandbox.js'), // a stub, not the real bundle
    "console.error('broken'); process.exit(1);\n",
  );
  state.update((s) => ({ ...s, previous: '1.0.1' }));
  const message = await t.thrownMessage(() => updater.rollback());
  t.check(
    message.includes('is damaged') && layout.activeVersion() === '1.0.2' && runShim(layout) === '1.0.2',
    'a rollback target that does not start is refused before anything moves',
    message,
  );
}

function pkg(version: string): { name: string; browser_download_url: string } {
  return {
    name: 'windows-development-sandbox-' + version + '.tgz',
    browser_download_url: 'https://example.invalid/' + version,
  };
}

/** Your settings through a rollback and the update back: copied first, the older version asked, nothing deleted. */
async function settingsAcrossVersions(t: Harness): Promise<void> {
  t.section('updater: settings across versions');
  const root = t.dir('settings root');
  const user = t.dir('settings user');
  const layout = await installFirst(t, root, 'user', true);
  // 1.0.0 refuses a config.json that sets git.attribution, as 1.36.0 does.
  t.write(
    path.join(layout.packageDir('1.0.0'), 'dist/bin/sandbox.js'), // a stub, not the real bundle
    [
      "const fs = require('fs'); const path = require('path');",
      "if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }",
      "const f = path.join(process.env.AGENT_SANDBOX_HOME || '', 'config.json');",
      "if (fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('attribution')) {",
      "  console.error('config.json is not valid:\\n  - git.attribution is not allowed here'); process.exit(1);",
      '}',
      '',
    ].join('\n'),
  );
  const feed = t.at('settings feed');
  publish(t, feed, '1.0.1', 'good');
  const clock = { at: new Date('2026-12-11T10:00:00Z') };
  const tick = (): Date => (clock.at = new Date(clock.at.getTime() + 60_000));
  const updater = new Updater(layout, new FolderFeed(feed), {
    now: () => clock.at,
    minHoursBetweenChecks: 0,
    userDir: user,
  });
  const config = path.join(user, 'config.json');
  const typed = { sandboxRunning: false, force: true, explicit: true };

  t.write(config, JSON.stringify({ ok: 1 }));
  const up = await updater.run(typed);
  const snapshots = fs.readdirSync(path.join(user, 'backups', 'versions'));
  t.check(
    up.kind === 'installed' &&
      snapshots.length === 1 &&
      snapshots[0].startsWith('1.0.0-to-1.0.1-') &&
      fs.readFileSync(path.join(user, 'backups', 'versions', snapshots[0], 'config.json'), 'utf8') === '{"ok":1}' &&
      fs.existsSync(path.join(user, 'backups', 'versions', snapshots[0], 'manifest.json')),
    'the settings are copied to backups\\versions before the switch',
    JSON.stringify(up) + snapshots.join(),
  );

  // B2: the older version refuses ONE setting. Only that one is taken out; the protections stay.
  const mine = JSON.stringify({ sandbox: { networking: false }, git: { attribution: true }, clipboard: 'off' });
  t.write(config, mine);
  tick();
  t.equal(await updater.rollback(), '1.0.0', 'rollback goes back to 1.0.0');
  const problem = updater.settingsProblem();
  t.check(
    problem?.offer === 'strip' && problem.keys.join() === 'git.attribution',
    'the older version refused the settings: it names the key and offers to take out only that',
    JSON.stringify(problem),
  );
  const stripped = problem !== null && (await updater.fixSettings(problem));
  const left = JSON.parse(fs.readFileSync(config, 'utf8')) as Record<string, unknown>;
  const aside = new HoldFile(root).read()?.settingsAside;
  t.check(
    stripped &&
      !('git' in left && 'attribution' in (left.git as object)) &&
      JSON.stringify(left.sandbox) === '{"networking":false}' &&
      left.clipboard === 'off' &&
      !!aside &&
      fs.readFileSync(aside, 'utf8') === mine,
    'only the refused setting is removed: networking, clipboard and every other protection stay; yours are saved whole',
    fs.readFileSync(config, 'utf8'),
  );
  // The built-in defaults are a separate, explicit step: config.json moves away entirely.
  t.write(config, mine);
  const defaulted = problem !== null && (await updater.fixSettings({ ...problem, offer: 'none' }, true));
  t.check(
    defaulted && !fs.existsSync(config),
    'running on the defaults is only done when asked for outright (defaults = true)',
  );
  t.write(config, JSON.stringify({ sandbox: { networking: false }, clipboard: 'off' }));

  // Changed while on the old version: updating keeps both.
  t.write(config, JSON.stringify({ mine: 2 }));
  tick();
  const kept = await updater.run(typed);
  t.check(
    kept.kind === 'installed' &&
      kept.settingsKeptAt?.endsWith('config.newer.json') === true &&
      fs.readFileSync(config, 'utf8') === '{"mine":2}' &&
      !new HoldFile(root).read(),
    'settings changed meanwhile stay; the earlier ones are kept and named',
    JSON.stringify(kept),
  );

  // Untouched while on the old version: updating puts the newer settings back.
  t.write(config, mine);
  tick();
  await updater.rollback();
  const again = updater.settingsProblem();
  t.check(
    again !== null && (await updater.fixSettings(again)),
    'the second time the refused setting is taken out again',
  );
  tick();
  const back = await updater.run(typed);
  t.check(
    back.kind === 'installed' && back.settingsKeptAt === undefined && fs.readFileSync(config, 'utf8') === mine,
    'untouched since, the newer settings come back when you update',
    JSON.stringify(back),
  );

  // B1: the hold is over once something else moved the active version above it (an older version's own update).
  t.write(config, mine);
  tick();
  await updater.rollback();
  const stale = updater.settingsProblem();
  t.check(stale !== null && (await updater.fixSettings(stale)), 'held again, with the refused setting taken out');
  layout.setActive('1.0.1', NODE);
  const holdBefore = new HoldFile(root).read();
  t.check(
    holdBefore !== null && updater.settleStaleHold() && !new HoldFile(root).read(),
    'a hold the active version has outgrown ends by itself',
  );
  t.check(
    fs.readFileSync(config, 'utf8') === mine && new InstallRecordFile(root).read()?.autoUpdate === true,
    'and the settings put aside come back, and automatic updates are as they were before the hold',
  );
  t.check(!updater.settleStaleHold(), 'with no hold there is nothing to settle');

  // R1: another account (the scheduled task as SYSTEM) ends the hold: it must not decide about this user's settings.
  layout.setActive('1.0.1', NODE);
  t.write(config, mine);
  tick();
  await updater.rollback();
  const other = updater.settingsProblem();
  t.check(other !== null && (await updater.fixSettings(other)), 'held again, the refused setting taken out');
  const strippedText = fs.readFileSync(config, 'utf8');
  layout.setActive('1.0.1', NODE);
  const stranger = new Updater(layout, new FolderFeed(feed), {
    now: () => clock.at,
    minHoursBetweenChecks: 0,
    userDir: t.dir('other account'),
  });
  t.check(
    stranger.settleStaleHold() && !new HoldFile(root).read() && fs.readFileSync(config, 'utf8') === strippedText,
    'a hold ended by another account clears the hold but leaves this user config.json alone',
  );
  t.check(
    updater.settleStaleHold() === false && fs.readFileSync(config, 'utf8') === mine,
    'the owner next start restores the full config.json from the pending record',
  );
  t.check(
    !fs
      .readdirSync(path.join(user, 'backups', 'versions'))
      .some((n) => fs.existsSync(path.join(user, 'backups', 'versions', n, 'restore-pending.json'))),
    'and the pending record is gone',
  );

  // F1: the pending restore names the saved file, so the defaults path (config.defaults-aside.json) comes back too.
  t.write(config, mine);
  tick();
  await updater.rollback();
  const toDefaults = updater.settingsProblem();
  t.check(
    toDefaults !== null &&
      (await updater.fixSettings({ ...toDefaults, offer: 'none' }, true)) &&
      !fs.existsSync(config),
    'held again, on the built-in defaults (config.json moved away)',
  );
  layout.setActive('1.0.1', NODE);
  t.check(
    stranger.settleStaleHold() && !fs.existsSync(config),
    'another account ending that hold leaves config.json alone too',
  );
  updater.settleStaleHold();
  t.check(
    fs.existsSync(config) && fs.readFileSync(config, 'utf8') === mine,
    'the owner next start restores the full settings from config.defaults-aside.json',
  );
}

/** The web server hand-over: the waiter starts the command only after the pid is gone, and gives up at its deadline. */
async function waiterTest(t: Harness): Promise<void> {
  t.section('web hand-over: wait-then-run.cjs');
  const waiter = path.join(t.packageRoot, 'native', 'scripts', 'wait-then-run.cjs');
  const marker = t.at('waiter', 'ran.txt');
  const entry = t.at('waiter', 'entry.js');
  t.write(entry, "require('fs').writeFileSync(process.argv[2], String(Date.now()));\n");
  const stand = (ms: number): ChildProcess =>
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, ' + ms + ')'], { stdio: 'ignore' });

  const short = stand(1500);
  const exited = new Promise<number>((resolve) => short.on('exit', () => resolve(Date.now())));
  const early = await runWaiter(waiter, short.pid ?? 0, entry, marker, 30000);
  const exitedAt = await exited;
  const ranAt = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) : 0;
  t.check(
    early.status === 0 && ranAt > 0 && ranAt >= exitedAt - 50,
    'the command runs only after the pid has exited',
    JSON.stringify({ status: early.status, ranAt, exitedAt }),
  );

  fs.rmSync(marker, { force: true });
  const long = stand(30000);
  const gaveUp = await runWaiter(waiter, long.pid ?? 0, entry, marker, 800);
  long.kill();
  t.check(gaveUp.status === 1 && !fs.existsSync(marker), 'it gives up at its deadline when the pid never exits');
}

/** Runs the waiter; with a pid that exits, waits for the detached command to write its marker file. */
async function runWaiter(
  waiter: string,
  pid: number,
  entry: string,
  marker: string,
  limitMs: number,
): Promise<{ status: number | null }> {
  const child = spawn(process.execPath, [waiter, String(pid), process.execPath, entry, marker], {
    env: { ...process.env, WDS_WAIT_MS: String(limitMs) },
    stdio: 'ignore',
  });
  const status = await new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  // The command is started detached just before the waiter exits: give it a moment to write.
  for (let waited = 0; status === 0 && !fs.existsSync(marker) && waited < 10000; waited += 100)
    await new Promise((r) => setTimeout(r, 100));
  return { status };
}

/** The hold is written before the pointers move and undone when the switch fails; a running sandbox refuses. */
async function holdOrdering(t: Harness): Promise<void> {
  t.section('updater: the hold is written before anything moves');
  const root = t.dir('order root');
  const layout = await installFirst(t, root, 'user', true);
  const feed = t.at('order feed');
  publish(t, feed, '1.0.1', 'good');
  const seen: { active: string | null; hold: string | null; autoUpdate: boolean | undefined }[] = [];
  const task = {
    register: (): void => undefined,
    remove: (): void => {
      // Called while the hold is written: the pointers must still name the version we are leaving.
      seen.push({
        active: layout.activeVersion(),
        hold: new HoldFile(root).read()?.version ?? null,
        autoUpdate: new InstallRecordFile(root).read()?.autoUpdate,
      });
    },
  };
  const updater = new Updater(layout, new FolderFeed(feed), { task, minHoursBetweenChecks: 0 });
  const typed = { sandboxRunning: false, force: true, explicit: true };
  await updater.run(typed);
  publish(t, feed, '1.0.2', 'good');
  await updater.run(typed);
  const release = (version: string): { version: string; tarball: { url: string; sha256: string } } => ({
    version,
    tarball: { url: 'file:', sha256: '0'.repeat(64) },
  });
  seen.length = 0;
  const down = await updater.installVersion(release('1.0.1'), false, '1.0.2');
  t.check(
    down.kind === 'installed' &&
      seen.length === 1 &&
      seen[0].active === '1.0.2' &&
      seen[0].hold === '1.0.1' &&
      seen[0].autoUpdate === false &&
      layout.activeVersion() === '1.0.1',
    'when the hold is written and the task removed, the pointers have not moved yet',
    JSON.stringify(seen),
  );

  // A switch that fails puts the hold and automatic updates back.
  new HoldFile(root).clear();
  new InstallRecordFile(root).setAutoUpdate(true);
  // It starts for the checks before the switch and answers wrongly through the shim after it (the third call).
  t.write(
    path.join(layout.packageDir('1.0.2'), 'dist/bin/sandbox.js'), // a stub, not the real bundle
    [
      "const fs = require('fs'); const path = require('path');",
      "const f = path.join(__dirname, 'count.txt'); let n = 0;",
      "try { n = Number(fs.readFileSync(f, 'utf8')); } catch (e) { n = 0; }",
      'fs.writeFileSync(f, String(n + 1));',
      "console.log(n >= 2 ? '9.9.9' : '1.0.2');",
      '',
    ].join('\n'),
  );
  const failed = await updater.installVersion(release('1.0.2'), false, '1.0.3');
  t.check(
    failed.kind === 'failed' && layout.activeVersion() === '1.0.1' && !new HoldFile(root).read() && failed.rolledBack,
    'a downgrade that fails undoes the hold (automatic updates go off through the usual failure rule)',
    JSON.stringify(failed),
  );

  // I3: no downgrade while a sandbox runs, unless forced.
  const refusedMessage = await t.thrownMessage(() => updater.installVersion(release('1.0.0'), true, '1.0.2'));
  t.check(
    refusedMessage.includes('A sandbox is running') && layout.activeVersion() === '1.0.1',
    'a downgrade is refused while a sandbox runs',
    refusedMessage,
  );
}
