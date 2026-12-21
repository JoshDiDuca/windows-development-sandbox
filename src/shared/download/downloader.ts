import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { safeRemove } from '../io/index.js';
import type { Limiter } from '../concurrency/index.js';
import { fetchRetry } from './http.js';
import { extractArchive, findFileAsync, moveIntoPlace, stagingFolder } from './archive.js';

/** Expected checksums of a download; any that are given must match. */
export interface Checksums {
  sha256?: string | null;
  sha512?: string | null;
  /** Only where a vendor publishes nothing better (the Android repository). */
  sha1?: string | null;
  /**
   * Checks the finished file before it is moved into place (an Authenticode signer); throwing refuses it. It counts as
   * integrity for downloads.requireChecksum.
   */
  verify?: (file: string) => void | Promise<void>;
}

export interface ArchiveOptions extends Checksums {
  /** Keep only the folder holding this file. */
  locate?: string;
  /** Folders above `locate`'s to keep. */
  up?: number;
  fileName?: string;
  /** A copy of the archive that `file()` already downloaded (checked then): used and removed instead of downloading. */
  cached?: string;
  members?: string[];
}

/**
 * Who wants coarse download progress: called as a download starts (in the caller's async context), returns its
 * reporter.
 */
export type DownloadWatcher = () => ((fraction: number) => void) | null;

const RETRY_PAUSE_MS = 3000;

const LEFTOVER_AGE_MS = 60 * 60 * 1000;

/** Removes `<file>.<id>.part` and `<file>.old-<id>` left by a killed download, once over an hour old. */
async function sweepLeftovers(destination: string): Promise<void> {
  const folder = path.dirname(destination);
  const base = path.basename(destination);
  try {
    for (const name of await fs.promises.readdir(folder)) {
      if (!name.startsWith(base + '.') || !(name.endsWith('.part') || name.slice(base.length + 1).startsWith('old-'))) {
        continue;
      }
      const file = path.join(folder, name);
      try {
        if (Date.now() - (await fs.promises.stat(file)).mtimeMs > LEFTOVER_AGE_MS)
          await fs.promises.rm(file, { force: true });
      } catch {
        // In use or already gone: the next download tries again.
      }
    }
  } catch {
    // An unreadable folder only means nothing is swept.
  }
}

/** A finished download that is not the file that was promised: never retried. */
class ChecksumError extends Error {}

export class Downloader {
  /** downloads.requireChecksum: refuse anything without an expected hash. The guest sets it from session.json. */
  requireChecksum = false;
  /** The guest's net pool: how many HTTP bodies stream at once. Host code leaves it null. */
  limit: Limiter | null = null;
  /** No bytes for this long aborts a download attempt (tests lower it). */
  idleTimeoutMs = 60000;
  /** How many times a download whose body broke or stalled is started again (tests lower it). */
  bodyAttempts = 3;
  private watcher: DownloadWatcher | null = null;

  /** Reports coarse progress of the downloads that start from now on to `watcher` (null: stop). */
  watch(watcher: DownloadWatcher | null): void {
    this.watcher = watcher;
  }

