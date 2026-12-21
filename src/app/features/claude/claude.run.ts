// The work of Claude settings: reads the layers (the sandbox's managed settings, computed here and never read from the
// sandbox; the project's local and project files; your sandbox settings; your PC's), and writes one key at a time into
// the file of the level asked for. Secrets never go into a settings file. Talks only through io.
import fs from 'node:fs';
import path from 'node:path';
import { AuditLog } from '../../../host/audit/index.js';
import { insideSandbox, isSandboxRunning } from '../../../host/sandbox/index.js';
import {
  hostClaudeDir,
  openInEditor,
  isSecretName,
  isSecretValue,
  mergeIntoRunningSandbox,
  readSandboxLayer,
  sandboxLayerFile,
  writeSandboxLayer,
} from '../../../host/profile/index.js';
import { fail } from '../../../core/util/index.js';
import { claudeManagedSettings } from '../../../shared/apps/index.js';
import { ProjectsService } from '../../../cli/services/index.js';
import { implement, type AppContext } from '../../context.js';
import { NO_QUESTIONS, parseRule, type Field, type OperationIO } from '../../kernel/index.js';
import { issuesText } from '../../kernel/errors.js';
import { MAX_SUBAGENTS_DEFAULT, MAX_SUBAGENTS_VAR } from '../agents/claude-env.def.js';
import { CATALOGUE } from './schema/catalogue.generated.js';
import type { KeySpec } from './catalogue-types.def.js';
import {
  changeLines,
  checkHash,
  getAt,
  ignoreLocalFile,
  isObject,
  readSettingsFile,
  setAt,
  writeSettingsFile,
  MAX_FILE_BYTES,
  type Json,
} from './claude-files.js';
import {
  claudeRuleAllow,
  claudeRuleAsk,
  claudeRuleDeny,
  claudeSettings,
  claudeSettingsEdit,
  claudeSettingsGet,
  claudeSettingsSet,
  claudeSettingsUnset,
  type ClaudeRow,
  type ClaudeSettings,
  type Source,
} from './claude.def.js';
import { CURATED, curationOf, fieldOfSpec } from './curation.def.js';
import { specZod } from './spec-zod.js';

/** Keys whose catalogue entry is only a container of the nested keys listed beside it. */
const CONTAINERS = new Set(['permissions', 'attribution', 'statusLine', 'autoMode']);

const BY_ID = new Map<string, KeySpec>(CATALOGUE.map((s) => [s.key.join('.'), s]));

/** The catalogue entry of a setting, or the problem. */
export function specOf(id: string): KeySpec {
  const spec = BY_ID.get(id);
  if (!spec || CONTAINERS.has(id))
    fail('There is no Claude setting called "' + id + '".', 'Check the name in the list of Claude settings.');
  if (spec.managedOnly) fail(id + ' can only be set in the managed settings, which the sandbox writes.');
  return spec;
}

const isRules = (id: string): boolean => curationOf(BY_ID.get(id) ?? CATALOGUE[0]).rules === true;

/** Value text from the command line for a key of this kind: true, 3, a JSON list. Other values pass as they are. */
function coerce(spec: KeySpec, value: unknown, rules: boolean): unknown {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (rules || spec.kind === 'list') {
    if (text.startsWith('[')) return parseJson(text, spec);
    return text === '' ? [] : text.split(',').map((t) => t.trim());
  }
  switch (spec.kind) {
    case 'boolean': {
      const word = text.toLowerCase();
      if (['true', 'on', 'yes', '1'].includes(word)) return true;
      if (['false', 'off', 'no', '0'].includes(word)) return false;
      return value;
    }
    case 'number':
      return text !== '' && Number.isFinite(Number(text)) ? Number(text) : value;
    case 'map':
    case 'json':
      return parseJson(text, spec);
    default:
      return value;
  }
}

function parseJson(text: string, spec: KeySpec): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return fail(
      spec.key.join('.') + ' takes JSON, e.g. ' + (spec.kind === 'list' ? '["a","b"]' : '{"name":"value"}') + '.',
    );
  }
}

