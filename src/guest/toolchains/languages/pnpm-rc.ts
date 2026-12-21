// pnpm's global settings files (rc for pnpm 7 to 10, config.yaml for 11): the sandbox's lines are added, a line the
// user already has for the same key stays.

const keyOf = (line: string): string | null => {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) return null;
  const sep = trimmed.search(/[=:]/);
  return (sep < 0 ? trimmed : trimmed.slice(0, sep)).trim().toLowerCase() || null;
};

/** The setting names an rc or yaml text has (comments and blank lines hold none). */
const keysOf = (text: string): Set<string> => new Set(text.split(/\r?\n/).flatMap((l) => keyOf(l) ?? []));

/**
 * `existing` plus the lines of `wanted` whose key it does not have yet (comments of `wanted` come with the first one
 * added). Null when nothing is missing, so the file is not written again.
 */
export function mergeRc(existing: string, wanted: string): string | null {
  const have = keysOf(existing);
  const comments: string[] = [];
  const added: string[] = [];
  for (const line of wanted.split(/\r?\n/)) {
    const key = keyOf(line);
    if (key === null) {
      if (line.trim()) comments.push(line);
    } else if (!have.has(key)) {
      added.push(line.trim());
    }
  }
  if (!added.length) return null;
  const head = existing && !existing.endsWith('\n') ? existing + '\n' : existing;
  return head + comments.join('\n') + '\n' + added.join('\n') + '\n';
}
