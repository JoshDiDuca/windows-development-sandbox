// Claude Code's settings, edited on every surface at two levels: the sandbox's own (every project) and one project's
// (.claude/settings.json, and .claude/settings.local.json for you alone). Each row says where its value comes from and
// what wins: the sandbox's managed settings (locked), then the project's local file, the project file, your sandbox
// settings, your PC's settings, the default. Pure: the rows are made on the Node side (claude.run.ts).
import { z } from 'zod';
import {
  action,
  defineOperation,
  defineQuery,
  defineView,
  FieldSchema,
  link,
  valueText,
  type Action,
  type Item,
  type Page,
  type Section,
} from '../../kernel/index.js';
import { toggleApp } from '../apps/apps.def.js';
import { setSetting } from '../settings/settings.def.js';
import { CLAUDE_GROUPS, type ClaudeGroup } from './curation.def.js';

export const SOURCES = ['managed', 'local', 'project', 'sandbox', 'pc', 'default'] as const;
export type Source = (typeof SOURCES)[number];
/** What each source is called on a badge. */
export const SOURCE_LABELS: Readonly<Record<Source, string>> = {
  managed: 'Locked',
  local: 'Local',
  project: 'Project',
  sandbox: 'Sandbox',
  pc: 'Your PC',
  default: 'Default',
};

const ProjectName = z
  .string()
  .max(260)
  .optional()
  .describe("A project's name (its folder name) or folder: its Claude settings instead of the sandbox's");
const Local = z
  .boolean()
  .default(false)
  .describe('Your own file in the project (.claude/settings.local.json), not committed');

const LayersSchema = z.object({
  managed: z.unknown().optional(),
  local: z.unknown().optional(),
  project: z.unknown().optional(),
  sandbox: z.unknown().optional(),
  pc: z.unknown().optional(),
});

export const ClaudeRowSchema = z.object({
  id: z.string().describe('The setting, with dots: permissions.defaultMode'),
  key: z.array(z.string()),
  label: z.string(),
  short: z.string(),
  group: z.enum(CLAUDE_GROUPS),
  advanced: z.boolean(),
  field: FieldSchema,
  /** Secret values never leave the host. */
  value: z.unknown(),
  set: z.boolean().describe('A file or the sandbox sets it'),
  source: z.enum(SOURCES),
  layers: LayersSchema,
  locked: z.boolean(),
  lockedWhy: z.string().optional(),
  /** The setting that controls a locked row (settings.set on this key changes it). */
  lockedBy: z.string().optional(),
  /** A sandbox row: changed through one of the sandbox's own settings or an app switch, not a Claude file. */
  via: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('setting'), key: z.string() }),
      z.object({ kind: z.literal('app'), id: z.string() }),
    ])
    .optional(),
});
export type ClaudeRow = z.output<typeof ClaudeRowSchema>;

export const ClaudeSettingsSchema = z.object({
  project: z.string().nullable().describe("The project's name, or null for the sandbox's own settings"),
  projects: z.array(z.string()).describe('The projects that can be picked (names)'),
  rows: z.array(ClaudeRowSchema),
  managed: z.object({
    lines: z.array(z.string()).describe('What the sandbox sets, in words (never changeable here)'),
    deny: z.array(z.string()),
  }),
  files: z.object({
    sandbox: z.object({ path: z.string() }),
    project: z.object({ path: z.string(), hash: z.string() }).optional(),
    local: z.object({ path: z.string(), hash: z.string() }).optional(),
  }),
  other: z.record(z.string(), z.unknown()).describe('Keys of the file this version does not know (read-only)'),
  own: z.record(z.string(), z.unknown()).describe('The whole file being edited (secrets as ***)'),
});
export type ClaudeSettings = z.output<typeof ClaudeSettingsSchema>;

const Written = z.object({
  file: z.string().describe('The file written'),
  key: z.string(),
  message: z.string().describe('What happened'),
});