/** Who this PC's rtk and Headroom are for the managed text: only whether they are on. */
function appOn(ctx: AppContext, id: string): boolean {
  return ctx.loaded.config.apps.install.includes(id);
}

/** What the sandbox's managed settings say, computed from the settings (never read from the sandbox). */
function managedOf(ctx: AppContext): { json: Json; lines: string[]; deny: string[] } {
  const p = ctx.loaded.config.provisioning;
  const folders = ctx.loaded.config.mappings.flatMap((m) =>
    m.guest ? [{ guest: m.guest, readOnly: m.readOnly }] : [],
  );
  const settings = claudeManagedSettings(
    [],
    appOn(ctx, 'rtk') ? 'rtk.exe' : null,
    appOn(ctx, 'headroom') ? 'http://127.0.0.1:8787' : null,
    p.git.attribution !== true,
    p.claude?.autoModeSandboxContext === true ? { gitFull: p.git.access === 'full', folders } : null,
  );
  const lines: string[] = [];
  const deny: string[] = [];
  if (p.git.access !== 'full') {
    const line =
      p.git.access === 'none'
        ? 'Git is off: Claude may not run git or read .git.'
        : 'Git is read-only: no git command that changes anything.';
    lines.push(line);
    deny.push(line);
  }
  if (appOn(ctx, 'rtk')) lines.push('rtk compacts the output of every Bash command (a hook).');
  if (appOn(ctx, 'headroom')) lines.push('Requests go through Headroom (ANTHROPIC_BASE_URL).');
  if (p.git.attribution !== true) lines.push('No Claude trailer in commits and pull requests.');
  if (p.claude?.autoModeSandboxContext === true)
    lines.push("Auto mode is told this is a disposable sandbox and which folders are your real PC's.");
  return { json: (settings ?? {}) as unknown as Json, lines, deny };
}

/** The rows the sandbox's managed settings lock, and the setting that controls each. */
const LOCKS: Readonly<Record<string, { why: string; by: string }>> = {
  'attribution.commit': { why: 'No Claude trailer in commits.', by: 'provisioning.git.attribution' },
  'attribution.pr': { why: 'No Claude note in pull requests.', by: 'provisioning.git.attribution' },
  includeCoAuthoredBy: { why: 'No Co-Authored-By line.', by: 'provisioning.git.attribution' },
  'autoMode.environment': {
    why: 'Auto mode is told this is a sandbox.',
    by: 'provisioning.claude.autoModeSandboxContext',
  },
  'autoMode.allow': { why: 'Auto mode is told this is a sandbox.', by: 'provisioning.claude.autoModeSandboxContext' },
};

function lockOf(id: string, managed: Json): { why: string; by: string } | undefined {
  const lock = LOCKS[id];
  return lock && getAt(managed, id.split('.')) !== undefined ? lock : undefined;
}

/** A value without secrets: an env entry with a secret name or value is shown as ***. */
function clean(ctx: AppContext, key: readonly string[], value: unknown): unknown {
  if (key.join('.') !== 'env' || !isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, v]) => [
      name,
      isSecretName(name, ctx.loaded.config.secrets) || (typeof v === 'string' && isSecretValue(v)) ? '***' : v,
    ]),
  );
}

/** Your PC's own settings.json, when the sandbox copies it. Never fails the page. */
function pcSettings(ctx: AppContext): Json {
  const profile = ctx.loaded.config.claudeProfile;
  if (!profile.enabled || !profile.include.some((n) => n.toLowerCase() === 'settings.json')) return {};
  try {
    return readSettingsFile(path.join(hostClaudeDir(profile), 'settings.json')).json;
  } catch {
    // An unreadable file of this PC is shown as not set.
    return {};
  }
}

interface ProjectRef {
  readonly name: string;
  readonly folder: string;
}

function projectRefs(ctx: AppContext): ProjectRef[] {
  return new ProjectsService(ctx).list().projects.map((p) => ({ name: path.basename(p.folder), folder: p.folder }));
}

