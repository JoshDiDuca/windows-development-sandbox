// Claude's plugin and `env` keys across restarts: the record of the last boot (key names and hashes, never a value) and
// the rule that one plugin is enabled from one marketplace only. Pure; the boot and the host both use it.
import { createHash } from 'node:crypto';
import { z } from 'zod';

/** The settings.json sections merged key by key between this PC and the sandbox. */
export const MERGED_SETTING_KEYS = ['enabledPlugins', 'extraKnownMarketplaces', 'env'] as const;

/** Where the record of the last boot is kept, in the sandbox's Claude folder. */
export const PLUGIN_BASE_FILE = 'sandbox-plugin-base.json';

const hashes = z.record(z.string(), z.string());
export const PluginBaseSchema = z.object({
  version: z.literal(1),
  /** What this PC had at the last boot, per section (a section never staged is absent). */
  pc: z.partialRecord(z.enum([...MERGED_SETTING_KEYS, 'installed', 'marketplaces']), hashes),
  /** What was put over the merge (sandbox layer, missing files): a key still holding it is not your change. */
  ours: z.partialRecord(z.enum(MERGED_SETTING_KEYS), z.record(z.string(), z.string().nullable())),
});
export type PluginBase = z.output<typeof PluginBaseSchema>;

function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (typeof v !== 'object' || v === null) return JSON.stringify(v) ?? 'null';
  const o = v as Record<string, unknown>;
  return (
    '{' +
    Object.keys(o)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canonical(o[k]))
      .join(',') +
    '}'
  );
}

/** A value's fingerprint, independent of the order of its keys. */
export function valueHash(v: unknown): string {
  return createHash('sha256').update(canonical(v)).digest('hex').slice(0, 32);
}

/**
 * The record after the sandbox layer was put into a running sandbox's settings.json (`written`): those keys are the
 * layer's, so removing them from the layer later gives the PC's value back.
 */
export function markLayerKeys(
  base: PluginBase,
  layer: Readonly<Record<string, unknown>>,
  written: Readonly<Record<string, unknown>>,
): PluginBase {
  const ours: PluginBase['ours'] = { ...base.ours };
  for (const section of MERGED_SETTING_KEYS) {
    const set = layer[section];
    if (typeof set !== 'object' || set === null) continue;
    const now = (written[section] ?? {}) as Record<string, unknown>;
    const entries = Object.keys(set).map((k) => [k, Object.hasOwn(now, k) ? valueHash(now[k]) : null] as const);
    ours[section] = { ...ours[section], ...Object.fromEntries(entries) };
  }
  return { ...base, ours };
}

/**
 * The `name@marketplace` keys to turn off so that no plugin name is enabled twice. `rank` says which to keep (higher
 * wins); on a tie the official marketplace, then the alphabet.
 */
export function duplicatePlugins(
  enabled: Readonly<Record<string, unknown>>,
  rank: (key: string) => number = () => 0,
): string[] {
  const byName = new Map<string, string[]>();
  for (const [key, value] of Object.entries(enabled)) {
    if (value !== true) continue;
    const at = key.lastIndexOf('@');
    const name = (at > 0 ? key.slice(0, at) : key).toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), key]);
  }
  const official = (key: string): number => (key.endsWith('@claude-plugins-official') ? 0 : 1);
  return [...byName.values()].flatMap((keys) =>
    keys.sort((a, b) => rank(b) - rank(a) || official(a) - official(b) || a.localeCompare(b)).slice(1),
  );
}
