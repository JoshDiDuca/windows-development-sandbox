// Claude's plugins and settings.json across restarts. Each boot used to copy this PC's files over the sandbox's, which
// lost what you installed, enabled or set inside. Now the plugin records and the plugin and `env` keys of settings.json
// are merged per key, three ways: what this PC had at the last boot, what it has now, and what the sandbox has. A key
// the sandbox changed wins; every other key follows this PC.
import fs from 'node:fs';
import path from 'node:path';
import {
  duplicatePlugins,
  mergeSandboxLayer,
  MERGED_SETTING_KEYS,
  PLUGIN_BASE_FILE,
  PluginBaseSchema,
  valueHash,
  type PluginBase,
} from '../../shared/claude/index.js';
import { readValid, writeFileAtomic } from '../../shared/io/json.js';
import { isSafeFileName, translatePaths } from '../../shared/paths/claude-paths.js';

const INSTALLED = 'installed_plugins.json';
const MARKETPLACES = 'known_marketplaces.json';
const BINDINGS = 'plugin-directory-bindings.json';
/** Marketplaces whose plugins are not listed in installed_plugins.json. */
const UNTRACKED = new Set(['synced', 'inline', 'builtin', 'skills-dir']);

type Json = Record<string, unknown>;

export interface PersistOptions {
  readonly claudeDir: string;
  /** The staged copy of this PC's settings (`<launch>\claude-profile`). */
  readonly source: string;
  readonly hostConfigDir: string | null;
  /** The staged items; only settings.json and plugins are looked at. */
  readonly items: readonly string[];
  readonly overwrite: boolean;
  /** The sandbox layer file, applied last (it may not exist). */
  readonly layerFile: string;
  /** Copies a folder's files into another; `mirror` also removes what the source does not have. */
  readonly copyTree: (from: string, to: string, mirror: boolean) => Promise<void>;
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const asObject = (v: unknown): Json => (isObject(v) ? v : {});
const own = <T>(o: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.hasOwn(o, key) ? o[key] : undefined;
const hashAll = (o: Json, sig: (v: unknown) => unknown = (v) => v): Record<string, string> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, valueHash(sig(v))]));

export interface Merged {
  readonly values: Json;
  /** Keys the sandbox changed (added, set or removed): its own value was kept. */
  readonly changed: ReadonlySet<string>;
}

export interface MergeRules {
  /** What of a value makes it "changed" (volatile fields left out). */
  readonly sig?: (v: unknown) => unknown;
  /** Both mean the same: whether the sandbox's copy is the newer one. */
  readonly newer?: (sandbox: unknown, pc: unknown) => boolean;
  /** A sandbox entry that cannot be used (its files are gone) counts as unchanged. */
  readonly broken?: (sandbox: unknown, pc: unknown) => boolean;
}

/**
 * The three-way merge of one section. `base` holds the hashes of the last boot; null when there is none, and then every
 * sandbox entry stays and this PC's others are added. `sandbox` null: there is nothing to keep.
 */
export function mergeKeys(
  pc: Json,
  sandbox: Json | null,
  base: Readonly<Record<string, string>> | null,
  ours: Readonly<Record<string, string | null>> = {},
  rules: MergeRules = {},
): Merged {
  const sig = rules.sig ?? ((v: unknown) => v);
  const values: [string, unknown][] = [];
  const changed = new Set<string>();
  const keys = new Set([...Object.keys(pc), ...Object.keys(sandbox ?? {}), ...Object.keys(base ?? {})]);
  keys.delete('__proto__');
  for (const key of keys) {
    const mine = sandbox ? own(sandbox, key) : undefined;
    const theirs = own(pc, key);
    const mineHash = mine === undefined ? null : valueHash(sig(mine));
    const theirsHash = theirs === undefined ? null : valueHash(sig(theirs));
    let keep = false;
    if (sandbox && !base) keep = mine !== undefined;
    else if (sandbox && base)
      keep = mineHash !== (own(base, key) ?? null) && !(Object.hasOwn(ours, key) && ours[key] === mineHash);
    if (keep && mine !== undefined && theirs !== undefined && rules.broken?.(mine, theirs)) keep = false;
    if (keep && mineHash !== theirsHash) changed.add(key);
    // The same on both sides is no change; only the newer copy (its timestamps) is picked.
    else if (mineHash === theirsHash) keep = mine !== undefined && (rules.newer?.(mine, theirs) ?? false);
    const value = keep ? mine : theirs;
    if (value !== undefined) values.push([key, value]);
  }
  return { values: Object.fromEntries(values), changed };
}