export const claudeSettings = defineQuery({
  id: 'claude.settings',
  title: 'Claude settings',
  summary: "Claude Code's settings with where each value comes from",
  input: z.object({
    project: ProjectName,
    group: z.string().max(40).optional().describe('Only this group, e.g. Model'),
  }),
  output: ClaudeSettingsSchema,
  cli: {
    name: 'claude-settings',
    action: 'show',
    positional: ['group'],
    flags: { project: { flag: '--project', value: 'name' } },
    json: true,
    examples: ['sandbox claude-settings show model', 'sandbox claude-settings show --project mw2-agent'],
  },
});

export const claudeSettingsGet = defineQuery({
  id: 'claude.settings.get',
  title: 'Get a Claude setting',
  summary: 'show one Claude setting, its value and where it comes from',
  input: z.object({
    key: z.string().min(1).max(100).describe('The setting, with dots: permissions.defaultMode'),
    project: ProjectName,
  }),
  output: ClaudeRowSchema,
  text: (r) => rowText(r),
  surfaces: {
    except: { menu: 'Claude settings shows every value', web: 'the Claude settings page shows every value' },
  },
  cli: {
    name: 'claude-settings',
    action: 'get',
    positional: ['key'],
    flags: { project: { flag: '--project', value: 'name' } },
    json: true,
  },
});

export const claudeSettingsSet = defineOperation({
  id: 'claude.settings.set',
  title: 'Change a Claude setting',
  summary: "set one Claude setting in the sandbox's settings or in a project's file",
  input: z.object({
    key: z.string().min(1).max(100).describe('The setting, with dots: permissions.defaultMode'),
    value: z.unknown().describe('The new value (text is read like the command line: true, 3, a JSON list)'),
    project: ProjectName,
    local: Local,
    expectHash: z.string().max(80).optional().describe('The file as you saw it: a changed file is refused'),
  }),
  output: Written,
  text: (o) => o.message,
  cli: {
    name: 'claude-settings',
    action: 'set',
    positional: ['key', 'value'],
    flags: { project: { flag: '--project', value: 'name' }, local: { flag: '--local' } },
    examples: ['sandbox claude-settings set model opus', 'sandbox claude-settings set model opus --project mw2-agent'],
  },
});

export const claudeSettingsUnset = defineOperation({
  id: 'claude.settings.unset',
  title: 'Remove a Claude setting',
  summary: 'remove one Claude setting from the sandbox settings or a project file',
  input: z.object({
    key: z.string().min(1).max(100).describe('The setting, with dots: permissions.defaultMode'),
    project: ProjectName,
    local: Local,
    expectHash: z.string().max(80).optional().describe('The file as you saw it: a changed file is refused'),
  }),
  output: Written,
  text: (o) => o.message,
  cli: {
    name: 'claude-settings',
    action: 'unset',
    positional: ['key'],
    flags: { project: { flag: '--project', value: 'name' }, local: { flag: '--local' } },
  },
});

/** The three rule lists share their input: allow, ask and deny take one rule, or --remove it. */
const RuleInput = z.object({
  rule: z.string().min(1).max(500).describe('The rule, e.g. Bash(git push --force:*) or Read(./secrets/**)'),
  remove: z.boolean().default(false).describe('Take the rule out of the list instead of adding it'),
  project: ProjectName,
  local: Local,
});
const RuleOutput = z.object({
  file: z.string().describe('The file written'),
  list: z.string().describe('allow, ask or deny'),
  rules: z.array(z.string()).describe('The list after the change'),
  message: z.string().describe('What happened'),
});
const ruleFlags = {
  remove: { flag: '--remove' },
  project: { flag: '--project', value: 'name' },
  local: { flag: '--local' },
} as const;
const RULES_EXEMPT = {
  menu: 'the Permissions rows edit the lists',
  web: 'the Permissions rows edit the lists',
} as const;

function ruleText(o: z.output<typeof RuleOutput>): string {
  return o.message + '\n' + (o.rules.length ? o.rules.map((r) => '  ' + r).join('\n') : '  (empty)');
}

