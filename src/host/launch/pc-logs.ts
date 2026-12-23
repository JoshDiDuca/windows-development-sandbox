// PC logs for developing the sandbox inside a sandbox: when a launch includes this very source repo, the PC's recent
// crash reports and logs are copied into <launch>\pc-logs (C:\AgentLaunch\pc-logs, read-only, gone with the sandbox).
// The gate is the repository url: a repo that only claims the package name does not pass. If one ever did, it would
// see diagnostics of its own data folder only (crash reports, freezes, logs: memory numbers, Windows events, program
// names, and of command lines the length and form, not the text), and the live-folders log, which names the folders
// of every project. Older lines in its logs can still quote the start of a command, credentials blanked by pattern.
// Nothing else from <storage> is copied: no state files, logins, secrets or session ledger.
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { assertNoLinks, ensureDir } from '../../core/util/index.js';
import { isReportOf } from '../life/crash-report.js';
import { freezeFile } from '../life/freeze-record.js';
import { logTail } from '../life/host-log.js';
import { allFreezes, freezeReport } from '../life/freeze-report.js';

const PACKAGE_NAME = 'windows-development-sandbox';
const MAX_PACKAGE_JSON_BYTES = 256 * 1024;
const MAX_REPORTS = 10;
const MAX_REPORT_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
const MAX_FREEZES = 3;
/** More than a freeze's log can grow to (incident-log.ts). */
const MAX_FREEZE_BYTES = 1200 * 1024;

const PackageSchema = z.object({
  name: z.string(),
  repository: z.union([z.string(), z.object({ url: z.string().optional() }).passthrough()]).optional(),
});

function repoUrl(pkg: z.output<typeof PackageSchema>): string | null {
  const url = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (!url) return null;
  return url
    .trim()
    .toLowerCase()
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

/** The package.json in a folder, read with a size cap and no links; null when missing, too big or not valid. */
function readPackage(folder: string): z.output<typeof PackageSchema> | null {
  try {
    const file = path.join(folder, 'package.json');
    assertNoLinks(folder, file);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_PACKAGE_JSON_BYTES) return null;
    const parsed = PackageSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    // No package.json, a link, or not JSON: not the sandbox's source.
    return null;
  }
}

/** Whether a folder is a checkout (or git worktree) of this sandbox's own source repo, judged by the installed copy. */
export function isSandboxSourceRepo(folder: string, packageRoot: string): boolean {
  const own = readPackage(packageRoot);
  const ownUrl = own ? repoUrl(own) : null;
  if (!ownUrl) return false;
  const pkg = readPackage(folder);
  return pkg !== null && pkg.name === PACKAGE_NAME && repoUrl(pkg) === ownUrl;
}

/** Plain file, no links on the way: its first `max` bytes; null when unreadable. */
function readBounded(root: string, file: string, max: number): Buffer | null {
  try {
    assertNoLinks(root, file);
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return null;
    const length = Math.min(stat.size, max);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buffer, 0, length, 0);
    } finally {
      fs.closeSync(fd);
    }
    return buffer;
  } catch {
    // Missing or unreadable: left out.
    return null;
  }
}

const README = [
  'These files come from the PC that started this sandbox: its recent crash reports and logs, for developing the',
  'sandbox itself. They are read-only here and gone when the sandbox closes.',
  '',
  'They are not part of the repo: never copy them into the workspace and never commit them.',
  '',
  'Reports and freezes are those of this sandbox and its data folder only.',
  '',
  'crashes\\   the newest crash reports (what Windows logged when a sandbox ended, plus the memory log)',
  'freeze-report.txt   the last freeze, the programs that had just started, and all recorded freezes compared',
  'freezes\\   the last 3 freezes: the minutes before, the start, and what came after',
  '*.log       the last 256 KB of the PC memory log, the host watcher log, the flight log and the live-folders log',
  '',
].join('\r\n');

/** Whether this launch has the sandbox's own source repo among its projects (the launch folder or a mapped project). */
export function launchHasSandboxSource(folders: readonly string[], packageRoot: string): boolean {
  return folders.some((f) => isSandboxSourceRepo(f, packageRoot));
}

/** Copies this data folder's crash reports, freezes and log tails into <launchPath>\pc-logs. Returns the folder. */
export function stagePcLogs(storageRoot: string, dataPath: string, launchPath: string): string {
  const target = path.join(launchPath, 'pc-logs');
  const data = path.basename(dataPath);
  ensureDir(target);
  fs.writeFileSync(path.join(target, 'README.txt'), README, 'utf8');
  const crashes = path.join(storageRoot, 'logs', 'crashes');
  let names: string[] = [];
  try {
    assertNoLinks(storageRoot, crashes);
    names = fs
      .readdirSync(crashes)
      .filter((f) => /^crash-[\w.-]+\.txt$/.test(f))
      .sort();
  } catch {
    // No reports folder yet: none to copy.
  }
  // Another project's report quotes what ran in its sandbox.
  const reports = names.flatMap((name) => {
    const text = readBounded(storageRoot, path.join(crashes, name), MAX_REPORT_BYTES);
    return text && isReportOf(text.toString('utf8'), data) ? [{ name, text }] : [];
  });
  for (const { name, text } of reports.slice(-MAX_REPORTS)) {
    ensureDir(path.join(target, 'crashes'));
    fs.writeFileSync(path.join(target, 'crashes', name), text);
  }
  const freezes = allFreezes(storageRoot, data);
  if (freezes.length) fs.writeFileSync(path.join(target, 'freeze-report.txt'), freezeReport(freezes));
  const tails: readonly (readonly [string, string])[] = [
    [path.join(storageRoot, 'logs', 'host-memory-' + data + '.log'), 'host-memory.log'],
    [path.join(storageRoot, 'logs', 'host-sync-' + data + '.log'), 'host-sync.log'],
    [path.join(storageRoot, 'logs', 'host-flight-' + data + '.log'), 'host-flight.log'],
    [path.join(storageRoot, 'state', 'live-folders.log'), 'live-folders.log'],
  ];
  for (const [source, name] of tails) {
    try {
      assertNoLinks(storageRoot, source);
      assertNoLinks(storageRoot, source + '.1');
    } catch {
      // A link where a log should be: left out.
      continue;
    }
    const text = logTail(source, TAIL_BYTES);
    if (text) fs.writeFileSync(path.join(target, name), text);
  }
  // Whole: their start is what explains a freeze, and each has its own limit.
  for (const file of freezes.slice(-MAX_FREEZES).map((f) => freezeFile(storageRoot, f, 'log'))) {
    const text = readBounded(storageRoot, file, MAX_FREEZE_BYTES);
    if (!text) continue;
    ensureDir(path.join(target, 'freezes'));
    fs.writeFileSync(path.join(target, 'freezes', path.basename(file)), text);
  }
  return target;
}
