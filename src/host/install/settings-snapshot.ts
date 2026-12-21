// Your settings across a version switch: config.json and migrations.json of the user folder are copied before every
// switch (<user folder>\backups\versions\<from>-to-<to>-<stamp>), and after a switch to an OLDER version a probe asks
// it whether it accepts them. Older versions refuse a key they do not know, so the probe can offer the settings you
// had with that version, or put config.json aside while it runs. Nothing is ever deleted: the newer settings are kept
// and come back when you update again, unless you changed settings meanwhile (then both files stay). The storage
// folder (accounts, sign-ins, launches) is never read or moved here.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { applyEdits, modify } from 'jsonc-parser';
import { assertNoLinks, isLink } from '../../core/util/index.js';
import { JsonFile, safeRemove, writeJsonAtomic } from '../../shared/io/index.js';
import { z } from 'zod';

const FILES = ['config.json', 'migrations.json'] as const;
const KEEP = 20;
const PROBE_MS = 60 * 1000;

const ManifestSchema = z.object({
  from: z.string(),
  to: z.string(),
  at: z.string(),
  files: z.array(z.string()),
});
export type SnapshotManifest = z.infer<typeof ManifestSchema>;

/** <user folder>\backups\versions */
export const snapshotsDir = (userDir: string): string => path.join(userDir, 'backups', 'versions');

const two = (n: number): string => String(n).padStart(2, '0');

/** yyyyMMddHHmmss in local time, like the installer's snapshot names. */
export function stamp(now: Date): string {
  return (
    String(now.getFullYear()) +
    two(now.getMonth() + 1) +
    two(now.getDate()) +
    two(now.getHours()) +
    two(now.getMinutes()) +
    two(now.getSeconds())
  );
}

/**
 * Copies config.json and migrations.json to a new snapshot folder and keeps the 20 newest folders. Returns the folder,
 * or null when nothing could be saved (a link in the way, a read-only disk): a switch goes on without it.
 */
export function saveSettingsSnapshot(userDir: string, from: string | null, to: string, now: Date): string | null {
  try {
    const dir = path.join(snapshotsDir(userDir), (from ?? 'none') + '-to-' + to + '-' + stamp(now));
    assertNoLinks(userDir, dir);
    fs.mkdirSync(dir, { recursive: true });
    const copied: string[] = [];
    for (const name of FILES) {
      const source = path.join(userDir, name);
      if (!fs.existsSync(source) || isLink(source)) continue;
      fs.copyFileSync(source, path.join(dir, name));
      copied.push(name);
    }
    writeJsonAtomic(path.join(dir, 'manifest.json'), {
      from: from ?? 'none',
      to,
      at: now.toISOString(),
      files: copied,
    } satisfies SnapshotManifest);
    const root = snapshotsDir(userDir);
    const folders = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const old of folders.slice(KEEP)) {
      try {
        safeRemove(path.join(root, old), root);
      } catch {
        // In use or locked: it is pruned by a later switch.
      }
    }
    return dir;
  } catch {
    return null;
  }
}

/** What a probe of the older version said about your settings. */
export interface ProbeResult {
  /** It started and read the settings. */
  readonly ok: boolean;
  /** It refused them (`is not valid`): worth offering a way out. False for any other failure. */
  readonly refused: boolean;
  /** The settings it does not know, as `git.attribution`. */
  readonly keys: string[];
  /** The lines it listed for each problem (`  - git: Unrecognized key: "attribution"`). */
  readonly lines: string[];
}

/**
 * The keys named in a version's own "is not valid" output. Versions up to 1.38 say `  - git.attribution is not allowed
 * here` (several are joined with "; "); the plain zod text is `  - git: Unrecognized key: "attribution"`. Pure.
 */
export function refusedKeys(text: string): string[] {
  const keys: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('  - ')) continue;
    for (const match of line.matchAll(/([^\s;]+) is not allowed here/g)) keys.push(match[1]);
    const plain = /^\s+-\s+([^:]*):\s+Unrecognized keys?:\s+(.+)$/.exec(line);
    if (!plain) continue;
    const where = plain[1].trim();
    for (const name of plain[2].split(',').map((n) => n.trim().replace(/^"|"$/g, ''))) {
      if (name) keys.push(where && where !== '(root)' ? where + '.' + name : name);
    }
  }
  return keys;
}

/**
 * Runs `config path` of that version against this user folder: exit 0 means its settings load. Asynchronous: the web
 * server calls this, and an old version's cold start must not freeze its event loop.
 */
