// The build disk's PC side (docs/design/build-disk-2026-12.md, section 5): the PC never opens the image and only
// deletes it on a reset; a project file cannot turn it on; the limits hold; a link under the storage root is refused.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULTS } from '../core/config/index.js';
import { BuildDiskSchema, buildDiskFolderProblem } from '../core/schema/build-disk.js';
import type { Config } from '../core/types.js';
import { generateSandbox } from '../host/launch/index.js';
import {
  buildDiskPaths,
  clearBuildDiskStatus,
  currentBuildDiskStatus,
  maxImageBytes,
  prepareBuildDisk,
  resetBuildDisk,
} from '../host/storage/index.js';
import { buildDiskWarning } from '../app/features/storage/storage.def.js';
import { RunDir } from '../shared/channel/index.js';
import { BUILD_DISK_IMAGES_GUEST } from '../shared/paths/index.js';
import { freeBytesAt } from '../shared/io/disk.js';
import { SYSTEM } from '../shared/system.js';
import type { Suite } from './support/suite.js';

const GIB = 1024 ** 3;
const ON = { ...DEFAULTS.storage.buildDisk, enabled: true, maxGb: 16 };
const roomy = { freeBytes: (): number => 500 * GIB };

export const buildDiskSuite: Suite = {
  name: 'build-disk',
  title: 'build disk: host safety and settings',
  run: async (t, f) => {
    t.section('settings');
    t.equal(DEFAULTS.storage.buildDisk.enabled, false, 'off by default');
    t.check(BuildDiskSchema.safeParse(DEFAULTS.storage.buildDisk).success, 'the defaults are valid');
    t.check(!BuildDiskSchema.safeParse({ ...ON, maxGb: 8 }).success, 'maxGb has a floor (16)');
    t.check(!BuildDiskSchema.safeParse({ ...ON, maxGb: 4096 }).success, 'maxGb has a ceiling (2048)');
    t.check(!BuildDiskSchema.safeParse({ ...ON, minFreeGb: 1 }).success, 'minFreeGb has a floor (5)');
    for (const bad of ['.git', 'Source', 'content', 'Config\\x', '..\\x', 'a\\..\\b', 'C:\\x', 'a/b', 'x.', '']) {
      t.check(buildDiskFolderProblem(bad) !== null, 'refused as an extra folder: "' + bad + '"');
    }
    for (const good of ['node_modules', 'obj', 'target\\debug', 'a.b-c_d']) {
      t.equal(buildDiskFolderProblem(good), null, 'accepted as an extra folder: "' + good + '"');
    }

    t.section('a project file cannot set it');
    const dirC = t.dir('work-bd');
    f.writeLocal(dirC, { storage: { buildDisk: { enabled: true } } });
    await t.throws(
      () => f.run({ cwd: dirC, trustConfig: true }),
      'storage is not allowed',
      'a .sandbox-config.json with storage.buildDisk is refused',
    );

    t.section('prepareBuildDisk: what the PC checks');
    const fresh = (name: string): { root: string; folder: string; image: string } => {
      const root = t.dir(name);
      return { root, ...buildDiskPaths(root) };
    };
    t.equal(
      prepareBuildDisk({ ...ON, enabled: false }, t.dir('off'), roomy),
      { mapping: null, note: null },
      'off: nothing',
    );
    t.check(!fs.existsSync(path.join(t.at('off'), 'build-disk')), 'off: no folder is made');

    const ok = fresh('ok');
    const plan = prepareBuildDisk(ON, ok.root, roomy);
    t.equal(
      plan.mapping,
      { host: ok.folder, guest: BUILD_DISK_IMAGES_GUEST, readOnly: false },
      'on: the folder is mapped read-write at C:\\AgentBuildDisk',
    );
    t.check(fs.statSync(ok.folder).isDirectory(), 'the folder was made');

    const kept = (p: ReturnType<typeof fresh>, why: string): void => {
      t.check(fs.existsSync(p.image) || fs.existsSync(p.folder), why + ': nothing was deleted');
    };

    const extra = fresh('extra');
    fs.mkdirSync(extra.folder);
    fs.writeFileSync(path.join(extra.folder, 'build.disk'), 'x');
    fs.writeFileSync(path.join(extra.folder, 'notes.txt'), 'x');
    const extraPlan = prepareBuildDisk(ON, extra.root, roomy);
    t.equal(extraPlan.mapping, null, 'an extra entry: not mapped');
    t.includes(extraPlan.note ?? '', 'unexpected files', 'an extra entry: says why');
    kept(extra, 'an extra entry');
    t.check(fs.existsSync(extra.image), 'an extra entry: the image is still there');

    const dirImage = fresh('dir-image');
    fs.mkdirSync(dirImage.image, { recursive: true });
    t.equal(prepareBuildDisk(ON, dirImage.root, roomy).mapping, null, 'a folder named build.disk: not mapped');

    // The oversized image is a SPARSE file (its real size stays a few KB; a dense one is 17+ GB and fills the drive).
    // It is skipped when the file cannot be made sparse or the drive lacks size + 5 GB, and always deleted again.
    const big = fresh('big');
    const bigSize = maxImageBytes(ON.maxGb) + 1;
    const room = freeBytesAt(big.root);
    if (room === null || room < bigSize + 5 * GIB) {
      t.skip(
        'oversized image (needs ' +
          Math.ceil(bigSize / GIB + 5) +
          ' GB free on the drive of ' +
          big.root +
          ', has ' +
          (room === null ? 'unknown' : (room / GIB).toFixed(1) + ' GB') +
          ')',
      );
    } else {
      fs.mkdirSync(big.folder);
      fs.writeFileSync(big.image, '');
      try {
        const sparse = spawnSync('C:\\Windows\\System32\\fsutil.exe', ['sparse', 'setflag', big.image], {
          windowsHide: true,
          timeout: 30_000,
        });
        if (sparse.status !== 0) {
          t.skip('oversized image (the file could not be made sparse: it would be written in full)');
        } else {
          fs.truncateSync(big.image, bigSize);
          const bigPlan = prepareBuildDisk(ON, big.root, roomy);
          t.equal(bigPlan.mapping, null, 'an oversized image: not mapped');
          t.check(fs.statSync(big.image).size === bigSize, 'an oversized image: left alone, never deleted');
        }
      } finally {
        fs.rmSync(big.root, { recursive: true, force: true });
      }
    }

    const low = fresh('low');
    const lowPlan = prepareBuildDisk(ON, low.root, { freeBytes: () => 10 * GIB });
    t.equal(lowPlan.mapping, null, 'low free space (under minFreeGb): not mapped');
    t.equal(prepareBuildDisk(ON, low.root, { freeBytes: () => null }).mapping, null, 'unknown free space: not mapped');
    t.check(
      prepareBuildDisk(ON, low.root, { freeBytes: () => ON.minFreeGb * GIB }).mapping !== null,
      'exactly minFreeGb free is enough',
    );

    const nearly = prepareBuildDisk(ON, low.root, { freeBytes: () => (ON.minFreeGb + 5) * GIB });
    t.check(
      nearly.mapping !== null && (nearly.note ?? '').includes('only grows'),
      'a drive near its limit still maps but the launch says so',
    );
    t.equal(prepareBuildDisk(ON, low.root, roomy).note, null, 'plenty of room: no note');
    const warnLine = buildDiskWarning({ maxGb: 100, minFreeGb: 30, imageBytes: 85 * GIB, freeGb: 400, guest: null });
    t.check(
      warnLine !== null &&
        buildDiskWarning({ maxGb: 100, minFreeGb: 30, imageBytes: 10 * GIB, freeGb: 35, guest: null }) !== null &&
        buildDiskWarning({ maxGb: 100, minFreeGb: 30, imageBytes: 10 * GIB, freeGb: 400, guest: null }) === null,
      'the status warns for a file over 80% of its limit and for a nearly full PC drive',
    );

    t.section("only this launch's word");
    const dataDir = t.dir('status-data');
    const runDir = new RunDir(dataDir);
    fs.mkdirSync(runDir.root, { recursive: true });
    const said = { state: 'ready', message: 'x', sizeGb: 1, usedGb: 1, bound: 2 };
    fs.writeFileSync(runDir.buildDiskFile, JSON.stringify({ ...said, launchId: 'old-launch' }));
    fs.writeFileSync(
      runDir.sandboxFile,
      JSON.stringify({
        phase: 'ready',
        launchId: 'new-launch',
        message: '',
        updatedAt: '1',
        workspaceHost: 'x',
        guestWorkspace: 'x',
        headless: false,
      }),
    );
    t.equal(currentBuildDiskStatus(dataDir, true), null, "an earlier launch's word is not shown");
    t.equal(currentBuildDiskStatus(dataDir, false), null, 'nothing runs: nothing is shown');
    fs.writeFileSync(runDir.buildDiskFile, JSON.stringify({ ...said, launchId: 'new-launch' }));
    t.check(currentBuildDiskStatus(dataDir, true)?.bound === 2, "this launch's word is shown");
    clearBuildDiskStatus(dataDir);
    t.check(!fs.existsSync(runDir.buildDiskFile), 'the launch clears the last word');

    const inUse = fresh('in-use');
    fs.mkdirSync(inUse.folder);
    fs.writeFileSync(inUse.image, 'image');
    const fd = fs.openSync(inUse.image, 'r');
    try {
      t.check(
        prepareBuildDisk(ON, inUse.root, roomy).mapping !== null,
        'an image held open by something else is still mapped',
      );
    } finally {
      fs.closeSync(fd);
    }
    t.check(fs.existsSync(inUse.image), 'in use: never deleted');

    // A junction in place of the folder (made on the local disk: mapped folders cannot hold links).
    const linked = fresh('linked');
    const target = t.dir('link-target');
    fs.writeFileSync(path.join(target, 'precious.txt'), 'mine');
    const mk = spawnSync(SYSTEM.cmd(), ['/c', 'mklink', '/J', linked.folder, target], { encoding: 'utf8' });
    if (mk.status === 0) {
      t.equal(prepareBuildDisk(ON, linked.root, roomy).mapping, null, 'a junction as the folder: not mapped');
      await t.throws(() => resetBuildDisk(linked.root, () => false), 'link', 'a junction as the folder: reset refuses');
      t.check(fs.existsSync(path.join(target, 'precious.txt')), 'the junction target is untouched');
    } else t.skip('a junction could not be made here');

    t.section('reset');
    const reset = fresh('reset');
    fs.mkdirSync(reset.folder);
    fs.writeFileSync(reset.image, 'image');
    fs.writeFileSync(path.join(reset.root, 'other.txt'), 'keep');
    await t.throws(
      () => resetBuildDisk(reset.root, () => true),
      'sandbox is running',
      'reset refuses while a sandbox runs',
    );
    t.check(fs.existsSync(reset.image), 'reset while running: the image stays');
    const done = resetBuildDisk(reset.root, () => false);
    t.equal([done.removed, done.bytes], [1, 5], 'reset removes the image and counts it');
    t.check(
      !fs.existsSync(reset.image) && fs.existsSync(path.join(reset.root, 'other.txt')),
      'only the build disk folder content went',
    );
    t.equal(
      resetBuildDisk(fresh('none').root, () => false),
      { removed: 0, bytes: 0 },
      'no folder: nothing to do',
    );

    t.section('the launch');
    const launchRoot = async (cfg: Config): Promise<ReturnType<typeof generateSandbox>> => {
      const run = await f.run({}, cfg);
      return generateSandbox({
        packageRoot: t.packageRoot,
        run,
        harnessArgs: [],
        probe: f.probe,
        buildDiskProbes: roomy,
      });
    };
    const off = await launchRoot(f.makeConfig());
    t.excludes(fs.readFileSync(off.wsbPath, 'utf8'), 'AgentBuildDisk', 'off: the .wsb has no build disk folder');
    t.excludes(
      fs.readFileSync(path.join(off.launchPath, 'session.json'), 'utf8'),
      'buildDisk',
      'off: session.json has no buildDisk',
    );
    const onCfg = f.makeConfig();
    onCfg.storage.buildDisk = { ...ON, folders: ['node_modules'] };
    const on = await launchRoot(onCfg);
    const wsb = fs.readFileSync(on.wsbPath, 'utf8');
    t.includes(wsb, '<SandboxFolder>C:\\AgentBuildDisk</SandboxFolder>', 'on: the .wsb maps C:\\AgentBuildDisk');
    t.check(
      on.mappings.filter((m) => m.guest === BUILD_DISK_IMAGES_GUEST && !m.readOnly).length === 1,
      'on: one read-write mapping of it',
    );
    const session = JSON.parse(fs.readFileSync(path.join(on.launchPath, 'session.json'), 'utf8')) as {
      buildDisk?: unknown;
    };
    t.equal(
      session.buildDisk,
      { maxGb: 16, minFreeGb: 30, folders: ['node_modules'], copyBinaries: true },
      'on: session.json carries only the limits, folders and copyBinaries',
    );

    t.section('the PC never opens the image');
    const dir = path.join(t.packageRoot, 'src', 'host', 'storage', 'build-disk');
    if (fs.existsSync(dir)) {
      const banned =
        /child_process|\bspawn|\bexec(Sync|File)?\b|openSync|readFileSync|readFile\b|createReadStream|createWriteStream|writeFile|copyFile|\brename|\bopen\(|\.ps1|virtdisk/;
      for (const name of fs.readdirSync(dir)) {
        const code = fs
          .readFileSync(path.join(dir, name), 'utf8')
          .split('\n')
          .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
          .join('\n');
        t.check(!banned.test(code), 'build-disk/' + name + ' never opens, reads, copies or runs anything on the image');
      }
    } else t.skip('the source folder is not next to the build (no source scan)');
  },
};
