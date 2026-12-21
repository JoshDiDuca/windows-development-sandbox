// The build disk inside the sandbox: which folders are bound, what an unclean end removes, and the Binaries copy back
// (pure, with temp folders); and a live run of the attach helper on a throwaway image
// (docs/design/build-disk-2026-12.md).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { diskFolder, fnv1a, isAllowed, outputFolders, type DirEntry } from '../guest/builddisk/plan.js';
import {
  attachOutcome,
  chkdskResult,
  effectiveState,
  pickState,
  remakeInstead,
  suspects,
} from '../guest/builddisk/recover.js';
import { copyBack } from '../guest/builddisk/copy-back.js';
import {
  buildProcesses,
  copyBackDelayMs,
  dotnetBuilds,
  dotnetCommandIsBuild,
  hasDotnet,
  writtenRecently,
} from '../guest/builddisk/build-running.js';
import { hasTrackedFiles } from '../guest/builddisk/git-tracked.js';
import { findOnPath } from '../core/util/index.js';
import { CSC } from './support/live.js';
import type { Suite } from './support/suite.js';

/** A project tree as { 'folder\\sub': ['file', 'dir/'] } (a trailing slash marks a folder). */
function listing(tree: Record<string, string[]>): (dir: string) => Promise<DirEntry[] | null> {
  return async (dir) => {
    const hit = tree[dir.replace(/^P\\?/, '')];
    return hit ? hit.map((n) => ({ name: n.replace(/\/$/, ''), dir: n.endsWith('/') })) : null;
  };
}

const rels = async (tree: Record<string, string[]>, extra: string[] = []): Promise<string[]> =>
  (await outputFolders('P', listing(tree), extra)).map((f) => f.rel).sort();