/** A project by its name or folder: only the projects this tool lists (never a folder somebody typed). */
function resolveProject(ctx: AppContext, given: string): ProjectRef {
  const refs = projectRefs(ctx);
  const same = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const byFolder = refs.find((r) => same(r.folder, given));
  if (byFolder) return byFolder;
  const byName = refs.filter((r) => r.name.toLowerCase() === given.toLowerCase());
  if (byName.length === 1) return byName[0];
  if (byName.length > 1)
    fail(
      'Several projects are called "' + given + '".',
      'Give the folder: ' + byName.map((r) => r.folder).join(' or '),
    );
  return fail(
    'There is no project called "' + given + '".',
    refs.length ? 'Projects: ' + refs.map((r) => r.name).join(', ') : 'Add the project first.',
  );
}

const projectFile = (folder: string, local: boolean): string =>
  path.join(folder, '.claude', local ? 'settings.local.json' : 'settings.json');

/** The Sandbox group: the sandbox's own settings that shape Claude, changed through their own operations. */
function sandboxRows(ctx: AppContext): ClaudeRow[] {
  const config = ctx.loaded.config;
  const subagents = config.harnesses.claude?.environment?.[MAX_SUBAGENTS_VAR];
  const text = (name: string, label: string): Field => ({ name, key: [name], kind: 'text', label, optional: true });
  const bool = (name: string, label: string): Field => ({ name, key: [name], kind: 'boolean', label, optional: false });
  const row = (
    id: string,
    label: string,
    short: string,
    field: Field,
    value: unknown,
    via: ClaudeRow['via'],
    set: boolean,
  ): ClaudeRow => ({
    id,
    key: id.split('.'),
    label,
    short,
    group: 'Sandbox',
    advanced: false,
    field,
    value,
    set,
    source: set ? 'sandbox' : 'default',
    layers: {},
    locked: false,
    via,
  });
  return [
    row(
      'sandbox.subagents',
      'Subagents at once',
      "How many subagents run together (0: Claude's own limit)",
      text('value', 'Subagents at once'),
      subagents ?? MAX_SUBAGENTS_DEFAULT,
      { kind: 'setting', key: 'harnesses.claude.environment.' + MAX_SUBAGENTS_VAR },
      subagents !== undefined,
    ),
    row(
      'sandbox.attribution',
      'Claude in commits',
      'Let Claude sign commits and pull requests',
      bool('value', 'Claude in commits'),
      config.provisioning.git.attribution === true,
      { kind: 'setting', key: 'provisioning.git.attribution' },
      true,
    ),
    row(
      'sandbox.autoMode',
      "Tell auto mode it's a sandbox",
      'Auto mode asks less about routine work',
      bool('value', "Tell auto mode it's a sandbox"),
      config.provisioning.claude?.autoModeSandboxContext === true,
      { kind: 'setting', key: 'provisioning.claude.autoModeSandboxContext' },
      true,
    ),
    row(
      'sandbox.rtk',
      'rtk',
      'Shorter command output for Claude',
      bool('value', 'rtk'),
      appOn(ctx, 'rtk'),
      { kind: 'app', id: 'rtk' },
      true,
    ),
    row(
      'sandbox.headroom',
      'Headroom',
      'Compress what Claude sends',
      bool('value', 'Headroom'),
      appOn(ctx, 'headroom'),
      { kind: 'app', id: 'headroom' },
      true,
    ),
  ];
}

/** Highest precedence first: managed, the project's local and project files, your sandbox settings, your PC's. */
export const LAYER_ORDER = ['managed', 'local', 'project', 'sandbox', 'pc'] as const;

/** The layer a value comes from: the first of `used` (in precedence order) that sets it. */
export function pickLayer(layers: Readonly<Record<string, unknown>>, used: readonly string[]): string | undefined {
  return used.find((l) => layers[l] !== undefined);
}

