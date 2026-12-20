// What makes the unpacked tree behave like a Build Tools install: the vcvars environment, vcvars64.bat, vswhere.
import fs from 'node:fs';
import path from 'node:path';
import { mkdirp } from '../../../runtime/fs.js';
import { log, warn } from '../../../runtime/log.js';
import { errMsg } from '../../../../core/util/errors.js';
import { ensureCompiledAsync } from '../../../runtime/csc.js';
import { ROOT } from './tree.js';

/** Where build tools look for vswhere (local to the sandbox, so it is written each boot). */
const VSWHERE_DIR = path.join(
  process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
  'Microsoft Visual Studio',
  'Installer',
);

export interface VcEnv {
  vars: Record<string, string>;
  path: string[];
}

/** Variables vcvars64.bat would set for this tree (host x64, target x64). */
export function vcvars(root: string, msvc: string, sdk: string): VcEnv {
  const vc = path.join(root, 'VC', 'Tools', 'MSVC', msvc);
  const kits = path.join(root, 'Windows Kits', '10');
  const inc = (...p: string[]): string => path.join(kits, 'Include', sdk, ...p);
  const lib = (...p: string[]): string => path.join(kits, 'Lib', sdk, ...p);
  return {
    vars: {
      VSINSTALLDIR: root + '\\',
      VCINSTALLDIR: path.join(root, 'VC') + '\\',
      VCToolsInstallDir: vc + '\\',
      VCToolsVersion: msvc,
      VisualStudioVersion: '17.0',
      WindowsSdkDir: kits + '\\',
      WindowsSDKVersion: sdk + '\\',
      WindowsSDKLibVersion: sdk + '\\',
      UniversalCRTSdkDir: kits + '\\',
      UCRTVersion: sdk,
      VSCMD_ARG_HOST_ARCH: 'x64',
      VSCMD_ARG_TGT_ARCH: 'x64',
      Platform: 'x64',
      INCLUDE: [path.join(vc, 'include'), inc('ucrt'), inc('shared'), inc('um'), inc('winrt'), inc('cppwinrt')].join(
        ';',
      ),
      LIB: [path.join(vc, 'lib', 'x64'), lib('ucrt', 'x64'), lib('um', 'x64')].join(';'),
      LIBPATH: [path.join(vc, 'lib', 'x64'), path.join(vc, 'lib', 'x86', 'store', 'references')].join(';'),
    },
    path: [path.join(vc, 'bin', 'Hostx64', 'x64'), path.join(kits, 'bin', sdk, 'x64')],
  };
}

/** vcvars64.bat / vcvarsall.bat in the usual place, for scripts that `call` them. */
export function writeVcvars(env: VcEnv): void {
  const dir = mkdirp(path.join(ROOT, 'VC', 'Auxiliary', 'Build'));
  const lines = [
    '@echo off',
    'rem Written by Windows Development Sandbox for its portable MSVC (host x64, target x64).',
    ...Object.entries(env.vars).map(([k, v]) => 'set "' + k + '=' + v + '"'),
    'set "PATH=' + env.path.join(';') + ';%PATH%"',
    'exit /b 0',
  ];
  fs.writeFileSync(path.join(dir, 'vcvars64.bat'), lines.join('\r\n') + '\r\n');
  fs.writeFileSync(
    path.join(dir, 'vcvarsall.bat'),
    ['@echo off', 'rem Only x64 (amd64) is installed.', 'call "%~dp0vcvars64.bat"', 'exit /b %errorlevel%'].join(
      '\r\n',
    ) + '\r\n',
  );
}

/** vswhere.exe where Visual Studio's installer would put it, answering with this tree. */
export async function installVswhere(msvc: string): Promise<void> {
  mkdirp(VSWHERE_DIR);
  fs.copyFileSync(await ensureCompiledAsync('vswhere'), path.join(VSWHERE_DIR, 'vswhere.exe'));
  const [major, minor] = msvc.split('.').slice(2);
  fs.writeFileSync(
    path.join(VSWHERE_DIR, 'vswhere.json'),
    JSON.stringify({ installationPath: ROOT, installationVersion: '17.' + (minor ?? '0') + '.0.' + (major ?? '0') }),
  );
}

/**
 * cl.exe and link.exe start vctip.exe (Visual Studio's telemetry uploader), which lingers after the build and keeps the
 * folder locked (and held a build's output pipe open until it ended: Unreal builds hung on it), so `sandbox repair` /
 * `data clean` could not delete tools\msvc. Neither VSCMD_SKIP_SENDTELEMETRY nor the TurnOffSwitch registry value stops
 * it; without the file the compiler simply skips it. Nothing else needs it. Removed from every
 * `VC\Tools\MSVC\<version>\bin\Host*\*\` under `root` (the portable tree, or a Visual Studio folder); the count of
 * files removed is logged.
 */
export function removeTelemetry(root: string): void {
  const dirs = (parent: string): string[] => {
    try {
      return fs
        .readdirSync(parent, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return []; // not there: this tree has no such folder
    }
  };
  const versions = path.join(root, 'VC', 'Tools', 'MSVC');
  let removed = 0;
  const kept: string[] = [];
  let firstError = '';
  for (const version of dirs(versions)) {
    const bin = path.join(versions, version, 'bin');
    for (const host of dirs(bin).filter((d) => /^Host/i.test(d))) {
      for (const target of dirs(path.join(bin, host))) {
        const file = path.join(bin, host, target, 'vctip.exe');
        if (!fs.existsSync(file)) continue;
        try {
          fs.rmSync(file, { force: true });
          removed++;
        } catch (e) {
          kept.push(file); // a running vctip (a session is building): one line for all, below
          firstError ||= errMsg(e);
        }
      }
    }
  }
  if (kept.length > 0)
    warn(
      "Could not remove MSVC's telemetry helper from " +
        kept.length +
        ' place(s) in ' +
        root +
        ' (it may keep a folder locked): ' +
        firstError,
    );
  if (removed > 0) log('Removed vctip.exe (' + removed + ' files) from ' + root);
}