export const claudeRuleAllow = defineOperation({
  id: 'claude.rule.allow',
  title: 'Allow a rule',
  summary: 'add a rule to the always-allow list (or take it out with --remove)',
  input: RuleInput,
  output: RuleOutput,
  text: ruleText,
  surfaces: { except: RULES_EXEMPT },
  cli: { name: 'claude-settings', action: 'allow', positional: ['rule'], flags: ruleFlags },
});

export const claudeRuleAsk = defineOperation({
  id: 'claude.rule.ask',
  title: 'Ask for a rule',
  summary: 'add a rule to the always-ask list (or take it out with --remove)',
  input: RuleInput,
  output: RuleOutput,
  text: ruleText,
  surfaces: { except: RULES_EXEMPT },
  cli: { name: 'claude-settings', action: 'ask', positional: ['rule'], flags: ruleFlags },
});

export const claudeRuleDeny = defineOperation({
  id: 'claude.rule.deny',
  title: 'Deny a rule',
  summary: 'add a rule to the never-allow list (or take it out with --remove)',
  input: RuleInput,
  output: RuleOutput,
  text: ruleText,
  surfaces: { except: RULES_EXEMPT },
  cli: { name: 'claude-settings', action: 'deny', positional: ['rule'], flags: ruleFlags },
});

export const claudeSettingsEdit = defineOperation({
  id: 'claude.settings.edit',
  title: 'Edit as JSON…',
  summary: 'replace a whole settings file with JSON you give (checked first; shows what changes)',
  input: z.object({
    json: z.unknown().optional().describe('The whole file as JSON (text, up to 64 KB)'),
    from: z.string().max(1000).optional().describe('Read the JSON from this file'),
    project: ProjectName,
    local: Local,
    expectHash: z.string().max(80).optional().describe('The file as you saw it: a changed file is refused'),
  }),
  output: Written,
  text: (o) => o.message,
  cli: {
    name: 'claude-settings',
    action: 'edit',
    flags: {
      from: { flag: '--from', value: 'file' },
      project: { flag: '--project', value: 'name' },
      local: { flag: '--local' },
    },
    yes: 'write without asking',
    examples: ['sandbox claude-settings edit --from settings.json --project mw2-agent'],
  },
});

/** One line for a value: how it reads, and where it comes from. */
export function rowText(r: ClaudeRow): string {
  const shown =
    r.field.kind === 'rules' || r.field.kind === 'json' ? jsonLine(r.value) : valueText(r.value, r.field, 70).text;
  return (
    r.label +
    ': ' +
    (r.set ? shown : 'not set') +
    '  (' +
    (r.locked ? 'locked' : SOURCE_LABELS[r.source].toLowerCase()) +
    ')'
  );
}

function jsonLine(value: unknown): string {
  if (value === undefined) return 'not set';
  const text = JSON.stringify(value);
  return text.length > 70 ? text.slice(0, 69) + '…' : text;
}

/** How a row's value reads in a list. Pure. */
export function claudeValueText(r: ClaudeRow): string {
  if (!r.set) return 'default';
  if (r.field.kind === 'rules')
    return Array.isArray(r.value) ? r.value.length + (r.value.length === 1 ? ' rule' : ' rules') : 'set';
  if (r.field.kind === 'json' || r.field.kind === 'map') return jsonLine(r.value);
  return valueText(r.value, r.field, 50).text;
}

function levelFor(project: string | null): { project?: string } {
  return project === null ? {} : { project };
}

/** The columns of the command line's table: the setting, its value, and where the value comes from. */
const COLUMNS = [
  { key: 'name', label: 'Setting' },
  { key: 'value', label: 'Value' },
  { key: 'from', label: 'From' },
];

function cellsOf(r: ClaudeRow): Record<string, string> {
  const from = r.locked ? 'locked' : r.via ? 'sandbox' : r.set ? SOURCE_LABELS[r.source] : 'default';
  return { name: r.label, value: r.set ? claudeValueText(r) : '–', from };
}