export function probeSettings(nodeExe: string, entry: string, userDir: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    execFile(
      nodeExe,
      [entry, 'config', 'path'],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: PROBE_MS,
        env: { ...process.env, AGENT_SANDBOX_HOME: userDir },
      },
      (error, stdout, stderr) => resolve(probeResult(error, stdout, stderr)),
    );
  });
}

function probeResult(error: Error | null, stdout: string, stderr: string): ProbeResult {
  if (!error) return { ok: true, refused: false, keys: [], lines: [] };
  const text = stderr + '\n' + stdout;
  const refused = text.includes('is not valid');
  return {
    ok: false,
    refused,
    keys: refused ? refusedKeys(text) : [],
    lines: refused ? text.split(/\r?\n/).filter((l) => l.startsWith('  - ')) : [],
  };
}

/** The newest snapshot taken when `version` was left (`<version>-to-*`) that holds a config.json, with its day. */
export function findOwnSnapshot(userDir: string, version: string): { dir: string; savedOn: string } | null {
  const root = snapshotsDir(userDir);
  let names: string[];
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return null;
  }
  const match = names
    .filter((n) => n.startsWith(version + '-to-') && fs.existsSync(path.join(root, n, 'config.json')))
    .sort()
    .reverse()[0];
  if (!match) return null;
  const when = /-(\d{4})(\d{2})(\d{2})\d{6}$/.exec(match);
  return { dir: path.join(root, match), savedOn: when ? when[1] + '-' + when[2] + '-' + when[3] : '' };
}

/** What can be done when the older version refused the settings. */
export interface SettingsProblem {
  readonly version: string;
  readonly keys: string[];
  readonly lines: string[];
  /**
   * strip: take out only the settings it refuses (every other setting, protections included, stays); snapshot: use the
   * settings you had with it (when its refusal names no setting to take out); none: nothing to change.
   */
  readonly offer: 'strip' | 'snapshot' | 'none';
  /** The day of the snapshot (yyyy-MM-dd), for `offer: 'snapshot'`. */
  readonly savedOn: string | null;
}

export function settingsProblem(userDir: string, version: string, probe: ProbeResult): SettingsProblem {
  const own = findOwnSnapshot(userDir, version);
  const hasConfig = fs.existsSync(path.join(userDir, 'config.json'));
  const offer = hasConfig && probe.keys.length ? 'strip' : own ? 'snapshot' : 'none';
  return { version, keys: probe.keys, lines: probe.lines, offer, savedOn: own?.savedOn ?? null };
}

/** config.json's text without these settings (`git.attribution`), comments and layout of the rest kept. Pure. */
export function withoutKeys(text: string, keys: readonly string[]): string {
  const format = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' } };
  let out = text;
  for (const key of keys) {
    try {
      // An array index ("mappings.0.x") must be a number for jsonc-parser.
      const path = key.split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part));
      out = applyEdits(out, modify(out, path, undefined, format));
    } catch {
      // A key that is not in the file (jsonc-parser throws on removing it) needs no removal.
    }
  }
  return out;
}

const sha256 = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** What the hold remembers about settings put aside. */
export interface AsideRecord {
  settingsAside: string | null;
  settingsPutHash: string | null;
}

/**
 * Carries out the offer. strip: your whole config.json is saved as config.newer.json, and config.json loses only the
 * settings the older version refuses (comments and every protection you set stay); more are taken out when it names
 * more. snapshot: the settings you had with that version are put in place. `defaults` (only when the person said so
 * outright, never from a blanket yes): config.json is moved away, so that version runs on its built-in defaults.
 * `probeAgain` must accept the result, else everything goes back.
 * Returns what the hold should remember (null: nothing was changed).
 */
