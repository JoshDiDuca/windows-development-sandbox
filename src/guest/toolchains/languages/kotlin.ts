// Kotlin (toolchains.java.kotlin): kotlinc from JetBrains' GitHub releases (checked against the release's sha256) in
// tools\kotlin\<version>, on PATH with KOTLIN_HOME. Gradle builds fetch their own Kotlin.
import path from 'node:path';
import { downloader, githubAsset } from '../../../shared/download/index.js';
import { dryRun } from '../../runtime/paths.js';
import { exists } from '../../runtime/fs.js';
import { log } from '../../runtime/log.js';
import { tool, type ToolEnv } from '../tool-env.js';
import { resolveCached } from '../version-cache.js';
import { kotlinVersionOf } from '../../../core/detect/versions.js';

const COMPILER = /^kotlin-compiler-\d+\.\d+\.\d+\.zip$/;

export async function setupKotlin(env: ToolEnv): Promise<void> {
  if (dryRun) {
    log('(dry run) would provision the Kotlin compiler');
    return;
  }
  const version = await resolveCached('kotlin:latest', async () => {
    const found = kotlinVersionOf((await githubAsset('JetBrains/kotlin', COMPILER)).name);
    return found ?? Promise.reject(new Error('Could not read the Kotlin version from its release'));
  });
  let installed = version;
  if (!exists(path.join(tool('kotlin', installed), 'bin', 'kotlinc.bat'))) {
    const asset = await githubAsset('JetBrains/kotlin', COMPILER);
    // The release may have moved on since the version was remembered: install what the release holds now.
    installed = kotlinVersionOf(asset.name) ?? version;
    log('Downloading Kotlin ' + installed + ' (~90 MB once) ...');
    await downloader.archive(asset.url, tool('kotlin', installed), {
      sha256: asset.sha256,
      locate: 'kotlinc.bat',
      up: 1,
      fileName: asset.name,
    });
  }
  const root = tool('kotlin', installed);
  env.vars.KOTLIN_HOME = root;
  env.prepend.push(path.join(root, 'bin'));
  env.summary.push('kotlin: ' + installed);
}