function sandboxRowItem(r: ClaudeRow): Item {
  const field = { ...r.field, name: 'value', key: ['value'] };
  const change =
    r.via?.kind === 'app'
      ? action(
          toggleApp,
          { id: r.via.id, on: r.value !== true },
          { label: r.value === true ? 'Turn off' : 'Turn on', verb: 'toggle' },
        )
      : action(
          setSetting,
          { scope: 'user', key: r.via?.kind === 'setting' ? r.via.key : r.id },
          { label: 'Change', verb: 'edit', inline: true, fields: [field], initial: { value: r.value } },
        );
  return {
    id: 'claude:' + r.id,
    label: r.label,
    hint: claudeValueText(r) + '  Sandbox',
    webHint: Array.isArray(r.value)
      ? r.value.length + (r.value.length === 1 ? ' entry' : ' entries')
      : claudeValueText(r),
    cells: cellsOf(r),
    code: r.via?.kind === 'setting' ? r.via.key : undefined,
    tone: r.set ? 'ok' : 'muted',
    badges: [{ text: 'Sandbox', tone: 'muted' }],
    // What a setting is for waits in its info tooltip (web) and details pane (menu), so a category stays short.
    ...(r.short ? { details: [r.short] } : {}),
    keywords: r.label,
    primary: change,
  };
}

function rowItem(r: ClaudeRow, project: string | null, hash: { project?: string; local?: string }): Item {
  if (r.via) return sandboxRowItem(r);
  const input = { key: r.id, ...levelFor(project) };
  const where = project === null ? "the sandbox's Claude settings" : project + "'s .claude/settings.json";
  const expectHash = hash.project;
  const edit: Action = action(
    claudeSettingsSet,
    { ...input, ...(expectHash ? { expectHash } : {}) },
    {
      label: 'Change',
      verb: 'edit',
      description: 'Saved in ' + where + '.',
      ...(r.field.kind === 'boolean' || r.field.kind === 'enum' || r.field.kind === 'number' || r.field.kind === 'text'
        ? { inline: true }
        : {}),
      fields: [{ ...r.field, name: 'value', key: ['value'] }],
      initial: { value: r.value },
    },
  );
  const actions: Action[] = [];
  const own = r.layers[project === null ? 'sandbox' : 'project'] !== undefined;
  if (own)
    actions.push(
      action(
        claudeSettingsUnset,
        { ...input, ...(expectHash ? { expectHash } : {}) },
        { label: 'Remove', verb: 'remove', key: 'r' },
      ),
    );
  if (project !== null)
    actions.push(
      action(
        claudeSettingsSet,
        { ...input, local: true, ...(hash.local ? { expectHash: hash.local } : {}) },
        {
          label: 'Change for you only',
          verb: 'local',
          key: 'l',
          description: 'Saved in .claude/settings.local.json, which is not committed.',
          fields: [{ ...r.field, name: 'value', key: ['value'] }],
          initial: { value: r.value },
        },
      ),
    );
  return {
    id: 'claude:' + r.id,
    label: r.label,
    hint: claudeValueText(r) + (r.set ? '  ' + (r.locked ? 'Locked' : SOURCE_LABELS[r.source]) : ''),
    webHint: claudeValueText(r),
    cells: cellsOf(r),
    code: r.id,
    tone: r.locked ? 'muted' : r.set ? 'ok' : 'muted',
    badges: [{ text: r.locked ? 'Locked' : SOURCE_LABELS[r.source], tone: r.locked ? 'warn' : 'muted' }],
    keywords: r.id + ' ' + r.label,
    details: [
      ...(r.short ? [r.short] : []),
      ...(r.locked ? ['Set by the sandbox' + (r.lockedWhy ? ': ' + r.lockedWhy : '.')] : []),
      ...(['managed', 'local', 'project', 'sandbox', 'pc'] as const)
        .filter((s) => r.layers[s] !== undefined)
        .map((s) => SOURCE_LABELS[s] + ': ' + jsonLine(r.layers[s])),
    ],
    ...(r.locked
      ? r.lockedBy
        ? { primary: link({ kind: 'setting', key: r.lockedBy }, 'Open', { verb: 'open' }) }
        : { disabled: 'The sandbox sets this.' }
      : { primary: edit, actions }),
  };
}