// ---------------------------------------------------------------- files

/** A JSON object file, with this PC's Claude folder rewritten to the sandbox's; null when absent or unreadable. */
function readObject(file: string, from: string | null = null, to = ''): Json | null {
  try {
    let text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (from) text = translatePaths(text, from, to);
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : null;
  } catch {
    return null; // Missing or not JSON: there is nothing to keep or to take from it.
  }
}

/** Writes only when the content differs. A share that refuses rename-over gets a plain write. */
function writeObject(file: string, value: unknown): void {
  const text = JSON.stringify(value, null, 2) + '\n';
  try {
    if (fs.readFileSync(file, 'utf8') === text) return;
  } catch {
    // Not there yet: written below.
  }
  try {
    writeFileAtomic(file, text);
  } catch {
    fs.writeFileSync(file, text, 'utf8');
  }
}

function folders(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isSafeFileName(e.name))
      .map((e) => e.name);
  } catch {
    return []; // No such folder: nothing to copy from it.
  }
}

/** Copies the files directly in `from` that are missing or older in `to`. */
function copyNewerFiles(from: string, to: string, skip: ReadonlySet<string> = new Set()): void {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (!entry.isFile() || skip.has(entry.name) || !isSafeFileName(entry.name)) continue;
    const source = fs.statSync(path.join(from, entry.name));
    const target = path.join(to, entry.name);
    try {
      if (fs.statSync(target).mtimeMs >= source.mtimeMs - 2) continue;
    } catch {
      // Not there yet: copied below.
    }
    fs.mkdirSync(to, { recursive: true });
    fs.copyFileSync(path.join(from, entry.name), target);
    fs.utimesSync(target, source.atime, source.mtime);
  }
}

// ---------------------------------------------------------------- the plugin records

const entriesOf = (v: unknown): Json[] => (Array.isArray(v) ? v.filter(isObject) : []);
const hasFiles = (entry: unknown): boolean =>
  entriesOf(entry).some((e) => typeof e.installPath === 'string' && fs.existsSync(e.installPath));
const installSig = (v: unknown): unknown =>
  entriesOf(v).map(({ installedAt: _at, lastUpdated: _updated, ...rest }) => rest);
const marketSig = (v: unknown): unknown => {
  const { lastUpdated: _updated, ...rest } = asObject(v);
  return rest;
};
const updatedAt = (v: unknown): string =>
  (Array.isArray(v) ? entriesOf(v) : [asObject(v)])
    .map((e) => (typeof e.lastUpdated === 'string' ? e.lastUpdated : ''))
    .sort()
    .at(-1) ?? '';
const newer = (sandbox: unknown, pc: unknown): boolean => updatedAt(sandbox) > updatedAt(pc);

/** `[name, marketplace]` of a plugin key, or null when either is not a plain folder name. */
function partsOf(key: string): [string, string] | null {
  const at = key.lastIndexOf('@');
  const name = key.slice(0, at);
  const market = key.slice(at + 1);
  return at > 0 && isSafeFileName(name) && isSafeFileName(market) ? [name, market] : null;
}

/**
 * A directory marketplace recorded where nothing is (another home on the PC), whose folder was copied to
 * `plugins\marketplaces\<name>`, is pointed there.
 */
function relink(values: Json, plugins: string, staged: string): Json {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => {
      const source = asObject(asObject(value).source);
      const recorded = source.path;
      if (source.source !== 'directory' || typeof recorded !== 'string' || !isSafeFileName(name)) return [name, value];
      const target = path.join(plugins, 'marketplaces', name);
      const copied = fs.existsSync(target) || fs.existsSync(path.join(staged, 'marketplaces', name));
      if (!copied || fs.existsSync(recorded)) return [name, value];
      const next: Json = { ...asObject(value), source: { ...source, path: target } };
      if ('installLocation' in next) next.installLocation = target;
      return [name, next];
    }),
  );
}

interface PluginPlan {
  readonly installed: Merged | null;
  readonly markets: Merged | null;
  readonly pcInstalled: Json;
  readonly pcMarkets: Json;
  /** Records to write (file name and content). */
  readonly records: readonly (readonly [string, Json])[];
  /** Folders under plugins\ to remove once the records no longer name them. */
  readonly removed: readonly string[];
}

