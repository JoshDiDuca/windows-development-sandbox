// The sandbox layer of Claude's user settings: what you set in the sandbox's own Claude settings (kept on this PC),
// merged over the settings.json copied from this PC at every boot. Pure; the guest merges at boot and the host
// re-merges into a running sandbox's file with the same function.

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Keys inside `permissions` whose lists add up instead of being replaced. */
const UNION_PERMISSIONS = ['allow', 'ask', 'deny', 'additionalDirectories'];

/** Layer entries first, then the copied ones the layer does not repeat. */
function union(layer: readonly unknown[], copied: readonly unknown[]): unknown[] {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const v of [...layer, ...copied]) {
    const id = JSON.stringify(v);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(v);
  }
  return out;
}

function mergeValue(copied: unknown, layer: unknown, path: readonly string[]): unknown {
  if (isObject(layer) && isObject(copied)) return mergeObject(copied, layer, path);
  // The layer's value wins; a layer object over a scalar replaces it, with its nulls dropped.
  return isObject(layer) ? mergeObject({}, layer, path) : layer;
}

function mergeObject(copied: Json, layer: Json, path: readonly string[]): Json {
  const out: Json = { ...copied };
  for (const [key, value] of Object.entries(layer)) {
    if (value === null) {
      delete out[key];
      continue;
    }
    const here = [...path, key];
    const unions = path.length === 1 && path[0] === 'permissions' && UNION_PERMISSIONS.includes(key);
    if (unions && Array.isArray(value) && (out[key] === undefined || Array.isArray(out[key])))
      out[key] = union(value, (out[key] as unknown[] | undefined) ?? []);
    else out[key] = mergeValue(out[key], value, here);
  }
  return out;
}

/**
 * `copied` (this PC's settings.json, or what the sandbox has) with `layer` on top: objects merge deeply, the layer's
 * scalars and lists win, `permissions.allow|ask|deny|additionalDirectories` are unions (layer first, no duplicates),
 * `env` merges by name, and a layer value of null deletes the key.
 */
export function mergeSandboxLayer(copied: unknown, layer: unknown): Json {
  const base = isObject(copied) ? copied : {};
  return isObject(layer) ? mergeObject(base, layer, []) : { ...base };
}
