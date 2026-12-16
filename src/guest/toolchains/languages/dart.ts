// Dart (toolchains.dart): the SDK zip from dart-archive, checked against its published .sha256sum, in
// tools\dart\<version>. `dart` is on PATH; the pub cache lives on the data disk.
import fs from 'node:fs';
import path from 'node:path';
import type { Toolchains } from '../../../core/types.js';
import { dartChannelOf, parseSha256Sum } from '../../../core/detect/versions.js';
import { downloader, fetchJson, fetchText } from '../../../shared/download/index.js';
import { dryRun } from '../../runtime/paths.js';
import { exists } from '../../runtime/fs.js';
import { log } from '../../runtime/log.js';
import { arch, tool, type ToolEnv } from '../tool-env.js';
import { resolveCached } from '../version-cache.js';

const ARCHIVE = 'https://storage.googleapis.com/dart-archive/channels/';

/** The newest version of "stable" / "beta"; any other setting is a version and is used as written. */
async function resolveVersion(spec: string): Promise<string> {
  const wanted = spec.trim();
  if (wanted !== 'stable' && wanted !== 'beta') return wanted;
  const latest = await fetchJson<{ version?: string }>(ARCHIVE + wanted + '/release/latest/VERSION');
  return latest.version ?? Promise.reject(new Error('dart-archive did not name the latest ' + wanted + ' version'));
}

export async function setupDart(env: ToolEnv, config: Toolchains['dart']): Promise<void> {
  if (dryRun) {
    log('(dry run) would provision Dart ' + config.version);
    return;
  }
  const version = await resolveCached('dart:' + config.version, () => resolveVersion(config.version));
  const root = tool('dart', version);
  if (!exists(path.join(root, 'bin', 'dart.exe'))) {
    const file = 'dartsdk-windows-' + (arch === 'arm64' ? 'arm64' : 'x64') + '-release.zip';
    const url = ARCHIVE + dartChannelOf(version) + '/release/' + version + '/sdk/' + file;
    const sha256 = parseSha256Sum(await fetchText(url + '.sha256sum'));
    if (!sha256) throw new Error('dart-archive has no readable checksum for Dart ' + version);
    log('Downloading Dart ' + version + ' (~200 MB once) ...');
    await downloader.archive(url, root, { sha256, locate: 'dart.exe', up: 1, fileName: file });
  }
  const pubCache = tool('dart-pub-cache');
  fs.mkdirSync(path.join(pubCache, 'bin'), { recursive: true });
  env.vars.PUB_CACHE = pubCache;
  env.vars.DART_SUPPRESS_ANALYTICS = 'true';
  env.prepend.push(path.join(root, 'bin'), path.join(pubCache, 'bin'));
  env.summary.push('dart: ' + version);
}