/** Cache and marketplace folders of what this PC removed and the sandbox had left alone. */
function removedFolders(plugins: string, plan: Omit<PluginPlan, 'records' | 'removed'>, mine: Json[]): string[] {
  const [myInstalled = {}, myMarkets = {}] = mine;
  const removed: string[] = [];
  const { installed, markets, pcInstalled } = plan;
  const kept = Object.values(installed?.values ?? {})
    .flatMap(entriesOf)
    .map((e) => (typeof e.installPath === 'string' ? e.installPath.toLowerCase() : ''));
  if (installed)
    for (const key of Object.keys(myInstalled)) {
      const parts = partsOf(key);
      if (!parts || Object.hasOwn(installed.values, key) || Object.hasOwn(pcInstalled, key)) continue;
      if (installed.changed.has(key)) continue;
      const folder = path.join('cache', parts[1], parts[0]);
      const full = path.join(plugins, folder).toLowerCase() + path.sep;
      if (!kept.some((p) => p.startsWith(full))) removed.push(folder);
    }
  if (markets)
    for (const name of Object.keys(myMarkets))
      if (!Object.hasOwn(markets.values, name) && isSafeFileName(name)) removed.push(path.join('marketplaces', name));
  return removed;
}

function planRecords(o: PersistOptions, base: PluginBase | null): PluginPlan {
  const staged = path.join(o.source, 'plugins');
  const plugins = path.join(o.claudeDir, 'plugins');
  const pcFile = (name: string): Json | null => readObject(path.join(staged, name), o.hostConfigDir, o.claudeDir);
  const myFile = (name: string): Json | null => readObject(path.join(plugins, name), o.hostConfigDir, o.claudeDir);
  const records: [string, Json][] = [];

  const pcInstalledFile = pcFile(INSTALLED);
  const myInstalledFile = myFile(INSTALLED);
  const pcInstalled = asObject(pcInstalledFile?.plugins);
  const myInstalled = asObject(myInstalledFile?.plugins);
  let installed: Merged | null = null;
  if (pcInstalledFile) {
    installed = mergeKeys(
      pcInstalled,
      myInstalledFile ? myInstalled : null,
      base?.pc.installed ?? null,
      {},
      {
        sig: installSig,
        newer,
        broken: (mine) => !hasFiles(mine),
      },
    );
    records.push([INSTALLED, { ...pcInstalledFile, ...(myInstalledFile ?? {}), plugins: installed.values }]);
  }

  const pcMarketFile = pcFile(MARKETPLACES);
  const myMarketFile = myFile(MARKETPLACES);
  const pcMarkets = pcMarketFile ? relink(pcMarketFile, plugins, staged) : {};
  const myMarkets = myMarketFile ? relink(myMarketFile, plugins, staged) : null;
  let markets: Merged | null = null;
  if (pcMarketFile) {
    markets = mergeKeys(pcMarkets, myMarkets, base?.pc.marketplaces ?? null, {}, { sig: marketSig, newer });
    // A marketplace this PC removed stays while a plugin that is kept came from it.
    const used = new Set(Object.keys(installed?.values ?? {}).map((k) => partsOf(k)?.[1]));
    for (const [name, value] of Object.entries(myMarkets ?? {}))
      if (used.has(name) && !Object.hasOwn(markets.values, name)) markets.values[name] = value;
    records.push([MARKETPLACES, markets.values]);
  } else if (myMarkets) records.push([MARKETPLACES, myMarkets]);

  const pcBindings = pcFile(BINDINGS);
  if (pcBindings) {
    const mine = myFile(BINDINGS);
    const bindings = { ...asObject(pcBindings.bindings), ...asObject(mine?.bindings) };
    records.push([BINDINGS, { ...pcBindings, ...(mine ?? {}), bindings }]);
  }

  const plan = { installed, markets, pcInstalled, pcMarkets };
  return { ...plan, records, removed: removedFolders(plugins, plan, [myInstalled, myMarkets ?? {}]) };
}

/** Whether the record kept for a key is the sandbox's own, not this PC's. */
function isSandboxes(merged: Merged | null, pc: Json, key: string): boolean {
  if (!merged) return false;
  return merged.changed.has(key) || (Object.hasOwn(merged.values, key) && merged.values[key] !== own(pc, key));
}

/** One marketplace's plugin cache: PC files are added; the sandbox's own or uninstalled plugins are left alone. */
async function copyCache(o: PersistOptions, plan: PluginPlan, market: string): Promise<void> {
  const from = path.join(o.source, 'plugins', 'cache', market);
  const to = path.join(o.claudeDir, 'plugins', 'cache', market);
  const names = folders(from);
  const wanted = names.filter((name) => {
    const key = name + '@' + market;
    if (!isSandboxes(plan.installed, plan.pcInstalled, key)) return true;
    const kept = own(plan.installed!.values, key);
    return kept !== undefined && !hasFiles(kept);
  });
  if (wanted.length === names.length) return o.copyTree(from, to, false);
  for (const name of wanted) await o.copyTree(path.join(from, name), path.join(to, name), false);
}

