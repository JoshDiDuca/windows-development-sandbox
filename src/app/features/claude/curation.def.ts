// The settings people use, by group, with short plain words. Everything else of the catalogue is listed under "Other"
// (advanced, the schema's own text behind "?"). Pure: the web bundle may import it.
import type { Field } from '../../kernel/index.js';
import type { KeySpec } from './catalogue-types.def.js';

export const CLAUDE_GROUPS = [
  'Model',
  'Permissions',
  'Environment',
  'Hooks',
  'Status line',
  'Git and commits',
  'Interface',
  'Memory and files',
  'MCP and plugins',
  'Sandbox',
  'Other',
] as const;
export type ClaudeGroup = (typeof CLAUDE_GROUPS)[number];

/** Model names offered while typing: the aliases, and the current full ids. */
export const MODEL_SUGGESTIONS: readonly string[] = [
  'opus',
  'sonnet',
  'haiku',
  'fable',
  'opusplan',
  'claude-fable-5-2',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
];

export interface Curated {
  /** At most four words. */
  readonly label: string;
  /** At most eight words. */
  readonly short: string;
  readonly group: ClaudeGroup;
  readonly advanced?: boolean;
  readonly suggestions?: readonly string[];
  /** Offered as a list of permission rules. */
  readonly rules?: boolean;
  /** A map of switches (plugin id: on or off). */
  readonly switches?: boolean;
}

function c(label: string, short: string, group: ClaudeGroup, extra: Partial<Curated> = {}): Curated {
  return { label, short, group, ...extra };
}

/** By the key joined with dots. */
export const CURATED: Readonly<Record<string, Curated>> = {
  model: c('Model', 'The model Claude starts with', 'Model', { suggestions: MODEL_SUGGESTIONS }),
  effortLevel: c('Effort', 'How hard Claude thinks', 'Model'),
  fastMode: c('Fast mode', 'Faster output on supported models', 'Model'),
  alwaysThinkingEnabled: c('Thinking', 'Think before every answer', 'Model'),
  advisorModel: c('Advisor model', 'A second model that gives advice', 'Model', { suggestions: MODEL_SUGGESTIONS }),
  fallbackModel: c('Fallback models', 'Tried in order when the model is down', 'Model', {
    suggestions: MODEL_SUGGESTIONS,
  }),
  availableModels: c('Available models', 'Models that may be picked', 'Model', { advanced: true }),
  teammateDefaultModel: c('Teammate model', 'Model for agent teammates', 'Model', { advanced: true }),
  'permissions.defaultMode': c('Permission mode', 'How Claude asks before acting', 'Permissions'),
  'permissions.allow': c('Always allow', 'Rules for what Claude may do without asking', 'Permissions', { rules: true }),
  'permissions.ask': c('Always ask', 'Rules that always ask first', 'Permissions', { rules: true }),
  'permissions.deny': c('Never allow', 'Rules for what Claude may never do', 'Permissions', { rules: true }),
  'permissions.additionalDirectories': c('More folders', 'Folders Claude may use besides the project', 'Permissions'),
  useAutoModeDuringPlan: c('Auto mode in plans', 'Use auto mode while planning', 'Permissions'),
  disableAutoMode: c('Turn off auto mode', 'Never allow auto mode', 'Permissions'),
  'autoMode.environment': c(
    'Auto mode: this machine',
    "Lines that describe the machine to auto mode's check",
    'Permissions',
  ),
  'autoMode.allow': c('Auto mode: allowed', 'What auto mode may do without asking', 'Permissions'),
  'autoMode.soft_deny': c('Auto mode: ask first', 'What auto mode must ask about', 'Permissions'),
  env: c('Variables', 'Variables every Claude session starts with', 'Environment'),
  hooks: c('Hooks', 'Commands that run at points of a session', 'Hooks'),
  disableAllHooks: c('Turn off hooks', 'Run no hooks at all', 'Hooks'),
  'statusLine.type': c('Status line type', 'Only "command" exists', 'Status line', { advanced: true }),
  'statusLine.command': c('Status line command', 'Prints the line under the prompt', 'Status line'),
  'statusLine.padding': c('Status line padding', 'Extra spaces at the sides', 'Status line', { advanced: true }),
  subagentStatusLine: c('Subagent status line', 'Command for subagent sessions', 'Status line', { advanced: true }),
  'attribution.commit': c('Commit trailer', 'Text added to commits; empty hides it', 'Git and commits'),
  'attribution.pr': c('Pull request note', 'Text added to pull requests; empty hides it', 'Git and commits'),
  includeGitInstructions: c('Git instructions', 'Give Claude its built-in git advice', 'Git and commits'),
  prUrlTemplate: c('Pull request link', 'Where pull request links point', 'Git and commits', { advanced: true }),
  theme: c('Theme', 'Colours of the interface', 'Interface'),
  outputStyle: c('Output style', 'How answers are worded', 'Interface'),
  language: c('Language', 'The language Claude answers in', 'Interface'),
  editorMode: c('Editor mode', 'Keys of the prompt: normal or vim', 'Interface'),
  tui: c('Screen mode', 'Full screen or classic', 'Interface'),
  viewMode: c('View mode', 'How much of the work is shown', 'Interface'),
  verbose: c('Verbose', 'Show full output', 'Interface'),
  spinnerTipsEnabled: c('Tips while waiting', 'Show tips under the spinner', 'Interface'),
  showTurnDuration: c('Turn time', 'Show how long each turn took', 'Interface'),
  prefersReducedMotion: c('Reduced motion', 'Fewer animations', 'Interface'),
  syntaxHighlightingDisabled: c('No syntax colours', 'Turn code colours off', 'Interface'),
  axScreenReader: c('Screen reader mode', 'Plainer output for screen readers', 'Interface'),
  autoMemoryEnabled: c('Memory', 'Let Claude keep notes between sessions', 'Memory and files'),
  claudeMdExcludes: c('Skip CLAUDE.md', 'CLAUDE.md files to ignore', 'Memory and files', { advanced: true }),
  respectGitignore: c('Respect .gitignore', 'Leave ignored files out of searches', 'Memory and files'),
  cleanupPeriodDays: c('Keep history', 'Days before old sessions are deleted', 'Memory and files'),
  plansDirectory: c('Plans folder', 'Where plans are saved', 'Memory and files', { advanced: true }),
  fileCheckpointingEnabled: c('File checkpoints', 'Keep a copy to rewind edits', 'Memory and files'),
  autoCompactEnabled: c('Auto compact', 'Shrink a long session on its own', 'Memory and files'),
  enableAllProjectMcpServers: c('Trust project MCP', 'Start every MCP server a project lists', 'MCP and plugins'),
  enabledMcpjsonServers: c('MCP servers on', 'Project MCP servers to start', 'MCP and plugins'),
  disabledMcpjsonServers: c('MCP servers off', 'Project MCP servers to skip', 'MCP and plugins'),
  enabledPlugins: c('Plugins', 'Which plugins are on', 'MCP and plugins', { switches: true }),
  extraKnownMarketplaces: c('Plugin sources', 'More plugin marketplaces', 'MCP and plugins', { advanced: true }),
};