  /**
   * Streams a download to disk, hashing as it goes: big archives (PostgreSQL is ~330 MB) never sit in memory, and the
   * event loop stays free so other toolchains keep downloading meanwhile. A mismatch (or any failure) leaves no file
   * behind.
   */
  async file(url: string, destination: string, expected: string | null | Checksums = null): Promise<void> {
    const sums: Checksums = typeof expected === 'string' || expected === null ? { sha256: expected } : expected;
    if (this.requireChecksum && !sums.sha256?.trim() && !sums.sha512?.trim() && !sums.sha1?.trim() && !sums.verify) {
      throw new Error(
        'Refusing to download ' +
          path.basename(destination) +
          ' (' +
          url +
          '): no checksum is published for it, and downloads.requireChecksum is on. Turn that setting off to allow downloads that cannot be verified.',
      );
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    await sweepLeftovers(destination);
    // Written to a partial file of its own (two downloads of one file never share one) and moved into place only once
    // complete and verified, so an interrupted download never leaves a partial file under the real name.
    const partial = destination + '.' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.part';
    let report: ((fraction: number) => void) | null | undefined;
    let reported = 0;
    // One attempt: fresh hashes, one abort controller; each attempt holds a net slot only for itself.
    const attempt = async (): Promise<void> => {
      // Only the hashes that will be checked (sha512 of a 330 MB archive is not free).
      const checks = (['sha256', 'sha512', 'sha1'] as const).flatMap((kind) => {
        const want = sums[kind]?.trim().toLowerCase();
        return want ? [{ want, hash: crypto.createHash(kind) }] : [];
      });
      const controller = new AbortController();
      let idle: NodeJS.Timeout | undefined;
      const arm = (): void => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          controller.abort(new Error('no data from ' + url + ' for ' + Math.round(this.idleTimeoutMs / 1000) + ' s'));
        }, this.idleTimeoutMs);
        idle.unref();
      };
      const transfer = async (): Promise<void> => {
        arm();
        try {
          const response = await fetchRetry(url, { signal: controller.signal }, 3, 20 * 60 * 1000);
          if (!response.body) throw new Error('Empty response for ' + url);
          // Progress for the boot screen: every 10% or 5 s at most, never per chunk; the reporter is asked for once,
          // here, so it knows who is downloading.
          const size = Number(response.headers.get('content-length')) || 0;
          if (report === undefined && size > 0) report = this.watcher?.() ?? null;
          let received = 0;
          let tenth = 0;
          let reportedAt = Date.now();
          const tap = new Transform({
            transform(chunk: Buffer, _encoding, done) {
              arm();
              for (const c of checks) c.hash.update(chunk);
              if (report && size > 0) {
                received += chunk.length;
                const now = Math.floor((received * 10) / size);
                if (now !== tenth || Date.now() - reportedAt > 5000) {
                  tenth = now;
                  reportedAt = Date.now();
                  reported = Math.max(reported, Math.min(1, received / size));
                  try {
                    report(reported);
                  } catch {
                    /* progress never breaks a download */
                  }
                }
              }
              done(null, chunk);
            },
          });
          await pipeline(Readable.fromWeb(response.body as WebReadableStream), tap, fs.createWriteStream(partial), {
            signal: controller.signal,
          });
        } catch (e) {
          // An abort from the idle timer says why; the pipeline's own AbortError does not.
          throw controller.signal.aborted && controller.signal.reason instanceof Error ? controller.signal.reason : e;
        } finally {
          clearTimeout(idle);
        }
      };
      await (this.limit ? this.limit.run(transfer) : transfer());
      if (checks.some((c) => c.hash.digest('hex') !== c.want)) throw new ChecksumError('Checksum mismatch for ' + url);
    };
    try {
      let last: unknown;
      for (let n = 1; n <= this.bodyAttempts; n++) {
        try {
          await attempt();
          last = null;
          break;
        } catch (e) {
          last = e;
          const message = e instanceof Error ? e.message : String(e);
          // A wrong file or a missing one will not get better on a second try.
          if (e instanceof ChecksumError || message.includes('HTTP 404') || n === this.bodyAttempts) break;
          fs.rmSync(partial, { force: true });
          await new Promise((r) => setTimeout(r, RETRY_PAUSE_MS));
        }
      }
      if (last) throw last instanceof Error ? last : new Error(String(last));
      if (sums.verify) await sums.verify(partial);
      // Mapped folders refuse rename-over: the old file moves aside first and comes back if the new one cannot go in.
      const aside = destination + '.old-' + crypto.randomBytes(4).toString('hex');
      const hadOld = fs.existsSync(destination);
      if (hadOld) await fs.promises.rename(destination, aside);
      try {
        await fs.promises.rename(partial, destination);
      } catch (e) {
        if (hadOld) await fs.promises.rename(aside, destination);
        throw e;
      }
      if (hadOld) await fs.promises.rm(aside, { force: true });
    } finally {
      fs.rmSync(partial, { force: true });
    }
  }

  /**
   * Downloads + extracts into `destination` atomically (staging folder, then rename). With `locate`, only the folder
   * holding that file is kept (`up` folders above it, e.g. locate ruby.exe with up 1 keeps the folder around bin).
   */
  async archive(url: string, destination: string, options: ArchiveOptions = {}): Promise<void> {
    const work = stagingFolder(destination);
    try {
      const archive = path.join(work, options.fileName ?? path.basename(new URL(url).pathname));
      if (options.cached && fs.existsSync(options.cached)) {
        fs.mkdirSync(work, { recursive: true });
        fs.copyFileSync(options.cached, archive);
        fs.rmSync(options.cached, { force: true });
      } else
        await this.file(url, archive, {
          sha256: options.sha256,
          sha512: options.sha512,
          sha1: options.sha1,
          ...(options.verify ? { verify: options.verify } : {}),
        });
      const extracted = path.join(work, 'x');
      await extractArchive(archive, extracted, options.members);
      let root = extracted;
      if (options.locate) {
        const found = await findFileAsync(extracted, options.locate);
        if (!found) throw new Error(options.locate + ' not found in ' + url);
        root = path.dirname(found);
        for (let i = 0; i < (options.up ?? 0) && path.dirname(root).startsWith(extracted); i++)
          root = path.dirname(root);
      }
      moveIntoPlace(root, destination);
    } finally {
      safeRemove(work, path.dirname(work));
    }
  }
}

/** The one downloader of this process. */
export const downloader = new Downloader();