export const claudeSettingsRun = implement(claudeSettings, (ctx, input): ClaudeSettings => {
  const refs = projectRefs(ctx);
  const ref = input.project ? resolveProject(ctx, input.project) : null;
  const managed = managedOf(ctx);
  const layerOf: Record<(typeof LAYER_ORDER)[number], Json> = {
    managed: managed.json,
    local: ref ? readSettingsFile(projectFile(ref.folder, true), ref.folder).json : {},
    project: ref ? readSettingsFile(projectFile(ref.folder, false), ref.folder).json : {},
    sandbox: readSandboxLayer(ctx.storageRoot),
    pc: pcSettings(ctx),
  };
  const used = LAYER_ORDER.filter((l) => ref !== null || (l !== 'local' && l !== 'project'));
  const known = new Set(CATALOGUE.map((s) => s.key[0]));
  const rows: ClaudeRow[] = [];
  for (const spec of CATALOGUE) {
    const id = spec.key.join('.');
    if (CONTAINERS.has(id) || spec.managedOnly) continue;
    const layers: ClaudeRow['layers'] = {};
    for (const l of used) {
      // The managed settings only decide a row they lock; the rest of them (rules, hooks) are listed apart.
      if (l === 'managed' && !lockOf(id, managed.json)) continue;
      const v = getAt(layerOf[l], spec.key);
      if (v !== undefined) layers[l] = clean(ctx, spec.key, v);
    }
    const first = pickLayer(layers, used) as (typeof LAYER_ORDER)[number] | undefined;
    if (spec.deprecated && !first) continue;
    const curated = curationOf(spec);
    const lock = lockOf(id, managed.json);
    rows.push({
      id,
      key: [...spec.key],
      label: curated.label,
      short: curated.short,
      group: curated.group,
      advanced: curated.advanced === true,
      field: fieldOfSpec(spec, curated),
      value: first ? layers[first] : undefined,
      set: first !== undefined,
      source: (first ?? 'default') as Source,
      layers,
      locked: lock !== undefined,
      ...(lock ? { lockedWhy: lock.why, lockedBy: lock.by } : {}),
    });
  }
  if (ref === null) rows.push(...sandboxRows(ctx));
  const order = Object.keys(CURATED);
  const rank = (r: ClaudeRow): number => {
    const at = order.indexOf(r.id);
    return at === -1 ? order.length : at;
  };
  rows.sort((a, b) => rank(a) - rank(b));
  const own = ref ? layerOf.project : layerOf.sandbox;
  const other = Object.fromEntries(Object.entries(own).filter(([k]) => !known.has(k)));
  const group = input.group?.toLowerCase();
  const projectFiles = ref
    ? {
        project: {
          path: projectFile(ref.folder, false),
          hash: readSettingsFile(projectFile(ref.folder, false), ref.folder).hash,
        },
        local: {
          path: projectFile(ref.folder, true),
          hash: readSettingsFile(projectFile(ref.folder, true), ref.folder).hash,
        },
      }
    : {};
  return {
    project: ref?.name ?? null,
    projects: refs.map((r) => r.name),
    rows: group ? rows.filter((r) => r.group.toLowerCase() === group) : rows,
    managed: { lines: managed.lines, deny: managed.deny },
    files: { sandbox: { path: sandboxLayerFile(ctx.storageRoot) }, ...projectFiles },
    other,
    own: Object.fromEntries(Object.entries(own).map(([k, v]) => [k, clean(ctx, [k], v)])),
  };
});

export const claudeSettingsGetRun = implement(claudeSettingsGet, async (ctx, input): Promise<ClaudeRow> => {
  const out = await claudeSettingsRun.run(ctx, { project: input.project }, NO_QUESTIONS);
  const row = out.rows.find((r) => r.id === input.key);
  if (!row)
    return fail(
      'There is no Claude setting called "' + input.key + '".',
      'Check the name in the list of Claude settings.',
    );
  return row;
});

/** Where a change goes. */
export interface Target {
  readonly level: 'sandbox' | 'project' | 'local';
  readonly folder?: string;
  readonly name?: string;
  readonly file: string;
}

function targetOf(ctx: AppContext, project: string | undefined, local: boolean): Target {
  if (!project) {
    if (local) fail('--local is for a project: add --project <name>.');
    return { level: 'sandbox', file: sandboxLayerFile(ctx.storageRoot) };
  }
  const ref = resolveProject(ctx, project);
  return {
    level: local ? 'local' : 'project',
    folder: ref.folder,
    name: ref.name,
    file: projectFile(ref.folder, local),
  };
}

