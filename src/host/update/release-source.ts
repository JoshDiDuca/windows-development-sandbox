// Where a version comes from: the GitHub releases (the tgz asset and its sha256), or a folder with a feed.json (tests,
// and local builds). Both give the same ReleaseInfo, so the updater does not care which one it has. `latest` is the
// newest one, `list` every release there is, `byVersion` one exact version.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { errMsg, fail } from '../../core/util/index.js';
import { fetchJson, fetchText, githubAsset, parseReleasePage, parseReleaseTags } from '../../shared/download/index.js';
import { JsonFile } from '../../shared/io/index.js';
import { VERSION_PATTERN, compareVersions } from '../install/layout.js';

export const RELEASE_REPO = 'JoshDiDuca/windows-development-sandbox';
const TARBALL = /^windows-development-sandbox-(\d+\.\d+\.\d+)\.tgz$/;
const SHA256 = /^[0-9a-f]{64}$/i;
/** The oldest release the installer can put in place: older ones cannot print --version --short. */
export const OLDEST_INSTALLABLE = '1.7.0';

export interface ReleaseInfo {
  version: string;
  tarball: {
    /** https:// for GitHub, file: for a folder feed. */
    url: string;
    sha256: string;
    /** Bytes, when the source knows them. */
    size?: number;
  };
}

/** A release that exists: its version and the day it was published (null when the source does not say). */
export interface ReleaseEntry {
  version: string;
  date: string | null;
}

export interface ReleaseSource {
  /** The newest release, or null when there is none. */
  latest(): Promise<ReleaseInfo | null>;
  /** Every release that has a package, newest first (GitHub: versions below OLDEST_INSTALLABLE left out). */
  list(): Promise<ReleaseEntry[]>;
  /** One exact release with its verified checksum, or null when there is no such release. */
  byVersion(version: string): Promise<ReleaseInfo | null>;
}

interface GithubAsset {
  name: string;
  browser_download_url: string;
  digest?: string;
}
interface GithubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  published_at?: string | null;
  assets: GithubAsset[];
}

