// Godot (toolchains.godot): the official build (or its .NET build) from godot-builds, checked against the release's
// SHA512-SUMS.txt, self-contained in tools\godot\<version>[-mono]. `godot` (the console build) is on PATH; the export
// templates are optional. Settings go to editor_data\ beside the exe (the _sc_ file), on the data disk.
import fs from 'node:fs';
import path from 'node:path';
import type { Toolchains } from '../../../core/types.js';
import { godotVersionOf, pickGodotAsset } from '../../../core/detect/versions.js';
import { downloader, fetchText, latestGithubTag } from '../../../shared/download/index.js';
import { dryRun } from '../../runtime/paths.js';
import { projectWorkspace } from '../../runtime/project-context.js';
import { exists } from '../../runtime/fs.js';
import { log } from '../../runtime/log.js';
import { arch, type ToolEnv } from '../tool-env.js';
import { ensurePersisted } from '../persisted.js';
import { resolveCached } from '../version-cache.js';
import { copyMesaDlls } from '../native/mesa.js';

const MB = 1024 ** 2;
const BUILDS = 'godotengine/godot-builds';
const DOWNLOADS = 'https://github.com/' + BUILDS + '/releases/download/';
const MAX_PROJECT_BYTES = 1024 * 1024;
const MAX_ENTRIES = 2000;

/** The version project.godot was saved with (a regular file of up to 1 MB); null when it says none. */
function projectVersion(workspace: string): string | null {
  const file = path.join(workspace, 'project.godot');
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > MAX_PROJECT_BYTES) return null;
  return godotVersionOf(fs.readFileSync(file, 'utf8'));
}

/** Whether the project root holds a .csproj (only the first entries are looked at). */
function hasCsproj(workspace: string): boolean {
  const dir = fs.opendirSync(workspace);
  try {
    for (let i = 0, entry = dir.readSync(); entry && i < MAX_ENTRIES; i++, entry = dir.readSync())
      if (entry.isFile() && /\.csproj$/i.test(entry.name)) return true;
  } finally {
    dir.closeSync();
  }
  return false;
}

/** The newest stable version ("4.8" from the tag "4.8-stable"). */
async function latestVersion(): Promise<string> {
  const tag = await latestGithubTag(BUILDS);
  return (
    /^(\d+\.\d+(?:\.\d+)?)-stable$/.exec(tag)?.[1] ?? Promise.reject(new Error('godot-builds has no stable release'))
  );
}

const exeNames = (version: string, mono: boolean): { gui: string; console: string } => {
  const base = 'Godot_v' + version + '-stable_' + (mono ? 'mono_' : '') + 'win64';
  return { gui: base + '.exe', console: base + '_console.exe' };
};

export async function setupGodot(env: ToolEnv, config: Toolchains['godot']): Promise<void> {
  if (dryRun) {
    log('(dry run) would provision Godot ' + config.version);
    return;
  }
  if (arch === 'arm64') throw new Error('Godot is installed for 64-bit Intel/AMD Windows only');
  const workspace = projectWorkspace();
  const wanted = config.version.trim();
  const version =
    wanted === 'project' ? (projectVersion(workspace) ?? (await resolveCached('godot:latest', latestVersion))) : wanted;
  if (!/^\d+\.\d+(\.\d+)?$/.test(version)) throw new Error('"' + version + '" is not a Godot version such as 4.3');
  const mono = config.dotnet === true || (config.dotnet === 'auto' && hasCsproj(workspace));
  const names = exeNames(version, mono);
  const base = DOWNLOADS + version + '-stable/';
  const sums = (): Promise<string> => fetchText(base + 'SHA512-SUMS.txt');
  const folder = mono ? version + '-mono' : version;

  const installed = await ensurePersisted(
    {
      name: 'godot',
      version: folder,
      needBytes: 300 * MB + (config.exportTemplates ? 1300 * MB : 0),
      marker: names.console,
      what: 'Godot ' + version,
      keepVersions: config.keepVersions,
    },
    async (staging) => {
      const asset = pickGodotAsset(await sums(), version, mono, 'editor');
      if (!asset) throw new Error('godot-builds has no Windows build of Godot ' + version + (mono ? ' (.NET)' : ''));
      log('Downloading Godot ' + version + (mono ? ' (.NET)' : '') + ' (~' + (mono ? 100 : 70) + ' MB once) ...');
      await downloader.archive(base + asset.name, staging, {
        sha512: asset.sha512,
        locate: names.console,
        fileName: asset.name,
      });
      // Self-contained: settings and export templates live in editor_data beside the exe, not in the profile.
      fs.writeFileSync(path.join(staging, '_sc_'), '');
      if (config.exportTemplates) await installTemplates(staging, version, mono, await sums(), base);
    },
    { log },
  );
  if (config.exportTemplates && !exists(templatesDir(installed.dir, version, mono)))
    await installTemplates(installed.dir, version, mono, await sums(), base);
  copyMesaDlls(installed.dir);
  fs.writeFileSync(path.join(installed.dir, 'godot.cmd'), '@"%~dp0' + names.console + '" %*\r\n');
  env.prepend.push(installed.dir);
  env.vars.GODOT_BIN = path.join(installed.dir, names.gui);
  env.summary.push('godot: ' + version + (mono ? ' (.NET)' : ''));
}

const templatesDir = (dir: string, version: string, mono: boolean): string =>
  path.join(dir, 'editor_data', 'export_templates', version + '.stable' + (mono ? '.mono' : ''));

/** The export templates (a .tpz zip with a templates\ folder) where the editor looks for them. */
async function installTemplates(
  dir: string,
  version: string,
  mono: boolean,
  sums: string,
  base: string,
): Promise<void> {
  const asset = pickGodotAsset(sums, version, mono, 'templates');
  if (!asset) throw new Error('godot-builds has no export templates for Godot ' + version + (mono ? ' (.NET)' : ''));
  log('Downloading the Godot ' + version + ' export templates (~1.2 GB once) ...');
  await downloader.archive(base + asset.name, templatesDir(dir, version, mono), {
    sha512: asset.sha512,
    locate: 'version.txt',
    fileName: 'export_templates.zip',
  });
}
