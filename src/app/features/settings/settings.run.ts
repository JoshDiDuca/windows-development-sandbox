// The settings feature's work: the rows of a scope, and one setting read, changed or reset. Files are changed one
// setting at a time with comments kept, and nothing is written unless the whole file stays valid (settings-file.ts).
import fs from 'node:fs';
import path from 'node:path';
import _ from 'lodash';
import { loadConfig } from '../../../core/config/index.js';
import { REDACTED, redactSecrets } from '../../../core/schema/index.js';
import type { Config } from '../../../core/types.js';
import { fail, safeText, writeJson } from '../../../core/util/index.js';
import { hereDir } from '../../../cli/commands/projects/here.js';
import { AgentCommandsService } from '../../../cli/services/agent-commands-service.js';
import { implement, type AppContext } from '../../context.js';
import { allowedText, autoMeaning, cancelled, isAutoWord, plural, valueFromText } from '../../kernel/index.js';
import { sizeText } from './auto-values.js';
import { CATEGORIES } from './categories.def.js';
import { ConfigFile } from './settings-file.js';
import { diffText, exportSettings, loosening, planImport, skippedLine, type ImportPlan } from './settings-share.js';
import { findSetting, masked, settingRows, type SettingsFiles } from './settings-rows.js';
import {
  exportConfig,
  getSetting,
  importConfig,
  listSettings,
  resetSetting,
  setSetting,
  type Scope,
} from './settings.def.js';

/** The file `sandbox config export` writes when none is named. */
export const DEFAULT_EXPORT = 'sandbox-settings.json';

/** A shared file is a few KB; anything bigger is not one. */
const MAX_BYTES = 1024 * 1024;

/** Your own settings file (the one --config names) and the project file of the current folder. */
export function settingsFiles(ctx: AppContext): SettingsFiles {
  return { user: ConfigFile.user(ctx.loaded.configPath), project: ConfigFile.project(hereDir(ctx)) };
}

/** A typed or sent value as the setting reads it: text goes through the command line's rules (true/on, numbers ...). */
function valueFor(node: Parameters<typeof valueFromText>[0], value: unknown): unknown {
  return typeof value === 'string' ? valueFromText(node, value) : value;
}

export const listSettingsRun = implement(listSettings, (ctx, input) => {
  const files = settingsFiles(ctx);
  const file = files[input.scope];
  const rows = settingRows(files, input.scope).filter((r) => input.scope === 'project' || r.id !== 'storage.root');
  return {
    scope: input.scope,
    file: file.file,
    exists: file.exists,
    ...(input.scope === 'user' ? { dataFolder: ctx.storageRoot, exportFile: path.resolve(DEFAULT_EXPORT) } : {}),
    categories: CATEGORIES.filter((c) => rows.some((r) => r.category === c.id)).map((c) => ({
      id: c.id,
      label: c.label,
      description: c.description,
    })),
    rows,
  };
});

export const getSettingRun = implement(getSetting, (ctx, input) => {
  const file = settingsFiles(ctx).user;
  const { key } = findSetting(file, input.key);
  // Secret values (an agent's API keys) are never shown.
  return { key: input.key, value: _.get(redactSecrets(file.userConfig()), key) as unknown };
});

/** The file of a scope, and the setting a key names in it. */
/** incoming with every *** that stands where saved has a text replaced by that saved text. Pure. */
export function keepShownSecrets(saved: unknown, incoming: unknown): unknown {
  if (incoming === REDACTED) return typeof saved === 'string' ? saved : incoming;
  if (Array.isArray(incoming))
    return incoming.map((v, i) => keepShownSecrets(Array.isArray(saved) ? saved[i] : undefined, v));
  if (incoming && typeof incoming === 'object') {
    const from = saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as Record<string, unknown>) : {};
    return Object.fromEntries(
      Object.entries(incoming as Record<string, unknown>).map(([k, v]) => [k, keepShownSecrets(from[k], v)]),
    );
  }
  return incoming;
}

function target(ctx: AppContext, scope: Scope, name: string): ReturnType<typeof findSetting> & { file: ConfigFile } {
  const file = settingsFiles(ctx)[scope];
  return { ...findSetting(file, name), file };
}

/** What brings this PC in line with a changed agentCommands setting (the real service, or a fake in a test). */
export interface AgentCommandsReconciler {
  reconcile(config: Config): unknown;
}