const where = (t: Target): string =>
  t.level === 'sandbox' ? "the sandbox's Claude settings" : t.name + "'s .claude/" + path.basename(t.file);

/** Where a secret goes instead, for the message. */
function secretFix(t: Target): string {
  return t.level === 'sandbox'
    ? 'Set it under Agents > Claude environment. It is not kept in settings files.'
    : 'Set secrets under All projects. They never go into project files.';
}

/**
 * Secrets never go into a settings file: not an env entry named like one, and not any value, anywhere in it (a token
 * pasted into a status line command, apiKeyHelper or a hook), that looks like one.
 */
export function refuseSecrets(ctx: AppContext, value: unknown, t: Target, where: readonly string[] = []): void {
  const secrets = ctx.loaded.config.secrets;
  if (typeof value === 'string') {
    if (isSecretValue(value)) fail((where.join('.') || 'That value') + ' looks like a secret.', secretFix(t));
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v) => refuseSecrets(ctx, v, t, where));
    return;
  }
  if (!isObject(value)) return;
  for (const [name, v] of Object.entries(value)) {
    if (where.join('.') === 'env' && typeof v === 'string' && isSecretName(name, secrets))
      fail(name + ' looks like a secret.', secretFix(t));
    refuseSecrets(ctx, v, t, [...where, name]);
  }
}

/** One line in the audit log: who changed which Claude setting where. A record, never a reason to fail. */
function auditWrite(ctx: AppContext, key: string, what: string, file: string): void {
  try {
    const { days, maxMb } = ctx.loaded.config.audit;
    const log = new AuditLog(AuditLog.dirFor(ctx.storageRoot, ctx.dataPath), { days, maxMb });
    log.append([
      {
        t: new Date().toISOString(),
        k: 'note',
        p: 'Claude setting ' + (key || 'file') + ' ' + what + ' in ' + file,
        a: 'claude',
      },
    ]);
  } catch {
    // The audit log is a record only.
  }
}

function sandboxLayerWrite(ctx: AppContext, layer: Json, applied: boolean): string {
  writeSandboxLayer(ctx.storageRoot, layer);
  if (!applied) return '';
  try {
    // Only from the PC: inside a sandbox the data folder is the live one, which a PC command must be the one to touch.
    return !insideSandbox() && isSandboxRunning() && mergeIntoRunningSandbox(ctx.dataPath, layer)
      ? ' Applied to the running sandbox too.'
      : '';
  } catch {
    // The running sandbox's folder could not be updated now: it gets the layer at its next start.
    return '';
  }
}

/** After a project write: what the value overrides, in words ("wins over the sandbox's sonnet"). */
function winsNote(ctx: AppContext, t: Target, key: readonly string[], next: unknown): string {
  if (t.level === 'sandbox' || next === undefined) return '';
  const lower = getAt(readSandboxLayer(ctx.storageRoot), key);
  const shown = typeof lower === 'string' ? lower : JSON.stringify(lower);
  if (lower === undefined || JSON.stringify(lower) === JSON.stringify(next) || shown.length > 40) return '';
  return " (wins over the sandbox's " + shown + ')';
}