/** The page: a category per group; "Set by the sandbox" lists what is locked. Pure. */
export function claudePage(o: ClaudeSettings, advanced = false): Page {
  const project = o.project;
  const hash = { project: o.files.project?.hash, local: o.files.local?.hash };
  const sections: Section[] = CLAUDE_GROUPS.flatMap((group: ClaudeGroup) => {
    const rows = o.rows.filter((r) => r.group === group && (advanced || !r.advanced || r.set));
    if (!rows.length) return [];
    const note =
      group === 'Sandbox'
        ? [{ text: 'These apply to every project.' }]
        : group === 'Other' && Object.keys(o.other).length
          ? [{ text: 'Not listed here, kept as they are: ' + Object.keys(o.other).join(', ') + '.' }]
          : [];
    return [
      {
        id: group.toLowerCase().replace(/\W+/g, '-'),
        title: group,
        columns: COLUMNS,
        columnsOn: 'cli',
        notes: note,
        items: rows.map((r) => rowItem(r, project, hash)),
      },
    ];
  });
  if (o.managed.lines.length)
    sections.push({
      id: 'managed',
      title: 'Set by the sandbox',
      description: 'These come first and cannot be changed here.',
      items: o.managed.lines.map((line, i): Item => ({
        id: 'managed:' + i,
        label: line,
        badges: [{ text: 'Locked', tone: 'warn' }],
      })),
    });
  return {
    title: project === null ? 'Claude settings · all projects' : 'Claude settings · ' + project,
    notice: {
      text:
        project === null
          ? "All projects: the sandbox's own settings."
          : project + ': saved in the project, so everyone who opens it gets them.',
    },
    sections,
    actions: [
      action(
        claudeSettingsEdit,
        { ...levelFor(project), ...(hash.project ? { expectHash: hash.project } : {}) },
        {
          label: 'Edit as JSON…',
          verb: 'edit',
          fields: [{ name: 'json', key: ['json'], kind: 'json', label: 'JSON', optional: false }],
          initial: { json: o.own },
        },
      ),
      ...(advanced
        ? []
        : [
            link(
              {
                kind: 'view',
                view: 'claudeSettings',
                params: {
                  level: project === null ? 'all' : 'project',
                  ...(project === null ? {} : { project }),
                  more: '1',
                },
              },
              'Show all settings',
              { verb: 'more' },
            ),
          ]),
    ],
    categories: true,
  };
}

export interface ClaudeParams {
  readonly level?: string;
  readonly project?: string;
  /** '1': also the settings that are not curated (advanced). */
  readonly more?: string;
}

/** The project-level tab before a project is chosen: the projects to pick from. */
function projectPicker(o: ClaudeSettings): Page {
  return {
    title: 'Claude settings · this project',
    sections: [
      {
        id: 'projects',
        title: 'Choose a project',
        items: o.projects.map((name): Item => ({
          id: 'project:' + name,
          label: name,
          primary: link({ kind: 'view', view: 'claudeSettings', params: { level: 'project', project: name } }, 'Open', {
            verb: 'open',
          }),
        })),
      },
    ],
    empty: { text: 'No projects yet.' },
  };
}

export const claudeSettingsView = defineView({
  id: 'claudeSettings',
  title: 'Claude settings',
  summary: 'Where each Claude setting comes from, and which one wins.',
  queries: { claude: claudeSettings },
  operations: [claudeSettingsSet, claudeSettingsUnset, claudeSettingsEdit, setSetting, toggleApp],
  tabs: {
    param: 'level',
    choices: [
      { value: 'all', label: 'All projects' },
      { value: 'project', label: 'This project' },
    ],
  },
  params: ['project', 'more'],
  inputs: (p: ClaudeParams) => ({ claude: p.level === 'project' && p.project ? { project: p.project } : {} }),
  build: ({ claude }, p: ClaudeParams) =>
    p.level === 'project' && !p.project ? projectPicker(claude) : claudePage(claude, p.more === '1'),
});
