// pcInstalls (this PC's games, engines and editors, read-only in the sandbox): where each one appears, what is
// refused, that a project file can never ask for them, and the launch writing them into the .wsb and session.json
// (paths in the sandbox only). Also the new toolchains' detection: markers, what one brings along, licence gates, and
// that a project can never accept a licence for you. Temp folders and fake sources only.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS } from '../core/config/index.js';
import { decideToolchains, LICENSED_TOOLCHAINS } from '../core/detect/index.js';
import { applyOverrides, normalizeOverrides, OFF_IS_SAFER } from '../core/local-config/index.js';
import { LocalOverridesSchema } from '../core/schema/index.js';
import {
  bytesOfGb,
  emptyCache,
  planTrim,
  scanCache,
  scanCacheAsync,
  trimCache,
  trimCacheAsync,
  trimmedRecently,
  TRIM_EVERY_MS,
} from '../shared/io/index.js';
import { pcDdcDir } from '../host/pc-installs/unreal-ddc.js';
import { discoverPcInstalls, type PcInstallSource } from '../host/pc-installs/index.js';
import { generateSandbox } from '../host/launch/index.js';
import { isValidGuestPath, PC_INSTALLS_GUEST, type PcInstall } from '../shared/paths/index.js';
import { NOT_READY } from '../shared/readiness.js';
import type { Suite } from './support/suite.js';

const PC = { localAppData: '', appData: '', programData: '' };