/** After your own settings change: a key under agentCommands also changes this PC (files, PATH), on every surface. */
export function applyAgentCommandsChange(
  ctx: AppContext,
  scope: Scope,
  key: string,
  service: AgentCommandsReconciler = new AgentCommandsService(ctx),
): void {
  if (scope !== 'user' || !/^agentCommands(\.|$)/.test(key)) return;
  service.reconcile(freshConfig(ctx));
}

export const setSettingRun = implement(setSetting, (ctx, input) => {
  const { key, node, file } = target(ctx, input.scope, input.key);
  if (node.isSection)
    fail('"' + input.key + '" is a group of settings.', 'Set one of them, e.g. ' + node.leaves(key)[0]?.key.join('.'));
  // A value that comes back with *** where a secret was shown (the web edits a whole map of secrets) keeps what is
  // saved there: *** is how secrets are shown, never a value to save.
  // "auto" for a number the schema does not allow it for means its default: the setting is reset.
  if (isAutoWord(input.value) && autoMeaning(node) === 'default') return resetTo(ctx, input.scope, input.key, true);
  const value = keepShownSecrets(file.valueInFile(key), valueFor(node, input.value));
  const problem = node.check(value);
  if (problem !== true) {
    const typed = typeof input.value === 'string' ? input.value : JSON.stringify(masked(key, input.value));
    fail('"' + typed + '" does not work for ' + input.key + ': ' + problem, allowedText(node));
  }
  const outcome = file.set(key, value);
  if (typeof outcome === 'object')
    fail('Could not change ' + input.key + ': ' + outcome.problems.join('; '), 'Nothing was written.');
  applyAgentCommandsChange(ctx, input.scope, input.key);
  return {
    key: input.key,
    changed: outcome === 'saved',
    message:
      input.key +
      ' is ' +
      JSON.stringify(masked(key, value)) +
      (outcome === 'unchanged' ? ' (it was already)' : '') +
      '.',
  };
});

/** Puts one setting back to its default (a project file: removes it). `typedAuto`: the word auto asked for it. */
function resetTo(
  ctx: AppContext,
  scope: Scope,
  name: string,
  typedAuto: boolean,
): { key: string; changed: boolean; message: string } {
  const { key, file } = target(ctx, scope, name);
  const outcome = file.set(key, undefined);
  if (typeof outcome === 'object')
    fail('Could not reset ' + name + ': ' + outcome.problems.join('; '), 'Nothing was written.');
  applyAgentCommandsChange(ctx, scope, name);
  const gone = 'not set in ' + file.file + ' any more';
  const dflt = file.defaultOf(key);
  return {
    key: name,
    changed: outcome === 'saved',
    message: typedAuto
      ? name +
        ' is auto: ' +
        (file.isProject ? gone + ', so your own setting applies' : 'its default, ' + defaultShown(key, dflt)) +
        '.'
      : file.isProject
        ? name + ' is ' + gone + '.'
        : name + ' is back to its default: ' + JSON.stringify(masked(key, dflt)) + '.',
  };
}

/** A default as the message says it: a size for MB settings ("128 GB (131072)"), else its JSON. */
function defaultShown(key: readonly string[], value: unknown): string {
  return typeof value === 'number' && /Mb$/.test(key[key.length - 1] ?? '')
    ? sizeText(key, value) + ' (' + value + ')'
    : JSON.stringify(masked([...key], value));
}

export const resetSettingRun = implement(resetSetting, (ctx, input) => resetTo(ctx, input.scope, input.key, false));

/** Your settings as they are on disk now (the menu may have saved changes since it started). */
export function freshConfig(ctx: AppContext): Config {
  return loadConfig(ctx.loaded.configPath ?? undefined).config;
}

/** Reads a shared file and plans the import. Fails with the reason when it cannot be read. */
function readImport(config: Config, file: string): ImportPlan {
  const source = path.resolve(file);
  if (!fs.existsSync(source))
    fail('There is no file ' + source + '.', 'Give the path of a file made by Export settings.');
  if (fs.statSync(source).size > MAX_BYTES) fail(source + ' is too big to be a settings file.');
  const plan = planImport(fs.readFileSync(source, 'utf8'), config);
  if (plan.problems.length)
    fail(
      source + ' is not valid settings:\n  ' + plan.problems.map(safeText).join('\n  '),
      'Nothing was changed. Fix the file, or export a new one with Export settings.',
    );
  return plan;
}

