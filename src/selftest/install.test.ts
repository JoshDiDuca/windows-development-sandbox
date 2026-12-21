// scripts/install.ps1: it parses under Windows PowerShell 5.1 and writes the same shims as shimText() in
// src/host/install/shims.ts. Nothing is installed: the script prints a shim with -PrintShim and stops.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  InstallLayout,
  REMOVED_COMMANDS,
  installRescue,
  rescueGeneration,
  rescueShimText,
  shimText,
} from '../host/install/index.js';
import { nativeScript } from '../host/native.js';
import { SYSTEM } from '../shared/system.js';
import { runProcess } from './support/spawn.js';
import type { Suite } from './support/suite.js';
import type { Harness } from './support/harness.js';

/** The text install.ps1 writes for one shim, run by powershell.exe as a script file. */
function printedShim(script: string, kind: 'cmd' | 'sh', name: string, target?: string): string {
  const spec = kind + ':' + name + (target ? ':' + target : '');
  const run = spawnSync(
    SYSTEM.powershell(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-PrintShim', spec],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  return run.status === 0 ? run.stdout : 'exit ' + run.status + ': ' + run.stderr;
}

function installerText(t: Harness, script: string): void {
  t.section('install.ps1');
  const source = fs.readFileSync(script, 'utf8');
  t.check(/^\[CmdletBinding\(/m.test(source) && /^param\(/m.test(source), 'it starts with the options (param block)');
  t.check(
    !/[^\x00-\x7f]/.test(source),
    'it is plain ASCII (Windows PowerShell 5.1 reads a file without a BOM as ANSI)',
  );
  t.check(source.includes('\r\n') && !/[^\r]\n/.test(source), 'it has Windows line endings');

  const parse = spawnSync(SYSTEM.powershell(), nativeScript('check-syntax.ps1', ['-Path', script]), {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
  t.equal(parse.status, 0, 'it parses under the PowerShell 5.1 parser' + (parse.stderr ? ': ' + parse.stderr : ''));

  t.section('install.ps1: the storage helper (installs for everyone only)');
  t.check(
    /\[switch\]\$ContainedStorageHelper,/.test(source) &&
      /\[switch\]\$NoContainedStorageHelper,/.test(source) &&
      source.includes("$env:WDS_STORAGEHELPER -eq '1'"),
    'it has -ContainedStorageHelper / -NoContainedStorageHelper (and WDS_STORAGEHELPER)',
  );
  const helperStep = source.slice(source.indexOf('# 8b.'), source.indexOf('# 9. Automatic updates'));
  t.check(
    helperStep.includes('if ($machine) {') &&
      helperStep.includes('set-storage-helper.ps1') &&
      helperStep.includes('-Install -GroupSid $groupSid -InstallRoot $toolFolder'),
    'the helper is installed by its own script, only for an install for everyone, for the group',
  );
  t.check(
    helperStep.includes("Ask 'Install a small Windows service") && helperStep.includes('$record.storageHelper'),
    'asked once (default no), then the answer in install.json is kept',
  );
  t.check(
    source.includes('storageHelper = [bool]$helperOn') &&
      /'staging', 'helper', 'rescue', 'active-version'/.test(source),
    'install.json records it, and uninstall removes the helper folder',
  );
  t.check(
    /if \(\$machine\) \{ Remove-StorageHelper/.test(source),
    'uninstall stops and deletes the service (and dismounts what it mounted) first',
  );

  t.section('install.ps1: the shims equal shimText()');
  const cases: [string, string | undefined][] = [
    ['sandbox', undefined],
    ['claude-sbx', 'dist/bin/claude-sbx.js'],
    ['sbx-show', undefined],
  ];
  for (const [name, target] of cases)
    for (const kind of ['cmd', 'sh'] as const)
      t.equal(
        printedShim(script, kind, name, target),
        shimText(name, kind, target),
        name + '.' + kind + ' is identical',
      );
  t.section('install.ps1 and package.json: the commands');
  const bin = (JSON.parse(fs.readFileSync(path.join(t.packageRoot, 'package.json'), 'utf8')) as { bin: object }).bin;
  t.equal(
    Object.keys(bin).sort(),
    ['sandbox', 'windows-development-sandbox'],
    'the package declares only those commands',
  );
  t.equal(
    Object.keys(REMOVED_COMMANDS).filter((name) => !source.includes("'" + name + "'")),
    [],
    'the installer removes the shim of every removed command',
  );
  t.includes(printedShim(script, 'cmd', 'x y'), 'exit', 'a name that is not a command name is refused');
}

/** The rescue shim text and the rescue copy rules (a copy of the same or newer generation is never replaced). */
function rescueUnits(t: Harness, script: string): void {
  t.section('the rescue copy');
  const printed = spawnSync(
    SYSTEM.powershell(),
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-PrintShim', 'rescue'],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  t.equal(printed.stdout, rescueShimText(), 'sandbox-rescue.cmd is identical in the installer and in the program');
  t.equal(
    [
      rescueGeneration('x\r\n# rescue-generation: 3\r\ny'),
      rescueGeneration('# rescue-generation: x'),
      rescueGeneration(''),
    ],
    [3, null, null],
    'the generation is read from its line',
  );
  t.check(rescueGeneration(fs.readFileSync(script, 'utf8')) !== null, 'the installer carries a rescue-generation line');

  const root = t.dir('rescue copy root');
  const layout = InstallLayout.at(root, 'user');
  const put = (version: string, generation: number | null): void => {
    const text =
      generation === null ? '# no generation\r\n' : '# rescue-generation: ' + generation + '\r\n# ' + version;
    t.write(path.join(layout.packageDir(version), 'scripts', 'install.ps1'), text);
  };
  put('9.0.1', 1);
  put('9.0.2', 2);
  put('9.0.3', 1);
  put('9.0.4', null);
  const copy = path.join(root, 'rescue', 'install.ps1');
  const shim = path.join(root, 'bin', 'sandbox-rescue.cmd');
  installRescue(layout, '9.0.1');
  t.check(
    fs.readFileSync(copy, 'utf8').includes('9.0.1') && fs.readFileSync(shim, 'utf8') === rescueShimText(),
    'the first copy is made, with its shim',
  );
  installRescue(layout, '9.0.2');
  t.check(fs.readFileSync(copy, 'utf8').includes('9.0.2'), 'a newer generation replaces it');
  const older = installRescue(layout, '9.0.3');
  t.check(!older.copied && fs.readFileSync(copy, 'utf8').includes('9.0.2'), 'an older generation never replaces it');
  const none = installRescue(layout, '9.0.4');
  t.check(
    !none.copied && fs.readFileSync(copy, 'utf8').includes('9.0.2'),
    'a script with no generation never replaces it',
  );
}

/** A stub release: prints its version; 9.0.1 refuses a config.json that sets git.attribution (as 1.36.0 does). */
function stubPackage(t: Harness, root: string, version: string, withScript?: string): void {
  const dir = path.join(root, 'versions', version, 'package');
  t.writeJson(path.join(dir, 'package.json'), {
    name: 'windows-development-sandbox',
    version,
    bin: { sandbox: 'dist/bin/sandbox.js' },
  });
  const refuses = version === '9.0.1';
  t.write(
    path.join(dir, 'dist/bin/sandbox.js'), // a stub, not the real bundle
    [
      "const fs = require('fs'); const path = require('path');",
      'const a = process.argv.slice(2);',
      "if (a.includes('--version')) { console.log('" + version + "'); process.exit(0); }",
      "if (a[0] === 'config' && a[1] === 'path') {",
      "  const f = path.join(process.env.WDS_STUB_USER || '', 'config.json');",
      refuses
        ? "  if (fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('attribution')) { console.error('config.json is not valid:\\n  - git.attribution is not allowed here'); process.exit(1); }"
        : '',
      '  process.exit(0);',
      '}',
      '',
    ].join('\n'),
  );
  if (withScript) t.write(path.join(dir, 'scripts', 'install.ps1'), fs.readFileSync(withScript, 'utf8'));
}

/**
 * The rescue path end to end, on a throwaway install root under the test's temp folder: no real install, PATH,
 * registry or profile. Two stub versions; the installer script runs as `-Rescue` with a releases file that only lists.
 */
async function rescueEndToEnd(t: Harness, script: string): Promise<void> {
  t.section('install.ps1 -Rescue: switch versions, hold, settings, on a throwaway root');
  const root = t.dir('rescue root');
  const user = t.dir('rescue user');
  const nodeExe = path.join(root, 'node', 'v0.0.0', 'node.exe');
  fs.mkdirSync(path.dirname(nodeExe), { recursive: true });
  try {
    fs.linkSync(process.execPath, nodeExe);
  } catch {
    fs.copyFileSync(process.execPath, nodeExe);
  }
  stubPackage(t, root, '9.0.1');
  stubPackage(t, root, '9.0.2', script);
  t.write(path.join(root, 'active-node'), 'v0.0.0\n');
  t.write(path.join(root, 'active-version'), '9.0.2\n');
  t.writeJson(path.join(root, 'install.json'), {
    scope: 'user',
    groupSid: null,
    autoUpdate: true,
    storageHelper: false,
    installedAt: '2026-01-01T00:00:00.000Z',
  });
  const releases = t.writeJson(t.at('rescue-releases.json'), {
    releases: [
      { version: '9.0.2', date: '2026-12-02' },
      { version: '9.0.1', date: '2026-12-01' },
    ],
  });
  const env = { ...process.env, WDS_INSTALL_ROOT: root, WDS_RELEASES_FILE: releases, WDS_STUB_USER: user };
  const run = (...args: string[]) =>
    runProcess(
      SYSTEM.powershell(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        script,
        '-Rescue',
        '-Scope',
        'CurrentUser',
        '-Yes',
        '-UserDir',
        user,
        ...args,
      ],
      { env, timeoutMs: 180000 },
    );
  const active = (): string => fs.readFileSync(path.join(root, 'active-version'), 'utf8').trim();
  const record = (): { autoUpdate: boolean } => t.readJson(path.join(root, 'install.json'));
  const config = path.join(user, 'config.json');
  const refused = JSON.stringify({ git: { attribution: true } });

  const list = await run('-List');
  t.check(
    list.status === 0 &&
      /9\.0\.2\s+2026-12-02\s+installed, running, newest/.test(list.out) &&
      list.out.includes('9.0.1'),
    '-List prints the versions with their marks and changes nothing',
    list.out + list.err,
  );

  t.write(config, refused);
  const down = await run('-Version', '9.0.1');
  t.check(down.status === 0, 'a switch to an installed older version works with no network', down.out + down.err);
  const snapshots = path.join(user, 'backups', 'versions');
  const taken = fs.existsSync(snapshots)
    ? fs.readdirSync(snapshots).filter((n) => n.startsWith('9.0.2-to-9.0.1-'))
    : [];
  t.equal(
    [active(), fs.existsSync(path.join(root, 'hold.json')), record().autoUpdate, taken.length],
    ['9.0.1', true, false, 1],
    'the pointer moves, a hold is written, automatic updates go off, the settings are copied first',
  );
  t.check(
    fs.existsSync(path.join(snapshots, taken[0] ?? 'none', 'config.json')),
    'the snapshot holds the config.json that was in place',
  );
  const hold = t.readJson<{ version: string; autoUpdateBefore: boolean; settingsAside: string | null }>(
    path.join(root, 'hold.json'),
  );
  t.check(
    hold.version === '9.0.1' &&
      hold.autoUpdateBefore === true &&
      !!hold.settingsAside &&
      fs.existsSync(hold.settingsAside) &&
      fs.readFileSync(hold.settingsAside, 'utf8') === refused &&
      fs.existsSync(config) &&
      !fs.readFileSync(config, 'utf8').includes('attribution'),
    'the old version refused the settings: only the refused key is taken out, the whole file is kept and the hold remembers it',
    JSON.stringify(hold) + down.out,
  );

  // The owner changes settings while on the old version: going back up keeps both files.
  t.write(config, JSON.stringify({ changed: true }));
  const up = await run('-Version', '9.0.2');
  t.check(up.status === 0, 'the way back up works', up.out + up.err);
  t.equal(
    [active(), fs.existsSync(path.join(root, 'hold.json')), record().autoUpdate],
    ['9.0.2', false, true],
    'the newest ends the hold and puts automatic updates back as they were',
  );
  t.check(
    fs.readFileSync(config, 'utf8').includes('changed') && fs.existsSync(hold.settingsAside ?? ''),
    'settings changed meanwhile are not overwritten, and the ones from before are kept',
  );
  t.check(
    fs.existsSync(path.join(root, 'rescue', 'install.ps1')) &&
      fs.readFileSync(path.join(root, 'bin', 'sandbox-rescue.cmd'), 'utf8').includes('-Rescue %*'),
    'the rescue copy and sandbox-rescue.cmd are kept next to the shims',
  );

  // Leaving again: the snapshot taken on the way up has the settings of that time, and is the one offered.
  t.write(config, refused);
  const again = await run('-Rollback');
  t.check(
    again.status === 0 && active() === '9.0.1',
    '-Rollback goes to the version before this one',
    again.out + again.err,
  );
  t.check(
    !fs.readFileSync(config, 'utf8').includes('attribution') &&
      fs.readdirSync(snapshots).some((n) => fs.existsSync(path.join(snapshots, n, 'config.newer.json'))),
    'the refused key is taken out again and the whole file is saved beside the snapshot',
    again.out,
  );
  const back = await run('-Version', '9.0.2');
  t.check(
    back.status === 0 && fs.readFileSync(config, 'utf8') === refused,
    'updating again restores the newer settings when nothing changed meanwhile',
    back.out + back.err,
  );
  t.check((await run('-Version', '9.0.0')).status === 1, 'a version that was never released is refused');
}

export const installSuite: Suite = {
  name: 'install',
  title: 'the installer script: parses, writes the same shims as the program, rescues a version switch',
  timeoutMs: 360000,
  covers: ['scripts/install.ps1'],
  run: async (t) => {
    const script = path.join(t.packageRoot, 'scripts', 'install.ps1');
    if (!fs.existsSync(script)) {
      t.skip('scripts/install.ps1 is not part of the installed package');
      return;
    }
    installerText(t, script);
    rescueUnits(t, script);
    await rescueEndToEnd(t, script);
  },
};