export const buildDiskGuestSuite: Suite = {
  name: 'build-disk-guest',
  title: 'build disk (sandbox side): folders to bind, recovery after an unclean end, Binaries copy back',
  run: async (t) => {
    t.section('which folders are bound');
    const game: Record<string, string[]> = {
      '': ['Game.uproject', 'Source/', 'Content/', 'Plugins/', 'Saved/', 'node_modules/', 'Intermediate/'],
      Plugins: ['Code/', 'Fab/', 'Group/'],
      'Plugins\\Code': ['Code.uplugin', 'Source/', 'Binaries/'],
      'Plugins\\Fab': ['Fab.uplugin', 'Binaries/'],
      'Plugins\\Group': ['Deep/'],
      'Plugins\\Group\\Deep': ['Deep.uplugin', 'Source/'],
    };
    const all = await rels(game);
    t.equal(
      all,
      [
        'Binaries',
        'DerivedDataCache',
        'Intermediate',
        'Plugins\\Code\\Binaries',
        'Plugins\\Code\\Intermediate',
        'Plugins\\Fab\\Intermediate',
        'Plugins\\Group\\Deep\\Binaries',
        'Plugins\\Group\\Deep\\Intermediate',
        'Saved\\Cooked',
        'Saved\\ShaderDebugInfo',
        'Saved\\StagedBuilds',
      ],
      'an Unreal project: its outputs, nested plugins, Binaries only for plugins with Source',
    );
    t.check(
      !(await rels({ ...game, '': ['Game.uproject', 'Source/'] })).some((r) => r.startsWith('Saved')),
      'Saved\\Cooked and the rest only when a Saved folder exists',
    );
    t.equal(
      await rels({ '': ['package.json', 'node_modules/'] }),
      [],
      'a project that is not Unreal binds nothing by itself',
    );
    t.equal(
      await rels({ '': ['package.json', 'node_modules/', 'build/'], build: ['out/'] }, [
        'node_modules',
        'build\\out',
        'nope',
        '.git',
        'Source',
        '..\\x',
      ]),
      ['build\\out', 'node_modules'],
      'extra folders: only valid names that exist; .git, Source and .. never',
    );
    t.check(
      !isAllowed('.git') &&
        !isAllowed('Source') &&
        !isAllowed('a\\..\\b') &&
        !isAllowed('C:\\x') &&
        !isAllowed('') &&
        isAllowed('Intermediate'),
      'forbidden names are refused',
    );
    const a = diskFolder('C:\\BuildDisk', 'C:\\Projects\\R\\Game', 'Binaries');
    t.check(
      a === diskFolder('C:\\BuildDisk', 'c:\\projects\\r\\game\\', 'Binaries') &&
        a !== diskFolder('C:\\BuildDisk', 'C:\\Projects\\R\\Other', 'Binaries') &&
        a.startsWith('C:\\BuildDisk\\p\\game-'),
      'a project keeps its folder on the disk (case and a trailing slash do not matter)',
      a,
    );
    t.equal(fnv1a(''), '811c9dc5', 'the hash is FNV-1a (the same as the cargo shim)');

    t.section('after an unclean end');
    const now = 1_000_000_000;
    const file = (p: string, ms: number, birth = ms, change = ms) => ({
      path: p,
      mtimeMs: ms,
      birthtimeMs: birth,
      ctimeMs: change,
    });
    const files = [
      file('old', now - 600_000),
      file('edge', now - 61_000),
      file('recent', now - 30_000),
      file('copied-with-old-mtime', now - 600_000, now - 10_000),
      file('changed-later', now - 600_000, now - 600_000, now + 5000),
    ];
    t.equal(suspects(files, { clean: true, flushedAt: now }), [], 'a clean close removes nothing');
    t.equal(
      suspects(files, { clean: false, flushedAt: now }),
      ['recent', 'copied-with-old-mtime', 'changed-later'],
      'an unclean one removes exactly the files whose write, creation or change time is newer than the flush minus a minute',
    );
    t.equal(suspects(files, null), [], 'no state at all: nothing is removed');
    t.equal(
      suspects(files, { clean: false, flushedAt: now }, now - 20_000),
      ['recent'],
      'a file newer than this boot is never removed',
    );
    const torn = effectiveState(null, now);
    t.check(
      torn !== null && !torn.clean && suspects(files, torn).length < files.length,
      'a torn state is judged by when the disk was last used, never "everything"',
    );
    t.check(effectiveState(null, null) === null, 'no sign the disk was used: recovery is skipped');
    const olderCopy = { clean: false, flushedAt: now - 100 };
    t.check(
      pickState(null, olderCopy) === olderCopy && pickState(olderCopy, { clean: false, flushedAt: now }) !== olderCopy,
      'the newest readable copy of the state wins; an unreadable newest copy falls back to the other',
    );
    t.check(
      remakeInstead(30_000, 40_000) && !remakeInstead(30_000, 100_000) && !remakeInstead(10, 20),
      'a big disk that would lose more than half its files is made new; small ones are cleaned',
    );
    t.check(
      attachOutcome(7, 1) === 'retry' &&
        attachOutcome(7, 5) === 'withoutDisk' &&
        attachOutcome(32, 1) === 'withoutDisk' &&
        attachOutcome(6, 1) === 'withoutDisk' &&
        attachOutcome(8, 1) === 'remake' &&
        attachOutcome(5, 1) === 'chkdsk' &&
        attachOutcome(5, 1, 'fixed') === 'ready' &&
        attachOutcome(5, 1, 'damaged') === 'remake' &&
        attachOutcome(5, 1, 'unknown') === 'withoutDisk' &&
        attachOutcome(9, 1) === 'retry' &&
        attachOutcome(9, 3) === 'withoutDisk' &&
        chkdskResult(3) === 'damaged' &&
        chkdskResult(-1) === 'unknown',
      'an image in use is retried and never deleted; only proven damage makes it new',
    );
    t.check(
      ![1, 2, 6, 7, 9, 32, -1].some((c) => attachOutcome(c, 9) === 'remake'),
      'no other answer ever remakes the image',
    );

    t.section('git-tracked folders stay');
    const git = findOnPath(['git.exe']);
    if (!git) t.skip('tracked folders (no git.exe on PATH)');
    else {
      const repo = t.dir('tracked-repo');
      const g = (...args: string[]): void => void spawnSync(git, ['-C', repo, ...args], { windowsHide: true });
      g('init', '-q');
      for (const rel of ['Binaries/kept.dll', 'Intermediate/x.obj']) {
        fs.mkdirSync(path.join(repo, path.dirname(rel)), { recursive: true });
        fs.writeFileSync(path.join(repo, rel), 'x');
      }
      g('add', 'Binaries/kept.dll');
      t.equal(
        await hasTrackedFiles(git, path.join(repo, 'Binaries')),
        true,
        'a folder with a tracked file is not bound',
      );
      t.equal(await hasTrackedFiles(git, path.join(repo, 'Intermediate')), false, 'an untracked folder may be bound');
      t.equal(
        await hasTrackedFiles(git, path.join(repo, 'Missing')),
        false,
        'a folder that is not there holds nothing tracked',
      );
      t.equal(
        await hasTrackedFiles(path.join(repo, 'no-git.exe'), path.join(repo, 'Intermediate')),
        true,
        'when git cannot run, the folder stays on the share',
      );
      const loose = t.dir('tracked-norepo');
      t.equal(
        await hasTrackedFiles(git, path.join(loose, 'Binaries')),
        false,
        'no repository at all: nothing is tracked',
      );
    }

    t.section('a running build');
    const listing = [
      '"System","4","Services","0","140 K"',
      '"UnrealBuildTool.exe","1200","Console","1","90,000 K"',
      '"cl.exe","1300","Console","1","40,000 K"',
      '"CL.EXE","1301","Console","1","40,000 K"',
      '"node.exe","1400","Console","1","50,000 K"',
      '"clippy.exe","1600","Console","1","1 K"',
    ].join('\r\n');
    t.equal(buildProcesses(listing), ['cl', 'unrealbuildtool'], 'build programs are found once, case does not matter');
    t.equal(
      buildProcesses('"node.exe","1","Console","1","1 K"\r\n"claude.exe","2","Console","1","1 K"'),
      [],
      'agents and dev servers are no build',
    );
    t.equal(buildProcesses(''), [], 'an empty list is no build');
    t.check(
      hasDotnet('"dotnet.exe","9","Console","1","1 K"') && !hasDotnet('"dotnetfoo.exe","9","Console","1","1 K"'),
      'a dotnet process is noticed (its command line is then read)',
    );
    const isBuild = (line: string): boolean => dotnetCommandIsBuild(line);
    t.check(
      isBuild(
        '"C:\\Program Files\\dotnet\\dotnet.exe" "C:\\UE\\Engine\\Binaries\\DotNET\\UnrealBuildTool\\UnrealBuildTool.dll" X Win64',
      ) &&
        isBuild('dotnet build -c Release') &&
        isBuild('"C:\\dotnet\\dotnet.exe" test --no-build') &&
        isBuild('dotnet -d publish') &&
        isBuild('"C:\\dotnet\\dotnet.exe" exec "C:\\sdk\\MSBuild.dll" a.sln') &&
        !isBuild('"C:\\dotnet\\dotnet.exe" "C:\\sdk\\MSBuild.dll" /nodemode:1 /nodeReuse:true') &&
        !isBuild('dotnet build-server shutdown') &&
        !isBuild('"C:\\dotnet\\dotnet.exe" C:\\ext\\Microsoft.CodeAnalysis.LanguageServer.dll --stdio') &&
        !isBuild('dotnet tool run foo') &&
        !isBuild(''),
      'a dotnet command line is a build for UnrealBuildTool, MSBuild and build/test/publish only, never an idle node or a language server',
    );
    t.equal(dotnetBuilds('dotnet build\r\n\r\ndotnet x.dll\r\n').length, 1, 'only the build lines count');
    t.check(
      writtenRecently(100_000, 130_000) && !writtenRecently(100_000, 160_000) && !writtenRecently(0, 1_000),
      'a write in the last 60 s is recent',
    );
    const gate = (sinceWriteMs: number, building: boolean): number =>
      copyBackDelayMs({ quietMs: 15_000, sinceWriteMs, building, recheckMs: 30_000 });
    t.check(
      gate(60_000, true) === 30_000 &&
        gate(1_000, false) === 14_000 &&
        gate(60_000, false) === 0 &&
        gate(1_000, true) === 30_000,
      'copy back waits while a build runs, however quiet the folder is, and runs only when quiet with no build',
    );

    t.section('copy back');
    const disk = t.dir('cb-disk');
    const share = t.dir('cb-share');
    const put = (root: string, rel: string, text: string, ageMs: number): string => {
      const f = path.join(root, rel);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, text);
      const when = new Date(Date.now() - ageMs);
      fs.utimesSync(f, when, when);
      return f;
    };
    put(disk, 'Win64\\Game.dll', 'new build', 60_000);
    put(disk, 'Win64\\Game.modules', 'new manifest', 60_000);
    put(disk, 'Win64\\Same.dll', 'same', 60_000);
    put(disk, 'Win64\\Same.dll.bdtmp-ab', 'ours', 60_000);
    put(disk, 'Newer\\Pc.dll', 'old sandbox build', 120_000);
    put(disk, 'Fresh\\Wip.dll', 'still being written', 100);
    put(disk, 'Fresh\\Other.dll', 'waits with its folder', 60_000);
    put(share, 'Win64\\Game.dll', 'old build!!', 90_000);
    put(share, 'Win64\\Game.modules', 'old manifest', 90_000);
    put(share, 'Win64\\Same.dll', 'same', 60_000);
    put(share, 'Win64\\Left.dll.bdtmp-cd', 'leftover temp', 60_000);
    put(share, 'Win64\\Back.dll.bdold-ef', 'the old file of a killed copy', 60_000);
    put(share, 'Newer\\Pc.dll', 'the PC built this later', 30_000);
    const mine = put(share, 'Mine.txt', 'the owner file', 60_000);
    const options = { quietMs: 5000, maxFiles: 100, maxCopies: 100, memo: new Map<string, string>() };
    const first = await copyBack(disk, share, options);
    const read = (rel: string): string => fs.readFileSync(path.join(share, rel), 'utf8');
    t.check(
      first.copied === 2 && first.fresh === 1 && first.failed === 0,
      'a folder is copied whole',
      JSON.stringify(first),
    );
    t.equal(
      read('Win64\\Game.dll') + '|' + read('Win64\\Game.modules'),
      'new build|new manifest',
      'DLL and manifest both arrive',
    );
    t.equal(
      read('Newer\\Pc.dll'),
      'the PC built this later',
      'a share file newer than the disk file is never overwritten',
    );
    t.check(!fs.existsSync(path.join(share, 'Fresh')), 'a folder with a file still being written waits as a whole');
    t.equal(
      read('Win64\\Back.dll'),
      'the old file of a killed copy',
      'an old file left aside by a killed copy is put back',
    );
    t.equal(
      fs.readdirSync(path.join(share, 'Win64')).sort(),
      ['Back.dll', 'Game.dll', 'Game.modules', 'Same.dll'],
      'no temp or aside file is left on the share',
    );
    t.check(fs.readFileSync(mine, 'utf8') === 'the owner file', 'a file only the share has is never deleted');
    const second = await copyBack(disk, share, options);
    t.check(second.copied === 0, 'a second pass copies nothing', JSON.stringify(second));
    fs.rmSync(disk, { recursive: true, force: true });
    fs.mkdirSync(disk);
    const empty = await copyBack(disk, share, options);
    t.check(
      empty.copied === 0 && fs.existsSync(mine) && fs.existsSync(path.join(share, 'Win64', 'Game.dll')),
      'an empty disk folder deletes nothing on the share',
    );
    put(disk, 'A\\a.dll', 'a', 60_000);
    put(disk, 'B\\b.dll', 'b', 60_000);
    const capped = await copyBack(disk, t.dir('cb-capped'), { quietMs: 0, maxFiles: 100, maxCopies: 1 });
    t.check(capped.copied === 1 && capped.capped, 'a pass stops at its limit (between folders) and says so');
  },
};

