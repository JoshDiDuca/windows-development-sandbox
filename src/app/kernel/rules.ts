// Permission rules of Claude Code: `Tool` or `Tool(specifier)`, e.g. Bash(git push:*) or mcp__github__create_issue.
// Pure: the Field kind 'rules' on every surface checks entries with this.

/** The tools a rule names, offered as suggestions (mcp__<server>__<tool> is typed in full). */
export const RULE_TOOLS: readonly string[] = [
  'Bash',
  'Read',
  'Edit',
  'Write',
  'WebFetch',
  'WebSearch',
  'Glob',
  'Grep',
  'NotebookEdit',
  'Agent',
];

export const MAX_RULE_LENGTH = 500;

export type RuleCheck =
  | { readonly ok: true; readonly tool: string; readonly specifier?: string }
  | { readonly ok: false; readonly problem: string };

/** Is this text a permission rule: a tool name, then an optional specifier in balanced parentheses? */
export function parseRule(text: string): RuleCheck {
  if (text.length === 0 || text.trim() === '') return { ok: false, problem: 'A rule cannot be empty.' };
  if (text.length > MAX_RULE_LENGTH)
    return { ok: false, problem: 'A rule is at most ' + MAX_RULE_LENGTH + ' characters.' };
  if (/[\r\n]/.test(text)) return { ok: false, problem: 'A rule is one line.' };
  const open = text.indexOf('(');
  const tool = open === -1 ? text : text.slice(0, open);
  if (!/^[A-Za-z][A-Za-z0-9_*.-]*$/.test(tool))
    return { ok: false, problem: 'Start with a tool name, e.g. Bash or Read.' };
  if (open === -1) return { ok: true, tool };
  if (!text.endsWith(')')) return { ok: false, problem: 'Close the parenthesis: ' + tool + '(…).' };
  // Depth never drops below 1 inside, and ends at 0 only at the last character.
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') {
      depth--;
      if (depth === 0 && i !== text.length - 1)
        return { ok: false, problem: 'Nothing may follow the closing parenthesis.' };
      if (depth < 0) return { ok: false, problem: 'The parentheses do not match.' };
    }
  }
  if (depth !== 0) return { ok: false, problem: 'The parentheses do not match.' };
  const specifier = text.slice(open + 1, -1);
  return specifier === ''
    ? { ok: false, problem: 'Put something in the parentheses, or leave them out.' }
    : { ok: true, tool, specifier };
}