/**
 * This PC's plugin files into the sandbox's plugins folder. Nothing of the sandbox's own goes: `data` (what plugins
 * saved) and `synced` (claude.ai plugins, one folder per account) are only filled where the sandbox has none.
 */
async function copyPluginFiles(o: PersistOptions, plan: PluginPlan): Promise<void> {
  const staged = path.join(o.source, 'plugins');
  const plugins = path.join(o.claudeDir, 'plugins');
  fs.mkdirSync(plugins, { recursive: true });
  copyNewerFiles(staged, plugins, new Set([INSTALLED, MARKETPLACES, BINDINGS]));
  for (const top of folders(staged)) {
    const from = path.join(staged, top);
    const to = path.join(plugins, top);
    if (top === '.trash') continue;
    if (top === 'data' || top === 'synced') {
      copyNewerFiles(from, to);
      for (const name of folders(from))
        if (!fs.existsSync(path.join(to, name))) await o.copyTree(path.join(from, name), path.join(to, name), false);
    } else if (top === 'marketplaces') {
      for (const name of folders(from)) {
        const target = path.join(to, name);
        const exists = fs.existsSync(target);
        if (exists && isSandboxes(plan.markets, plan.pcMarkets, name)) continue;
        await o.copyTree(path.join(from, name), target, exists && Object.hasOwn(plan.pcMarkets, name));
      }
    } else if (top === 'cache') {
      for (const market of folders(from)) await copyCache(o, plan, market);
    } else {
      copyNewerFiles(from, to);
      for (const name of folders(from)) await o.copyTree(path.join(from, name), path.join(to, name), false);
    }
  }
}

// ---------------------------------------------------------------- settings.json

interface SettingsPlan {
  readonly value: Json;
  readonly pc: PluginBase['pc'];
  readonly ours: PluginBase['ours'];
}

interface Enabled {
  readonly layer: Json;
  readonly chosen: ReadonlySet<string>;
  readonly current: Json;
  readonly pc: Json;
  readonly notes: string[];
}

/** Turns off enabled plugins whose files are missing; returns their keys. */
function disableMissing(o: PersistOptions, enabled: Json, notes: string[]): string[] {
  const file = readObject(path.join(o.claudeDir, 'plugins', INSTALLED), o.hostConfigDir, o.claudeDir);
  if (!file) return [];
  const off: string[] = [];
  for (const [key, on] of Object.entries(enabled)) {
    const parts = partsOf(key);
    if (on !== true || !parts || UNTRACKED.has(parts[1])) continue;
    if (hasFiles(own(asObject(file.plugins), key))) continue;
    enabled[key] = false;
    off.push(key);
    notes.push(key + ' is off: its files are not in the sandbox');
  }
  return off;
}

/** No plugin name is on twice: the layer's, else the one you enabled inside, else the sandbox's, else this PC's. */
function disableDuplicates(enabled: Json, from: Enabled): void {
  const rank = (key: string): number => {
    if (from.layer[key] === true) return 4;
    if (from.current[key] === true) return from.chosen.has(key) ? 3 : 2;
    return from.pc[key] === true ? 1 : 0;
  };
  for (const key of duplicatePlugins(enabled, rank)) {
    enabled[key] = false;
    from.notes.push(key + ' is off: the same plugin is on from another marketplace');
  }
}

/** The keys of one section that differ between the merge and what is written: ours, not a change of yours. */
function differences(before: Json, after: Json, keys: ReadonlySet<string>): Record<string, string | null> {
  const out: [string, string | null][] = [];
  for (const k of keys) {
    const was = Object.hasOwn(before, k) ? valueHash(before[k]) : null;
    const now = Object.hasOwn(after, k) ? valueHash(after[k]) : null;
    if (was !== now) out.push([k, now]);
  }
  return Object.fromEntries(out);
}