/** The curation of a key, or the default for one that is not curated (group Other, advanced). */
export function curationOf(spec: KeySpec): Curated {
  return (
    CURATED[spec.key.join('.')] ?? {
      label: spec.key[spec.key.length - 1] ?? '',
      short: '',
      group: 'Other',
      advanced: true,
    }
  );
}

/** The Field a surface draws for a catalogue key (kernel/fields.ts: the same inputs the settings pages use). */
export function fieldOfSpec(spec: KeySpec, curated: Curated = curationOf(spec)): Field {
  const name = spec.key[spec.key.length - 1] ?? '';
  const help = [curated.short, spec.description].filter((t) => t !== '').join('. ');
  const base = { name, key: [...spec.key], label: curated.label, help: help || undefined, optional: true };
  const text: Field = {
    name: 'item',
    key: [...spec.key, '*'],
    kind: 'text',
    label: 'Entry',
    optional: false,
  };
  const field = ((): Field => {
    if (curated.rules) return { ...base, kind: 'rules', element: text };
    if (curated.switches)
      return { ...base, kind: 'map', element: { ...text, name: 'value', kind: 'boolean', label: 'On' } };
    switch (spec.kind) {
      case 'boolean':
        return { ...base, kind: 'boolean' };
      case 'enum':
        return {
          ...base,
          kind: 'enum',
          choices: (spec.choices ?? []).map((v) => ({ value: v, label: v })),
          ...(spec.open ? { open: { ...text, name } } : {}),
        };
      case 'number':
        return {
          ...base,
          kind: 'number',
          ...(spec.min !== undefined ? { min: spec.min } : {}),
          ...(spec.max !== undefined ? { max: spec.max } : {}),
          ...(spec.integer ? { integer: true } : {}),
        };
      case 'list':
        return { ...base, kind: 'list', element: text };
      case 'map':
        return {
          ...base,
          kind: 'map',
          element:
            spec.itemKind === 'boolean' ? { ...text, kind: 'boolean', label: 'On' } : { ...text, label: 'Value' },
        };
      case 'text':
        return { ...base, kind: 'text', ...(curated.suggestions ? { suggestions: curated.suggestions } : {}) };
      default:
        return { ...base, kind: 'json' };
    }
  })();
  return field;
}