/** Reads the file of a target, checks the hash, changes one key and writes it. Returns the message. */
export function changeSetting(
  ctx: AppContext,
  t: Target,
  id: string,
  value: unknown,
  expectHash: string | undefined,
): string {
  const spec = specOf(id);
  const shown = curationOf(spec).label;
  const lock = lockOf(id, managedOf(ctx).json);
  if (lock) fail('The sandbox sets ' + shown + '. ' + lock.why, 'Change the sandbox setting ' + lock.by + ' instead.');
  const file = t.level === 'sandbox' ? undefined : readSettingsFile(t.file, t.folder);
  if (file) checkHash(file, expectHash);
  const base: Json = file ? file.json : readSandboxLayer(ctx.storageRoot);
  const key = id.split('.');
  let next: unknown = undefined;
  if (value !== undefined && value !== null) {
    next = coerce(spec, value, isRules(id));
    const parsed = specZod(spec, isRules(id)).safeParse(next);
    if (!parsed.success) fail(shown + ': ' + issuesText(parsed.error));
    refuseSecrets(ctx, next, t, key);
  }
  if (next === undefined && getAt(base, key) === undefined) return shown + ' was not set in ' + where(t) + '.';
  const json = setAt(base, key, next);
  const verb = next === undefined ? 'removed' : 'set';
  if (t.level === 'sandbox') {
    const note = sandboxLayerWrite(ctx, json, next !== undefined);
    auditWrite(ctx, id, verb, t.file);
    return next === undefined
      ? 'Removed ' + shown + " from the sandbox's Claude settings. It takes effect at the next start."
      : 'Set ' + shown + " in the sandbox's Claude settings." + note;
  }
  writeSettingsFile(t.file, json, t.folder!);
  if (t.level === 'local') ignoreLocalFile(t.folder!);
  auditWrite(ctx, id, verb, t.file);
  return next === undefined
    ? 'Removed ' + shown + ' from ' + where(t) + '.'
    : 'Set ' + shown + ' in ' + where(t) + winsNote(ctx, t, key, next) + '.';
}

export const claudeSettingsSetRun = implement(claudeSettingsSet, (ctx, input) => {
  const t = targetOf(ctx, input.project, input.local);
  const message = changeSetting(ctx, t, input.key, input.value, input.expectHash);
  return { file: t.file, key: input.key, message };
});

export const claudeSettingsUnsetRun = implement(claudeSettingsUnset, (ctx, input) => {
  const t = targetOf(ctx, input.project, input.local);
  const message = changeSetting(ctx, t, input.key, undefined, input.expectHash);
  return { file: t.file, key: input.key, message };
});

/** One of the three rule lists: add a rule, or take it out. */
function ruleChange(
  ctx: AppContext,
  list: 'allow' | 'ask' | 'deny',
  input: { rule: string; remove: boolean; project?: string; local: boolean },
) {
  const parsed = parseRule(input.rule);
  if (!parsed.ok) fail(input.rule + ': ' + parsed.problem);
  const t = targetOf(ctx, input.project, input.local);
  const id = 'permissions.' + list;
  const file = t.level === 'sandbox' ? undefined : readSettingsFile(t.file, t.folder);
  const base: Json = file ? file.json : readSandboxLayer(ctx.storageRoot);
  const current = getAt(base, ['permissions', list]);
  const rules = Array.isArray(current) ? current.map(String) : [];
  const has = rules.includes(input.rule);
  const after = input.remove ? rules.filter((r) => r !== input.rule) : has ? rules : [...rules, input.rule];
  const noChange = input.remove ? !has : has;
  const message = noChange
    ? input.remove
      ? 'That rule is not in the ' + list + ' list of ' + where(t) + '.'
      : 'That rule is already in the ' + list + ' list of ' + where(t) + '.'
    : changeSetting(ctx, t, id, after.length ? after : undefined, file?.hash)
        .replace(
          /^Set .* in /,
          (input.remove ? 'Removed the rule from the ' : 'Added the rule to the ') + list + ' list of ',
        )
        .replace(/^Removed .* from /, 'Removed the rule from the ' + list + ' list of ');
  return { file: t.file, list, rules: after, message };
}

export const claudeRuleAllowRun = implement(claudeRuleAllow, (ctx, input) => ruleChange(ctx, 'allow', input));
export const claudeRuleAskRun = implement(claudeRuleAsk, (ctx, input) => ruleChange(ctx, 'ask', input));
export const claudeRuleDenyRun = implement(claudeRuleDeny, (ctx, input) => ruleChange(ctx, 'deny', input));

