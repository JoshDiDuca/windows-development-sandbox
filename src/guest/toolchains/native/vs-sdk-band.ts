// Visual Studio 2022's MSBuild.exe (17.14) cannot use the newest .NET SDK (it needs MSBuild 18). This file sets up what
// it needs: the SDK resolver in Visual Studio (hookDotnet) and, once, the SDK band built for 17.14 (9.0.3xx), started
// in the background through the heavy pool so a boot never waits for it.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { errMsg } from '../../../core/util/errors.js';
import { readJsonFile, writeJsonAtomic } from '../../../shared/io/json.js';
import { psFile } from '../../../shared/scripts.js';
import { SYSTEM } from '../../../shared/system.js';
import { dryRun } from '../../runtime/paths.js';
import { exists } from '../../runtime/fs.js';
import { log, warn } from '../../runtime/log.js';
import { compileLibrary, helperSourceHash } from '../../runtime/csc.js';
import { execHeavy } from '../../runtime/pools.js';
import { downloadFile } from '../install.js';
import { tool } from '../tool-env.js';
import { applyVsDotnet } from './vs-dotnet.js';

/** The SDK band that works with Visual Studio 2022's MSBuild 17.14 (its minimumMSBuildVersion is 17.12). */
const VS_SDK_CHANNEL = '9.0.3xx';
const MarkerSchema = z.record(z.string(), z.boolean());

/**
 * Lets this Visual Studio's MSBuild.exe (and only it) open SDK-style projects: a resolver of the sandbox's own,
 * loaded through its own manifest folder (no Visual Studio file changes), or removed again when no SDK is left.
 */
export async function hookDotnet(vsPath: string): Promise<void> {
  try {
    const did = await applyVsDotnet(vsPath, tool('dotnet'), tool('shims', 'msbuild-sdk-resolver'), {
      sourceStamp: helperSourceHash('sdkresolver'),
      compile: (out, references) => compileLibrary('sdkresolver', out, references),
    });
    if (did === 'installed')
      log('Visual Studio: MSBuild.exe opens SDK-style projects with the sandbox .NET SDK (global.json is honoured)');
    if (did === 'removed') log('Visual Studio: no .NET SDK left, the SDK resolver for MSBuild.exe is removed');
  } catch (e) {
    warn(
      'Visual Studio: could not set up its .NET SDK lookup (' + errMsg(e) + '); SDK-style projects need dotnet build',
    );
  }
}

let inFlight: Promise<void> | null = null;

/**
 * Installs the SDK band once (recorded in the dotnet marker) in the background, then calls hookDotnet again. Called
 * by the dotnet step and by the Visual Studio step, whichever finishes first: one shared promise, so one install.
 * Never rejects. Does nothing without a dotnet install.
 */
export function startVsSdkBand(vsPath: string): Promise<void> {
  const root = tool('dotnet');
  if (dryRun || !exists(path.join(root, 'dotnet.exe'))) return Promise.resolve();
  if (inFlight) return inFlight;
  inFlight = installBand(root, vsPath).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function installBand(root: string, vsPath: string): Promise<void> {
  const marker = path.join(root, '.agent-sandbox-installed.json');
  const key = 'channel:' + VS_SDK_CHANNEL;
  try {
    // 1.42.0 and 1.42.1 saved the install script under a name PowerShell refuses to run.
    fs.rmSync(tool('dotnet-install.ps1-vs'), { force: true });
    const read = MarkerSchema.safeParse(exists(marker) ? readJsonFile<unknown>(marker) : {});
    if (read.success && read.data[key]) return;
    log(
      'Installing the .NET SDK ' +
        VS_SDK_CHANNEL +
        " in the background (~250 MB once): Visual Studio's MSBuild cannot use the newest SDK, and builds with it use this one",
    );
    // Its own file: the dotnet step may be downloading dotnet-install.ps1 at the same time.
    const script = tool('dotnet-install-vs.ps1');
    await downloadFile('https://dot.net/v1/dotnet-install.ps1', script);
    await execHeavy(SYSTEM.powershell(), [
      '-NoLogo',
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      psFile(script),
      '-Channel',
      VS_SDK_CHANNEL,
      '-InstallDir',
      root,
      '-NoPath',
    ]);
    // Read again: the dotnet step may have written its own keys meanwhile.
    const now = MarkerSchema.safeParse(exists(marker) ? readJsonFile<unknown>(marker) : {});
    writeJsonAtomic(marker, { ...(now.success ? now.data : {}), [key]: true });
    log('The .NET SDK ' + VS_SDK_CHANNEL + ' is installed');
    await hookDotnet(vsPath);
  } catch (e) {
    warn(
      'The .NET SDK ' +
        VS_SDK_CHANNEL +
        ' was not installed (' +
        errMsg(e) +
        "); Visual Studio's MSBuild cannot open SDK-style projects without it",
    );
  }
}