/** The settings.json the sandbox gets; null when there is nothing to write. */
function planSettings(o: PersistOptions, base: PluginBase | null, notes: string[]): SettingsPlan | null {
  const file = path.join(o.claudeDir, 'settings.json');
  const current = readObject(file);
  const takePc = o.items.includes('settings.json') && (o.overwrite || !fs.existsSync(file));
  const pc = takePc ? readObject(path.join(o.source, 'settings.json'), o.hostConfigDir, o.claudeDir) : null;
  const hasLayer = fs.existsSync(o.layerFile);
  const layer = hasLayer ? readObject(o.layerFile) : null;
  if (hasLayer && !layer) notes.push('the sandbox layer is not valid JSON; it was not applied');

  let value: Json = { ...(pc ?? current ?? {}) };
  const pcHashes: PluginBase['pc'] = {};
  const chosen = new Set<string>();
  if (pc)
    for (const key of MERGED_SETTING_KEYS) {
      const theirs = asObject(pc[key]);
      const mine = current ? asObject(current[key]) : null;
      const merged = mergeKeys(theirs, mine, base?.pc[key] ?? null, base?.ours[key] ?? {});
      pcHashes[key] = hashAll(theirs);
      if (key === 'enabledPlugins') for (const k of merged.changed) chosen.add(k);
      if (Object.keys(merged.values).length || isObject(pc[key]) || isObject(current?.[key]))
        value[key] = merged.values;
    }
  const merged = { ...value }; // As the merge left it; keys are replaced below, never changed in place.
  if (layer) value = mergeSandboxLayer(value, layer);
  if (isObject(value.extraKnownMarketplaces))
    value.extraKnownMarketplaces = relink(
      value.extraKnownMarketplaces,
      path.join(o.claudeDir, 'plugins'),
      path.join(o.source, 'plugins'),
    );

  const ours: PluginBase['ours'] = {};
  const layerSet = (key: string): Set<string> => new Set(Object.keys(asObject(layer?.[key])));
  let missing: string[] = [];
  if (isObject(value.enabledPlugins)) {
    const enabled = { ...value.enabledPlugins };
    missing = disableMissing(o, enabled, notes);
    value.enabledPlugins = enabled;
  }
  // Recorded before the duplicates go: turning a duplicate off stays, so it cannot come back when you drop the other.
  for (const key of MERGED_SETTING_KEYS) {
    const keys = layerSet(key);
    if (key === 'enabledPlugins') for (const k of missing) keys.add(k);
    ours[key] = differences(asObject(merged[key]), asObject(value[key]), keys);
  }
  if (isObject(value.enabledPlugins))
    disableDuplicates(value.enabledPlugins, {
      layer: asObject(layer?.enabledPlugins),
      chosen,
      current: asObject(current?.enabledPlugins),
      pc: asObject(pc?.enabledPlugins),
      notes,
    });

  if (!pc && !current && !layer) return null;
  return { value, pc: pcHashes, ours };
}

// ---------------------------------------------------------------- the boot step

/**
 * Brings this PC's plugins and settings.json into the sandbox's Claude folder, keeping what was changed inside. An
 * interrupted boot is safe: files are copied before the records that name them, folders go only after, and the record
 * of this boot is written last. Returns notes for the boot log (never a value of a setting).
 */
export async function persistClaudeConfig(o: PersistOptions): Promise<string[]> {
  const notes: string[] = [];
  const baseFile = path.join(o.claudeDir, PLUGIN_BASE_FILE);
  const base = readValid(PluginBaseSchema, baseFile);
  const staged = path.join(o.source, 'plugins');
  const plugins = path.join(o.claudeDir, 'plugins');
  fs.mkdirSync(o.claudeDir, { recursive: true });

  let plan: PluginPlan | null = null;
  if (o.items.includes('plugins') && fs.existsSync(staged)) {
    if (!o.overwrite && fs.existsSync(plugins)) notes.push("kept the sandbox's plugins");
    else {
      plan = planRecords(o, base);
      await copyPluginFiles(o, plan);
      for (const [name, value] of plan.records) writeObject(path.join(plugins, name), value);
    }
  }

  const settings = planSettings(o, base, notes);
  if (settings) writeObject(path.join(o.claudeDir, 'settings.json'), settings.value);
  for (const folder of plan?.removed ?? []) fs.rmSync(path.join(plugins, folder), { recursive: true, force: true });

  if (o.overwrite) {
    const pc: PluginBase['pc'] = { ...base?.pc, ...settings?.pc };
    if (plan?.installed) pc.installed = hashAll(plan.pcInstalled, installSig);
    if (plan?.markets) pc.marketplaces = hashAll(plan.pcMarkets, marketSig);
    const next: PluginBase = { version: 1, pc, ours: settings?.ours ?? base?.ours ?? {} };
    writeObject(baseFile, next);
  }
  return notes;
}