export const liveBuildDiskSuite: Suite = {
  name: 'live-build-disk',
  title: 'live: BuildDisk.exe on a throwaway image (attach, remount, bind, unbind)',
  live: true,
  run: (t) => {
    if (process.platform !== 'win32' || !fs.existsSync(CSC)) {
      t.skip('build disk helper (needs Windows and the .NET Framework compiler)');
      return;
    }
    // Attaching a disk needs the administrator; without it nothing here can run (and nothing is left behind).
    if (spawnSync('C:\\Windows\\System32\\fltmc.exe', [], { windowsHide: true }).status !== 0) {
      t.skip('build disk helper (not running as the administrator)');
      return;
    }
    const tools = t.dir('bd-tools');
    const exe = path.join(tools, 'BuildDisk.exe');
    const built = spawnSync(
      CSC,
      ['/nologo', '/optimize', '/out:' + exe, path.join(t.packageRoot, 'sandbox', 'csharp', 'BuildDisk.cs')],
      {
        encoding: 'utf8',
      },
    );
    t.check(built.status === 0, 'BuildDisk.cs compiles with the .NET Framework compiler', built.stdout + built.stderr);
    if (built.status !== 0) return;
    const mount = t.dir('bd-mount');
    const image = path.join(t.dir('bd-image'), 'test.disk');
    const env = { ...process.env, AGENT_BUILD_DISK_TEST: '1', AGENT_BUILD_DISK_MOUNT: mount };
    const helper = (...args: string[]): { code: number | null; out: string } => {
      const r = spawnSync(exe, args, { env, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
      return { code: r.status, out: r.stdout };
    };
    const share = path.join(t.dir('bd-share'), 'Out');
    let attached = false;
    try {
      const first = helper('attach', image, mount, '1', '1');
      attached = first.code === 0;
      t.check(
        attached && first.out.includes('"created":true'),
        'a new image is made, formatted and mounted',
        first.out,
      );
      if (!attached) return;
      fs.writeFileSync(path.join(mount, 'hello.txt'), 'hi');
      t.check(
        helper('flush', mount).code === 0 && helper('dirty', mount).code === 0,
        'the volume flushes and is not dirty',
      );
      t.check(helper('attach', image, mount, '1', '1').code === 2, 'a mount folder that is not empty is refused');
      t.check(helper('detach', image, mount).code === 0, 'a clean detach');
      attached = false;
      const again = helper('attach', image, mount, '1', '1');
      attached = again.code === 0;
      t.check(
        attached && again.out.includes('"created":false'),
        'the same image attaches again without being formatted',
        again.out,
      );
      t.equal(fs.readFileSync(path.join(mount, 'hello.txt'), 'utf8'), 'hi', 'the file is still on the disk');
      // A really bound folder: the share folder shows the disk, and the share's own file comes back after the unbind.
      fs.mkdirSync(share, { recursive: true });
      fs.writeFileSync(path.join(share, 'old.txt'), 'old');
      const target = path.join(mount, 'p', 'x');
      fs.mkdirSync(target, { recursive: true });
      t.check(helper('bind', share, 'C:\\Windows').code === 2, 'a target outside the disk is refused');
      const bound = helper('bind', share, target);
      t.check(
        bound.code === 0 && fs.readdirSync(share).length === 0,
        'the bound folder shows the disk (empty)',
        bound.out,
      );
      fs.writeFileSync(path.join(share, 'new.txt'), 'new');
      t.check(fs.existsSync(path.join(target, 'new.txt')), 'a file written there lands on the disk');
      t.check(helper('bind', share, target).code === 0, 'binding twice is fine');
      t.check(helper('unbind', share).code === 0 && helper('unbind', share).code === 0, 'unbinding twice is fine');
      t.equal(fs.readdirSync(share), ['old.txt'], 'after the unbind the share folder is as it was');
      t.check(helper('backing', share).code === 4, 'a folder that is not on a shared folder has no copy-back path');
      // A folder on a mapped (shared) folder: its real path is the vmsmb device, and it shows the same files.
      const mapped = helper('backing', t.packageRoot);
      if (mapped.code === 4) t.skip('backing of a mapped folder (the repository is not on a shared folder here)');
      else {
        const line = mapped.out.trim();
        t.check(
          mapped.code === 0 &&
            line.startsWith('\\\\?\\GLOBALROOT\\Device\\vmsmb\\') &&
            fs.existsSync(path.join(line, 'package.json')),
          "a mapped folder's real path opens the same project files",
          mapped.out,
        );
      }
    } finally {
      if (attached) helper('detach', image, mount);
      fs.rmSync(image, { force: true });
      t.check(!fs.existsSync(image), 'the throwaway image is gone again');
    }
  },
};