export const pcInstallsSuite: Suite = {
  name: 'pc-installs',
  title: "this PC's installs mapped read-only; new toolchains' markers, implications and licence gates",
  run: async (t, f) => {
    t.section('placing them');
    const game = t.dir('pc-games', 'Spacewar');
    const engine = t.dir('pc-engines', 'UE_5.4');
    const installs = (items: PcInstall[]): PcInstallSource => ({
      kind: 'steam-game',
      setting: 'steamGames',
      find: () => items,
    });
    const steam = installs([
      { kind: 'steam-game', id: '480', name: 'Spacewar', host: game, guest: '' },
      { kind: 'steam-game', id: '481', name: 'Gone', host: path.join(game, 'missing'), guest: '' },
      { kind: 'steam-game', id: '..', name: 'Climber', host: game, guest: '' },
    ]);
    const unreal: PcInstallSource = {
      kind: 'unreal',
      setting: 'unrealEngines',
      find: () => [
        { kind: 'unreal', id: 'UE_5.4', name: 'Unreal Engine 5.4', version: '5.4', host: engine, guest: '' },
      ],
    };
    const settings = { ...DEFAULTS.pcInstalls, steamGames: [480, 481], unrealEngines: true as const };
    const found = discoverPcInstalls(
      settings,
      { packageRoot: t.packageRoot, storageRoot: f.baseConfig.storage.root, sources: [steam, unreal] },
      PC,
    );
    t.equal(
      found.mappings.map((m) => [m.guest, m.readOnly]),
      [
        [PC_INSTALLS_GUEST + '\\steam\\480', true],
        [PC_INSTALLS_GUEST + '\\unreal\\UE_5.4', true],
      ],
      'each one appears read-only under C:\\PcInstalls by its kind and id',
    );
    t.check(
      found.notes.some((n) => n.includes('Gone')) && found.notes.some((n) => n.includes('Climber')),
      'a folder that is not there, or an id that is not a folder name, is left out with a note',
    );
    t.check(
      !JSON.stringify(found.manifest).includes(game) &&
        found.manifest.items.every((i) => i.guest.startsWith(PC_INSTALLS_GUEST)),
      'the manifest for the sandbox holds no path of this PC',
    );
    t.equal(
      discoverPcInstalls(
        DEFAULTS.pcInstalls,
        { packageRoot: t.packageRoot, storageRoot: f.baseConfig.storage.root, sources: [steam] },
        PC,
      ).mappings,
      [],
      'off by default: nothing is looked for',
    );
    const unsafe = installs([
      { kind: 'steam-game', id: '1', name: 'Storage', host: f.baseConfig.storage.root, guest: '' },
    ]);
    t.check(
      discoverPcInstalls(
        { ...settings, unrealEngines: false },
        { packageRoot: t.packageRoot, storageRoot: f.baseConfig.storage.root, sources: [unsafe] },
        PC,
      ).mappings.length === 0,
      "this tool's own folders are refused like any other mapping",
    );
    t.check(!isValidGuestPath('C:\\PcInstalls\\mine'), 'no other mapping may use C:\\PcInstalls');

    t.section('yours only');
    t.check(!('pcInstalls' in LocalOverridesSchema.shape), 'a project file has no pcInstalls');
    await t.throws(
      () => normalizeOverrides({ pcInstalls: { steamGames: true } }, f.workA, 'project'),
      'not valid',
      'a project file asking for them is refused',
    );

    t.section('the launch');
    const run = await f.run({}, f.makeConfig());
    const launched = generateSandbox({
      packageRoot: t.packageRoot,
      run,
      harnessArgs: [],
      probe: f.probe,
      pcLanguages: [],
      pcInstalls: { mappings: found.mappings, manifest: found.manifest },
    });
    const wsb = fs.readFileSync(launched.wsbPath, 'utf8');
    const session = f.readJson<{ pcInstalls?: { items: { guest: string; id: string }[] } }>(launched.sessionPath);
    t.check(wsb.includes(game) && wsb.includes(PC_INSTALLS_GUEST + '\\steam\\480'), 'the .wsb maps them');
    t.check(
      session.pcInstalls?.items.map((i) => i.id).join() === '480,UE_5.4' &&
        !JSON.stringify(session.pcInstalls).includes(game),
      'session.json lists them by their place in the sandbox only',
    );

    t.section('detection of the new toolchains');
    // These toolchains are hidden until written (NOT_READY); their detection rules are tested as if they were ready.
    const hidden = [...NOT_READY.toolchains];
    (NOT_READY.toolchains as unknown as string[]).length = 0;
    const tc = structuredClone(DEFAULTS.toolchains);
    const decide = (entries: string[], hints = {}, settingsOf = tc) => decideToolchains(settingsOf, entries, [], hints);
    const godot = decide(['project.godot']);
    const steamApp = decide(['steam_appid.txt']);
    const unity = decide(['ProjectSettings/ProjectVersion.txt']);
    t.check(
      godot.godot.on && steamApp.steam.on && decide(['src/Main.kt']).java.on,
      'project.godot, steam_appid.txt and *.kt turn their toolchains on',
    );
    t.check(
      !unity.unity.on && unity.unity.reason.includes('toolchains.unity.acceptLicense'),
      'Unity is licensed: "auto" waits for acceptLicense and says so',
    );
    const flutter = decide([], { flutter: 'pubspec.yaml uses Flutter' });
    t.check(
      flutter.flutter.on &&
        !flutter.android.on &&
        flutter.android.reason.includes('Flutter') &&
        flutter.android.reason.includes('acceptLicense') &&
        !flutter.java.on,
      'Flutter would bring the Android SDK, but not before its licence is accepted (and no JDK then)',
    );
    const accepted = structuredClone(tc);
    accepted.android.acceptLicense = true;
    const flutterOk = decide([], { reactNative: 'package.json uses react-native' }, accepted);
    t.check(
      flutterOk.android.on && flutterOk.java.on && flutterOk.java.reason.includes('JDK'),
      'React Native brings the Android SDK, and the Android SDK a JDK',
    );
    const godotNet = structuredClone(tc);
    godotNet.godot.dotnet = true;
    t.check(decide(['project.godot'], {}, godotNet).dotnet.on, "Godot's .NET build brings .NET");
    const fivem = decide(['fxmanifest.lua']);
    t.check(!fivem.fivem.on && fivem.fivem.reason.includes('fivem.acceptLicense'), 'the FiveM server is licensed too');
    (NOT_READY.toolchains as unknown as string[]).push(...hidden);

    t.section('a project never accepts a licence or shares a sign-in');
    t.check(
      LICENSED_TOOLCHAINS.every((n) => OFF_IS_SAFER.includes('toolchains.' + n + '.acceptLicense')) &&
        OFF_IS_SAFER.includes('accounts.epic.share') &&
        OFF_IS_SAFER.includes('accounts.appstore.share'),
      'every acceptLicense and every share is a protection a project can only turn off',
    );
    const mine = structuredClone(DEFAULTS);
    const merged = applyOverrides(
      mine,
      normalizeOverrides(
        {
          toolchains: {
            unity: { acceptLicense: true },
            msvc: { acceptLicense: true },
            android: { acceptLicense: true },
          },
        },
        f.workA,
        'project',
      ),
    );
    t.check(
      !merged.toolchains.unity.acceptLicense &&
        !merged.toolchains.msvc.acceptLicense &&
        !merged.toolchains.android.acceptLicense,
      'a project asking to accept a licence leaves it unaccepted',
    );

    t.section("this PC's derived data cache and the size caps");
    const pcOf = (extra: object): Parameters<typeof pcDdcDir>[0] => ({
      localAppData: '',
      appData: '',
      programData: '',
      ...extra,
    });
    const made: string[] = [];
    const files = { isDir: (d: string) => made.includes(d), mkdirp: (d: string) => void made.push(d) };
    const byVar = pcDdcDir(pcOf({ env: { 'UE-LocalDataCachePath': 'D:\\UE\\DDC' } }), files);
    t.equal(
      'dir' in byVar ? byVar.dir : '',
      'D:\\UE\\DDC',
      'UE-LocalDataCachePath on the PC names the shared folder (created when missing)',
    );
    const bySaved = pcDdcDir(pcOf({ userVariable: () => 'E:\\Cache' }), files);
    t.equal('dir' in bySaved ? bySaved.dir : '', 'E:\\Cache', 'the saved user variable counts too');
    const byDefault = pcDdcDir(pcOf({ localAppData: 'C:\\Users\\me\\AppData\\Local' }), files);
    t.equal(
      'dir' in byDefault ? byDefault.dir : '',
      'C:\\Users\\me\\AppData\\Local\\UnrealEngine\\Common\\DerivedDataCache',
      'without the variable: the default folder in local app data',
    );
    t.check(
      'problem' in pcDdcDir(pcOf({ env: { 'UE-LocalDataCachePath': 'relative\\x' } }), files),
      'a relative variable is refused',
    );
    t.check(
      'problem' in pcDdcDir(pcOf({}), files),
      'no variable and no local app data: a problem, so the sandbox keeps its own',
    );
    const mapped = discoverPcInstalls(
      { ...DEFAULTS.pcInstalls },
      { packageRoot: t.packageRoot, storageRoot: f.baseConfig.storage.root, unrealDdc: true },
      pcOf({ env: { 'UE-LocalDataCachePath': t.dir('pc-ddc') } }),
    );
    const ddc = mapped.mappings.find((m) => m.guest === PC_INSTALLS_GUEST + '\\unreal\\DDC');
    t.check(ddc !== undefined && !ddc.readOnly, 'the cache maps at C:\\PcInstalls\\unreal\\DDC');

    const DAY = 86400000;
    const now = Date.now();
    const cf = (name: string, mb: number, daysAgo: number): { path: string; bytes: number; usedMs: number } => ({
      path: name,
      bytes: mb * 1048576,
      usedMs: now - daysAgo * DAY,
    });
    const plan = planTrim([cf('old', 1, 40), cf('a', 10, 5), cf('b', 10, 3), cf('c', 10, 1)], {
      maxBytes: 20 * 1048576,
      maxAgeMs: 30 * DAY,
      now,
    });
    t.equal(
      plan.map((f) => f.path),
      ['old', 'a'],
      'trim: files unused for 30 days go, then the least recently used until it fits',
    );
    const cacheDir = t.dir('ddc-trim');
    for (const [name, mb, daysAgo] of [
      ['old.bin', 1, 40],
      ['mid.bin', 3, 5],
      ['new.bin', 3, 1],
    ] as const) {
      const file = path.join(cacheDir, 'sub', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.alloc(mb * 1048576));
      const when = new Date(Date.now() - daysAgo * DAY);
      fs.utimesSync(file, when, when);
    }
    const trimmed = trimCache(cacheDir, { maxBytes: 4 * 1048576, maxAgeMs: 30 * DAY, now: Date.now() });
    t.check(
      trimmed.removedFiles === 2 &&
        !fs.existsSync(path.join(cacheDir, 'sub', 'old.bin')) &&
        !fs.existsSync(path.join(cacheDir, 'sub', 'mid.bin')) &&
        fs.existsSync(path.join(cacheDir, 'sub', 'new.bin')),
      'trimCache deletes the old and least recently used files only',
      JSON.stringify(trimmed),
    );
    const asyncDir = t.dir('ddc-trim-async');
    for (const [name, mb, daysAgo] of [
      ['old.bin', 1, 40],
      ['mid.bin', 3, 5],
      ['new.bin', 3, 1],
    ] as const) {
      const file = path.join(asyncDir, 'a', 'b', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.alloc(mb * 1048576));
      const when = new Date(Date.now() - daysAgo * DAY);
      fs.utimesSync(file, when, when);
    }
    const scanned = await scanCacheAsync(asyncDir);
    const trimmedAsync = await trimCacheAsync(asyncDir, { maxBytes: 4 * 1048576, maxAgeMs: 30 * DAY, now: Date.now() });
    t.check(
      scanned.files.length === 3 &&
        scanned.bytes === 7 * 1048576 &&
        trimmedAsync.removedFiles === 2 &&
        fs.existsSync(path.join(asyncDir, 'a', 'b', 'new.bin')) &&
        !fs.existsSync(path.join(asyncDir, 'a', 'b', 'mid.bin')),
      'the boot trim (async, paced) scans nested folders and deletes the same files as trimCache',
      JSON.stringify(trimmedAsync),
    );
    const stamp = path.join(t.dir('trim-stamp'), 'stamp');
    const freshBefore = trimmedRecently(stamp, Date.now());
    fs.writeFileSync(stamp, 'x');
    t.check(
      !freshBefore && trimmedRecently(stamp, Date.now()) && !trimmedRecently(stamp, Date.now() + TRIM_EVERY_MS + 1000),
      'kept caches are trimmed at most once a day (no stamp: trim; fresh stamp: skip; day-old stamp: trim)',
    );
    t.equal(bytesOfGb(1), 1073741824, 'a GB is 1024^3 bytes');
    const outside = t.dir('ddc-outside');
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'x');
    let linked = false;
    try {
      fs.symlinkSync(outside, path.join(cacheDir, 'link'), 'junction');
      linked = true;
    } catch {
      // No links on this folder: the check below still holds for plain files.
    }
    const cleared = emptyCache(cacheDir);
    t.check(
      fs.existsSync(path.join(outside, 'keep.txt')) && fs.readdirSync(cacheDir).length === 0 && cleared.problems === 0,
      'emptyCache empties the folder and never follows a link' + (linked ? '' : ' (no link could be made here)'),
    );
    t.check(
      scanCache(path.join(cacheDir, 'missing')).files.length === 0,
      'a missing cache folder is empty, not an error',
    );
  },
};
