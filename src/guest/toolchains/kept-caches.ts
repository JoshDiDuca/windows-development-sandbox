// The caches kept between sandboxes grow without a limit by themselves (Unreal's derived data cache reached 100+ GB,
// uv's package cache tens of GB, on a 40 GB sandbox disk). A background boot task trims them to their size caps
// (toolchains.unreal.derivedDataCacheMaxGb, toolchains.uv.cacheMaxGb) and says what it did in one log line each.
import fs from 'node:fs';
import path from 'node:path';
import { heavy } from '../../shared/concurrency/index.js';
import { bytesOfGb, gbText, msOfDays, scanCacheAsync, trimCacheAsync, trimmedRecently } from '../../shared/io/index.js';
import type { Toolchains } from '../../core/types.js';
import { execAsync } from '../runtime/process.js';
import { log, warn } from '../runtime/log.js';
import { readUnrealStatus } from './engines/unreal-status.js';
import { tool } from './tool-env.js';

/** Derived data files not used for this long are deleted whatever the size. */
export const DDC_MAX_AGE_DAYS = 30;

/**
 * The folders trimmed: the Unreal cache in use, only in "persisted" mode. Not "local" (on the sandbox disk, rebuilt
 * anyway) and not "pc": the PC's editor owns that cache; walking it over the share stalled the sandbox.
 */
export function keptCacheDirs(): { readonly ddc: string | null; readonly uv: string } {
  const ddc = readUnrealStatus().ddc;
  return { ddc: ddc.mode === 'local' || ddc.mode === 'pc' ? null : ddc.dir, uv: tool('uv-cache') };
}

/** Trims Unreal's derived data cache to the cap; one log line when it deleted something. */
export async function trimDerivedDataCache(dir: string, maxGb: number): Promise<void> {
  if (maxGb <= 0 || !fs.existsSync(dir)) return;
  const result = await heavy.run(() =>
    trimCacheAsync(dir, { maxBytes: bytesOfGb(maxGb), maxAgeMs: msOfDays(DDC_MAX_AGE_DAYS), now: Date.now() }),
  );
  if (result.removedFiles)
    log(
      'Unreal derived data cache trimmed: ' +
        gbText(result.beforeBytes) +
        ' to ' +
        gbText(result.afterBytes) +
        ' (cap ' +
        maxGb +
        ' GB; ' +
        result.removedFiles +
        ' files not used for ' +
        DDC_MAX_AGE_DAYS +
        ' days or least recently used; Unreal makes them again when needed)',
    );
  if (!result.complete) warn('Unreal derived data cache: too big to measure in full; it is trimmed in parts each boot');
}

/** uv's cache over its cap: `uv cache prune`, then `uv cache clean` when that is not enough. */
export async function trimUvCache(uvExe: string, dir: string, maxGb: number): Promise<void> {
  if (maxGb <= 0 || !fs.existsSync(uvExe) || !fs.existsSync(dir)) return;
  const cap = bytesOfGb(maxGb);
  const size = async (): Promise<number> => (await scanCacheAsync(dir)).bytes;
  const before = await size();
  if (before <= cap) return;
  const env = { ...process.env, UV_CACHE_DIR: dir };
  const run = (verb: string): Promise<void> =>
    heavy.run(() => execAsync(uvExe, ['cache', verb], { env, stdio: 'ignore' }));
  let how = 'uv cache prune';
  try {
    await run('prune');
    if ((await size()) > cap) {
      how = 'uv cache clean';
      await run('clean');
    }
  } catch (e) {
    warn('uv cache is ' + gbText(before) + ' (cap ' + maxGb + ' GB) and `' + how + '` failed: ' + (e as Error).message);
    return;
  }
  log('uv cache trimmed: ' + gbText(before) + ' to ' + gbText(await size()) + ' (cap ' + maxGb + ' GB; `' + how + '`)');
}

/** The boot task: both caches, one after the other; a failure of one never stops the other. */
export async function trimKeptCaches(config: Pick<Toolchains, 'unreal' | 'uv'>): Promise<void> {
  // Walking a big cache over a mapped folder is slow and loads the share: at most once a day.
  const stamp = tool('.kept-caches-trimmed');
  if (trimmedRecently(stamp, Date.now())) return;
  try {
    fs.writeFileSync(stamp, new Date().toISOString());
  } catch {
    // Tools folder not writable this boot: trim anyway; the next boot checks again.
  }
  const dirs = keptCacheDirs();
  if (dirs.ddc)
    await trimDerivedDataCache(dirs.ddc, config.unreal.derivedDataCacheMaxGb).catch((e: unknown) =>
      warn('Unreal derived data cache was not trimmed: ' + (e as Error).message),
    );
  await trimUvCache(path.join(tool('uv'), 'uv.exe'), dirs.uv, config.uv.cacheMaxGb).catch((e: unknown) =>
    warn('uv cache was not trimmed: ' + (e as Error).message),
  );
}