/** The problems of a whole file as it would be saved: only what changed is judged (an old value is not blamed). */
function checkWhole(ctx: AppContext, t: Target, current: Json, next: Json): void {
  const managed = managedOf(ctx).json;
  for (const name of Object.keys({ ...current, ...next })) {
    if (JSON.stringify(current[name]) === JSON.stringify(next[name])) continue;
    refuseSecrets(ctx, next[name], t, [name]);
    for (const spec of CATALOGUE.filter((s) => s.key[0] === name && !CONTAINERS.has(s.key.join('.')))) {
      const id = spec.key.join('.');
      const was = getAt(current, spec.key);
      const now = getAt(next, spec.key);
      if (JSON.stringify(was) === JSON.stringify(now)) continue;
      const label = curationOf(spec).label;
      if (spec.managedOnly) fail(id + ' can only be set in the managed settings, which the sandbox writes.');
      const lock = lockOf(id, managed);
      if (lock)
        fail('The sandbox sets ' + label + '. ' + lock.why, 'Change the sandbox setting ' + lock.by + ' instead.');
      if (now === undefined) continue;
      const parsed = specZod(spec, isRules(id)).safeParse(now);
      if (!parsed.success) fail(label + ': ' + issuesText(parsed.error));
    }
  }
}

/** The text of a whole-file edit: given as JSON, read from --from, or typed in the owner's editor. */
async function editText(
  ctx: AppContext,
  input: { json?: unknown; from?: string },
  current: Json,
  io: OperationIO,
): Promise<string> {
  if (typeof input.json === 'string') return input.json;
  if (input.json !== undefined && input.json !== null) return JSON.stringify(input.json);
  if (input.from) {
    const file = path.resolve(input.from);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) fail('There is no file ' + file + '.');
    if (stat.size > MAX_FILE_BYTES) fail('That file is too big (over 256 KB).');
    return fs.readFileSync(file, 'utf8');
  }
  const dir = path.join(ctx.storageRoot, 'claude', 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, 'settings-' + process.pid + '.json');
  fs.writeFileSync(temp, JSON.stringify(current, null, 2) + '\n', 'utf8');
  try {
    for (;;) {
      await openInEditor(temp);
      const text = fs.readFileSync(temp, 'utf8');
      const problem = text.length > MAX_FILE_BYTES ? 'That is too big.' : jsonProblem(text);
      if (!problem) return text;
      const again = await io.confirm({
        title: problem + ' Open the editor again?',
        yes: 'Open',
        noTerminal: { message: problem, fix: 'Fix the JSON and try again.' },
      });
      if (!again) return fail('Nothing was changed.');
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function jsonProblem(text: string): string | undefined {
  try {
    return isObject(JSON.parse(text)) ? undefined : 'The file must be a JSON object.';
  } catch (e) {
    return 'That is not valid JSON: ' + (e instanceof Error ? e.message : 'unreadable') + '.';
  }
}

export const claudeSettingsEditRun = implement(claudeSettingsEdit, async (ctx, input, io) => {
  const t = targetOf(ctx, input.project, input.local);
  const file = t.level === 'sandbox' ? undefined : readSettingsFile(t.file, t.folder);
  if (file) checkHash(file, input.expectHash);
  const current: Json = file ? file.json : readSandboxLayer(ctx.storageRoot);
  const text = await editText(ctx, input, current, io);
  const problem = jsonProblem(text);
  if (problem) fail(problem, 'Fix the JSON and try again.');
  const next = JSON.parse(text) as Json;
  checkWhole(ctx, t, current, next);
  const lines = changeLines(current, next);
  if (!lines.length) return { file: t.file, key: '', message: 'Nothing changed in ' + where(t) + '.' };
  const yes = await io.confirm({
    title: 'Save these changes to ' + where(t) + '?',
    lines,
    yes: 'Save',
    noTerminal: { message: 'This needs an answer.', fix: 'Add --yes to write without asking.' },
  });
  if (!yes) return { file: t.file, key: '', message: 'Nothing changed.' };
  // Read again: a file that changed while the editor was open is not overwritten.
  if (file) checkHash(readSettingsFile(t.file, t.folder), file.hash);
  if (t.level === 'sandbox') sandboxLayerWrite(ctx, next, true);
  else {
    writeSettingsFile(t.file, next, t.folder!);
    if (t.level === 'local') ignoreLocalFile(t.folder!);
  }
  auditWrite(ctx, '', 'edited (' + lines.length + ' changes)', t.file);
  return {
    file: t.file,
    key: '',
    message: 'Saved ' + where(t) + ' (' + lines.length + ' ' + (lines.length === 1 ? 'change' : 'changes') + ').',
  };
});