/** Writes the planned changes to your settings file (comments stay); returns how many settings changed. */
function applyImport(ctx: AppContext, plan: ImportPlan): number {
  const outcome = ConfigFile.user(ctx.loaded.configPath).setMany(plan.changes);
  if (typeof outcome === 'object')
    fail('Could not import: ' + outcome.problems.join('; '), 'Nothing was written. Your settings are unchanged.');
  return plan.changes.length;
}

export const exportConfigRun = implement(exportConfig, async (ctx, input, io) => {
  const target = path.resolve(input.settingsFile ?? DEFAULT_EXPORT);
  if (fs.existsSync(target)) {
    const replace = await io.confirm({
      title: target + ' exists. Replace it?',
      yes: 'Replace',
      noTerminal: { message: target + ' exists already.', fix: 'Pick another name, or delete it first.' },
    });
    if (!replace) cancelled();
  }
  const { data, skipped } = exportSettings(freshConfig(ctx), input.withPaths);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  writeJson(target, data);
  return {
    file: target,
    leftOut: skipped.map(skippedLine),
    pathsLeftOut: !input.withPaths && skipped.some((s) => s.why === 'path'),
  };
});

export const importConfigRun = implement(importConfig, async (ctx, input, io) => {
  const file =
    input.settingsFile ??
    (await io.path({
      title: 'Which settings file',
      lines: ['A file made by Export settings (or one exported on the command line).'],
      pathKind: 'file',
    }));
  if (file === undefined) cancelled();
  const plan = readImport(freshConfig(ctx), file);
  if (plan.skipped.length) {
    io.log('Not imported (never taken from a file):');
    for (const s of plan.skipped) io.log('  ' + safeText(skippedLine(s)));
  }
  const n = plan.changes.length;
  if (!n) return { changed: 0, message: 'Nothing to change: your settings already match the file.' };
  // Loosening a protection is asked on its own: --yes answers the ordinary changes, never these.
  const risky = loosening(plan, freshConfig(ctx));
  const riskyKeys = new Set(risky.map((l) => l.key.join('.')));
  const ordinary = plan.lines.filter((l) => !riskyKeys.has(l.key.join('.')));
  const rest = n - risky.length;
  let accepted = new Set(plan.lines.map((l) => l.key.join('.')));
  if (rest) {
    io.log('This would change ' + plural(rest, 'setting') + ':');
    for (const line of diffText(ordinary)) io.log('  ' + safeText(line));
    const yes = await io.confirm({
      title: 'Change ' + plural(rest, 'setting') + ' like this?',
      yes: 'Change',
      noTerminal: { message: 'Cannot ask here (no terminal).', fix: 'Add --yes to change them without asking.' },
    });
    if (!yes) accepted = new Set(riskyKeys);
  }
  if (risky.length) {
    io.log('These loosen a protection you have on:', 'warn');
    for (const line of diffText(risky)) io.log('  ' + safeText(line));
    const loosen = await io.confirm({
      title: 'Also change ' + plural(risky.length, 'protection') + '?',
      yes: 'Loosen',
      danger: true,
      skipWithYes: true,
      noTerminal: { message: 'Protections were not changed.', fix: 'Run the import in a terminal to answer.' },
    });
    if (!loosen) for (const key of riskyKeys) accepted.delete(key);
  }
  const taken = withoutDeclined(plan, accepted);
  if (!taken.changes.length) cancelled('Nothing was changed.');
  const changed = applyImport(ctx, taken);
  const skipped = plan.lines.filter((l) => !accepted.has(l.key.join('.')) && riskyKeys.has(l.key.join('.')));
  return {
    changed,
    message:
      'Imported ' +
      plural(changed, 'setting') +
      '. New sandboxes use them.' +
      (skipped.length ? ' Protections not changed: ' + skipped.map((l) => l.key.join('.')).join(', ') + '.' : ''),
  };
});

/** The plan with only the settings that were accepted (by dotted key). */
function withoutDeclined(plan: ImportPlan, accepted: ReadonlySet<string>): ImportPlan {
  return {
    ...plan,
    changes: plan.changes.filter((c) => accepted.has(c.key.join('.'))),
    lines: plan.lines.filter((l) => accepted.has(l.key.join('.'))),
  };
}