/** Newest first, versions below `floor` dropped, each version once. */
export function sortReleases(entries: readonly ReleaseEntry[], floor: string = OLDEST_INSTALLABLE): ReleaseEntry[] {
  const seen = new Set<string>();
  return entries
    .filter((e) => VERSION_PATTERN.test(e.version) && compareVersions(e.version, floor) >= 0)
    .filter((e) => !seen.has(e.version) && !!seen.add(e.version))
    .sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * The releases of a GitHub API answer: not a draft, not a prerelease, with a package tarball; dated by publication.
 * Pure, so a fixture can test it.
 */
export function parseGithubReleases(releases: readonly GithubRelease[]): ReleaseEntry[] {
  const entries: ReleaseEntry[] = [];
  for (const release of releases) {
    if (release.draft || release.prerelease) continue;
    if (!release.assets.some((a) => TARBALL.test(a.name))) continue;
    entries.push({ version: release.tag_name.replace(/^v/, ''), date: release.published_at?.slice(0, 10) ?? null });
  }
  return sortReleases(entries);
}

const isRateLimit = (e: unknown): boolean => /HTTP (403|429)/.test(errMsg(e));

/**
 * The GitHub releases: the package tarball and the sha256 (asset digest, else the release's SHA256SUMS). A rate limit
 * on the API falls back to github.com's own pages, which have no such limit.
 */
export class GithubReleases implements ReleaseSource {
  constructor(private readonly repo: string = RELEASE_REPO) {}

  async latest(): Promise<ReleaseInfo | null> {
    let asset;
    try {
      asset = await githubAsset(this.repo, TARBALL);
    } catch (e) {
      if (errMsg(e).startsWith('No asset matching')) return null;
      throw e;
    }
    const version = TARBALL.exec(asset.name)?.[1];
    if (!version) fail('The release asset ' + asset.name + ' is not a package tarball.');
    const sha256 = asset.sha256 ?? (await this.checksumFrom(asset.name));
    if (!sha256) fail('The release of ' + this.repo + ' publishes no sha256 for ' + asset.name + '.');
    return { version, tarball: { url: asset.url, sha256 } };
  }

  async list(): Promise<ReleaseEntry[]> {
    try {
      return parseGithubReleases(
        await fetchJson<GithubRelease[]>('https://api.github.com/repos/' + this.repo + '/releases?per_page=100'),
      );
    } catch (e) {
      if (!isRateLimit(e)) throw e;
    }
    // The tags of github.com's release page (no dates there); a tag without a package is found out when it is chosen.
    const tags = parseReleaseTags(await fetchText('https://github.com/' + this.repo + '/releases'), this.repo);
    return sortReleases(tags.map((tag) => ({ version: tag.replace(/^v/, ''), date: null })));
  }

  async byVersion(version: string): Promise<ReleaseInfo | null> {
    if (!VERSION_PATTERN.test(version)) fail('"' + version + '" is not a version number (x.y.z).');
    const name = 'windows-development-sandbox-' + version + '.tgz';
    let assets: { name: string; url: string; sha256: string | null }[];
    try {
      const release = await fetchJson<GithubRelease>(
        'https://api.github.com/repos/' + this.repo + '/releases/tags/v' + version,
      );
      assets = release.assets.map((a) => ({
        name: a.name,
        url: a.browser_download_url,
        sha256: a.digest?.startsWith('sha256:') ? a.digest.slice(7) : null,
      }));
    } catch (e) {
      if (/HTTP 404/.test(errMsg(e))) return null;
      if (!isRateLimit(e)) throw e;
      try {
        assets = parseReleasePage(
          await fetchText(
            'https://github.com/' + this.repo + '/releases/expanded_assets/' + encodeURIComponent('v' + version),
          ),
        );
      } catch (page) {
        if (/HTTP 404/.test(errMsg(page))) return null;
        throw page;
      }
    }
    const tarball = assets.find((a) => a.name === name);
    if (!tarball) return null;
    let sha256 = tarball.sha256;
    if (!sha256) {
      const sums = assets.find((a) => a.name === 'SHA256SUMS');
      if (sums) sha256 = checksumIn(await fetchText(sums.url), name);
    }
    if (!sha256 || !SHA256.test(sha256)) fail('GitHub lists no SHA-256 for ' + version + ', so it is not installed.');
    return { version, tarball: { url: tarball.url, sha256: sha256.toLowerCase() } };
  }

  /** The checksum line for `name` in the release's SHA256SUMS asset (for releases whose API has no digest). */
  private async checksumFrom(name: string): Promise<string | null> {
    let sums;
    try {
      sums = await githubAsset(this.repo, /^SHA256SUMS$/);
    } catch {
      return null;
    }
    return checksumIn(await fetchText(sums.url), name);
  }
}

/** The sha256 a SHA256SUMS text lists for `name`, or null. */
export function checksumIn(text: string, name: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match && match[2] === name) return match[1].toLowerCase();
  }
  return null;
}

const FeedEntrySchema = z.object({
  version: z.string().regex(VERSION_PATTERN),
  file: z.string().min(1),
  sha256: z.string().regex(SHA256),
  date: z.string().optional(),
});

const FeedSchema = FeedEntrySchema.extend({
  /** More releases next to the newest one (tests of going back to an older version). */
  releases: z.array(FeedEntrySchema).optional(),
});

/**
 * A release described by <folder>\feed.json ({ version, file, sha256 }) with the tarball next to it. `releases` lists
 * more of them, so an older version can be chosen too.
 */
export class FolderFeed implements ReleaseSource {
  constructor(private readonly folder: string) {}

  async latest(): Promise<ReleaseInfo | null> {
    const feed = new JsonFile(FeedSchema, path.join(this.folder, 'feed.json')).read();
    return feed ? this.info(feed) : null;
  }

  async list(): Promise<ReleaseEntry[]> {
    return sortReleases(
      this.entries().map((e) => ({ version: e.version, date: e.date ?? null })),
      '0.0.0',
    );
  }

  async byVersion(version: string): Promise<ReleaseInfo | null> {
    const entry = this.entries().find((e) => e.version === version);
    return entry ? this.info(entry) : null;
  }

  private entries(): z.infer<typeof FeedEntrySchema>[] {
    const feed = new JsonFile(FeedSchema, path.join(this.folder, 'feed.json')).read();
    return feed ? [feed, ...(feed.releases ?? [])] : [];
  }

  private info(feed: z.infer<typeof FeedEntrySchema>): ReleaseInfo {
    if (path.basename(feed.file) !== feed.file) fail('feed.json names a file outside its folder: ' + feed.file);
    // A missing file is found by the download, like a failed network fetch: it does not block the version.
    const file = path.join(this.folder, feed.file);
    return { version: feed.version, tarball: { url: pathToFileURL(file).href, sha256: feed.sha256.toLowerCase() } };
  }
}
