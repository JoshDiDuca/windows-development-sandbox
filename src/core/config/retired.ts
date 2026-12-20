// Settings that were removed (docs/design/no-stubs.md): an old file that still has one loads, and the value is ignored.
// Pure (no lodash, no Node), so the local-config code can use it too. Later removals only extend the list.

/** The settings paths removed in 1.36.0: Android, Flutter, React Native and their four sign-ins. */
export const RETIRED_SETTINGS: readonly (readonly string[])[] = [
  ['toolchains', 'android'],
  ['toolchains', 'flutter'],
  ['toolchains', 'reactNative'],
  ['accounts', 'keystore'],
  ['accounts', 'play'],
  ['accounts', 'expo'],
  ['accounts', 'appstore'],
];

const has = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The object that holds the last key of `path`, when every parent on the way is a plain object. */
function parentOf(raw: unknown, path: readonly string[]): Record<string, unknown> | null {
  let node: unknown = raw;
  for (const key of path.slice(0, -1)) {
    if (!isPlainObject(node) || !has(node, key)) return null;
    node = node[key];
  }
  return isPlainObject(node) && has(node, path[path.length - 1]) ? node : null;
}

/** The retired settings a parsed file has (each as its path), for the migration that removes them. */
export function retiredIn(raw: unknown): string[][] {
  return RETIRED_SETTINGS.filter((path) => parentOf(raw, path) !== null).map((path) => [...path]);
}

/** A copy of a parsed settings file without the retired settings (anything else is returned as it is). */
export function dropRetired(raw: unknown): unknown {
  const found = retiredIn(raw);
  if (!found.length) return raw;
  try {
    const copy = structuredClone(raw);
    for (const path of found) {
      const parent = parentOf(copy, path);
      if (parent) delete parent[path[path.length - 1]];
    }
    return copy;
  } catch {
    // Parsed JSON always clones; anything odd is left as it is and fails validation with a clear message.
    return raw;
  }
}
