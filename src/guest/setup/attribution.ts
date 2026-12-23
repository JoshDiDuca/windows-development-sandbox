// Keeping AI attribution out of commits and pull requests (provisioning.git.attribution = false). Boot writes
// what these return (managed-policy.ts, git-identity.ts, the daemon's agent environment), the self-test checks them.
// Claude has settings for it (claudeManagedSettings), Aider has environment variables, Codex has no switch in the
// installed version (it is told in its prompt); the commit-msg hook is the catch-all that works whatever agent wrote
// the commit.
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Lines of a commit message that sign it as an AI agent. Extended regular expressions that mean the same to JavaScript
 * (flag i) and to sed -E (address flag I): no `/` or `#` or `'`, and only `\s` as a class.
 */
export const ATTRIBUTION_LINES: readonly string[] = [
  '^\\s*co-authored-by:.*(claude|anthropic|noreply@anthropic\\.com|codex|openai|copilot|gemini|cursor|aider)',
  'generated with \\[(claude code|codex|copilot|gemini cli|cursor)\\]',
  '🤖 generated with',
];

const LINE_PATTERNS = ATTRIBUTION_LINES.map((p) => new RegExp(p, 'i'));

/** True when the line signs the commit as an AI agent. */
export function isAttributionLine(line: string): boolean {
  return LINE_PATTERNS.some((p) => p.test(line));
}

/**
 * A commit message without its AI attribution lines. Other co-authors and every other line stay; blank lines the
 * removal leaves at the end go too. A message with nothing to remove comes back unchanged.
 */
export function stripAttribution(message: string): string {
  const eol = message.includes('\r\n') ? '\r\n' : '\n';
  const lines = message.split(/\r?\n/);
  const kept = lines.filter((l) => !isAttributionLine(l));
  if (kept.length === lines.length) return message;
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') kept.pop();
  return kept.length ? kept.join(eol) + eol : '';
}

/** The `-e '\#...#Id'` arguments of sed that delete the same lines as stripAttribution. */
export function attributionSedArguments(): string {
  return ATTRIBUTION_LINES.map((p) => "-e '\\#" + p + "#Id'").join(' ');
}

/** The placeholder in sandbox/githooks/strip-attribution.sh that attributionSedArguments replaces. */
export const SED_PLACEHOLDER = '@ATTRIBUTION_SED@';

/** The text of a hook file: the template with the sed arguments, and LF line endings (sh refuses CRLF). */
export function hookScript(template: string): string {
  return template.replace(/\r\n/g, '\n').replace(SED_PLACEHOLDER, attributionSedArguments());
}

/** The name of the attribution hook in the git configuration (hook.<name>.event and .command). */
export const CONFIG_HOOK = 'sandbox-attribution';
const STRIP_FILE = 'strip-attribution';

/** Does this Git (`git --version`) run hooks defined in the configuration? Since 2.54; an unreadable answer is no. */
export function hasConfigHooks(version: string): boolean {
  const m = /(\d+)\.(\d+)/.exec(version);
  return m !== null && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 54));
}

/**
 * Every client-side hook git runs, for a Git without configuration hooks: each one is a copy of hook.sh, which chains
 * to the repo's own hook.
 */
export const GIT_HOOK_NAMES: readonly string[] = [
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'pre-rebase',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-auto-gc',
  'post-rewrite',
  'reference-transaction',
  'push-to-checkout',
  'sendemail-validate',
  'fsmonitor-watchman',
  'post-index-change',
];

/**
 * Environment variables that turn an agent's own attribution off (documented ones only): Aider's co-author trailer and
 * the "(aider)" tag on the author and committer names.
 */
export function attributionEnvironment(agent: string, allow: boolean): Readonly<Record<string, string>> {
  if (allow || agent !== 'aider') return {};
  return {
    AIDER_ATTRIBUTE_CO_AUTHORED_BY: 'false',
    AIDER_ATTRIBUTE_AUTHOR: 'false',
    AIDER_ATTRIBUTE_COMMITTER: 'false',
  };
}

/**
 * Writes the hook that strips attribution into `dir` (made if needed) from the templates in `templates`
 * (sandbox/githooks), and returns the git settings that turn it on. With configuration hooks git starts it for
 * commit-msg only, and finds the repo's own hooks itself. An older Git needs core.hooksPath, which hides the repo's
 * hooks, so there every hook name gets a script that looks for the repo's: two programs per hook, several hooks per
 * commit and one per index refresh.
 */
export async function writeGitHooks(
  dir: string,
  templates: string,
  configHooks: boolean,
): Promise<readonly (readonly [key: string, value: string])[]> {
  const posix = dir.replace(/\\/g, '/');
  const script = async (file: string): Promise<string> =>
    hookScript(await fs.readFile(path.join(templates, file), 'utf8'));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, STRIP_FILE), await script(STRIP_FILE + '.sh'), { mode: 0o755 });
  if (configHooks)
    return [
      ['hook.' + CONFIG_HOOK + '.event', 'commit-msg'],
      ['hook.' + CONFIG_HOOK + '.command', '"' + posix + '/' + STRIP_FILE + '"'],
    ];
  const text = await script('hook.sh');
  await Promise.all(GIT_HOOK_NAMES.map((name) => fs.writeFile(path.join(dir, name), text, { mode: 0o755 })));
  return [['core.hooksPath', posix]];
}