export async function applySettingsOffer(
  userDir: string,
  problem: SettingsProblem,
  newSnapshot: string | null,
  probeAgain: () => Promise<ProbeResult>,
  existing: AsideRecord | null,
  defaults = false,
): Promise<AsideRecord | null> {
  const config = path.join(userDir, 'config.json');
  let newer: string;
  let undo: () => void;
  // The strip branch probes after each removal, so its last probe is the proof.
  let verified = false;
  if (defaults && fs.existsSync(config)) {
    const holder = newSnapshot ?? path.join(snapshotsDir(userDir), 'aside-' + stamp(new Date()));
    fs.mkdirSync(holder, { recursive: true });
    // Not config.newer.json: a strip made earlier saved yours whole there, and a second copy must not replace it.
    newer = path.join(holder, 'config.defaults-aside.json');
    fs.renameSync(config, newer);
    undo = () => fs.renameSync(newer, config);
  } else if (problem.offer === 'strip' && fs.existsSync(config)) {
    const holder = newSnapshot ?? path.join(snapshotsDir(userDir), 'aside-' + stamp(new Date()));
    fs.mkdirSync(holder, { recursive: true });
    newer = path.join(holder, 'config.newer.json');
    fs.copyFileSync(config, newer);
    undo = () => fs.copyFileSync(newer, config);
    let keys = problem.keys;
    for (let round = 0; !verified; round++) {
      fs.writeFileSync(config, withoutKeys(fs.readFileSync(newer, 'utf8'), keys));
      const probe = await probeAgain();
      if (probe.ok) {
        verified = true;
        break;
      }
      const more = probe.keys.filter((k) => !keys.includes(k));
      if (!probe.refused || !more.length || round >= 4) {
        undo();
        return null;
      }
      keys = [...keys, ...more];
    }
  } else if (problem.offer === 'snapshot') {
    const own = findOwnSnapshot(userDir, problem.version);
    if (!own) return null;
    newer = path.join(own.dir, 'config.newer.json');
    fs.copyFileSync(config, newer);
    fs.copyFileSync(path.join(own.dir, 'config.json'), config);
    undo = () => fs.copyFileSync(newer, config);
  } else return null;
  if (!verified && !(await probeAgain()).ok) {
    undo();
    return null;
  }
  return {
    // The first settings put aside are the ones that come back; a second step down keeps them.
    settingsAside: existing?.settingsAside ?? newer,
    settingsPutHash: fs.existsSync(config) ? sha256(config) : 'none',
  };
}

/**
 * Ending a hold: the settings put aside come back when config.json is still the one put in place. If you changed
 * settings meanwhile, both stay and the file's path is returned for the message. Never deletes.
 */
export function restoreAsideSettings(
  userDir: string,
  aside: AsideRecord,
): { restored: boolean; keptAt: string | null } {
  const from = aside.settingsAside;
  if (!from || !fs.existsSync(from)) return { restored: false, keptAt: null };
  const config = path.join(userDir, 'config.json');
  const unchanged =
    aside.settingsPutHash === 'none'
      ? !fs.existsSync(config)
      : fs.existsSync(config) && aside.settingsPutHash === sha256(config);
  if (!unchanged) return { restored: false, keptAt: from };
  fs.copyFileSync(from, config);
  return { restored: true, keptAt: null };
}

// `file` is the saved file's plain name in the same folder (config.newer.json, or config.defaults-aside.json). A marker
// without one (an older write) means config.newer.json.
const PendingSchema = z.object({ file: z.string().optional(), settingsPutHash: z.string().nullable() });

/** A plain file name: no separators, no "..", not empty. */
const isPlainName = (name: string): boolean => name !== '' && name !== '..' && name !== '.' && !/[\\/:]/.test(name);

/** True when `file` lies inside `dir` (compared as resolved, case-insensitive paths). */
export function isInside(dir: string, file: string): boolean {
  const base = path.resolve(dir).toLowerCase();
  const target = path.resolve(file).toLowerCase();
  return target.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

/**
 * A hold that another account ended (the scheduled task as SYSTEM, another user) must not decide about your settings:
 * it leaves `restore-pending.json` beside the saved file, and your next start completes the restore.
 */
export function markRestorePending(aside: AsideRecord): void {
  if (!aside.settingsAside) return;
  writeJsonAtomic(path.join(path.dirname(aside.settingsAside), 'restore-pending.json'), {
    file: path.basename(aside.settingsAside),
    settingsPutHash: aside.settingsPutHash,
  });
}

/**
 * Completes the restores other accounts left for this user folder. Returns the file that was kept because config.json
 * changed meanwhile, or null. Only the folders under this user's own backups are looked at.
 */
export function completePendingRestores(userDir: string): string | null {
  const root = snapshotsDir(userDir);
  let kept: string | null = null;
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return null; // No snapshots yet: nothing is pending.
  }
  for (const name of names) {
    const dir = path.join(root, name);
    const marker = path.join(dir, 'restore-pending.json');
    if (!fs.existsSync(marker) || isLink(dir) || isLink(marker)) continue;
    try {
      const pending = new JsonFile(PendingSchema, marker).read();
      const file = pending?.file ?? 'config.newer.json';
      if (pending && isPlainName(file)) {
        const result = restoreAsideSettings(userDir, {
          settingsAside: path.join(dir, file),
          settingsPutHash: pending.settingsPutHash,
        });
        if (result.keptAt) kept = result.keptAt;
      }
      fs.rmSync(marker, { force: true });
    } catch {
      // Unreadable or unwritable: left in place, tried again at the next start.
    }
  }
  return kept;
}

/** The manifest of a snapshot folder, or null. */
export function readManifest(dir: string): SnapshotManifest | null {
  return new JsonFile(ManifestSchema, path.join(dir, 'manifest.json')).read();
}
