// The work of Recommended settings and Reset to defaults. Both change your own file through ConfigFile with a backup of
// the old text first (settings-file.ts), and only after the person said yes.
import { secretPaths } from '../../../core/schema/index.js';
import { fail, safeText } from '../../../core/util/index.js';
import { implement, type AppContext } from '../../context.js';
import { cancelled, plural, type OperationIO } from '../../kernel/index.js';
import { sizeText } from './auto-values.js';
import { CATEGORIES } from './categories.def.js';
import { listRecommendations, recommendLines, resetToDefaults, applyRecommendations } from './recommend.def.js';
import type { RecommendList, RecommendationRow } from './recommend.def.js';
import { readPcFacts, type PcFacts } from './recommend-facts.js';
import { recommend, type Recommendation } from './recommend-rules.js';
import { findSetting, settingRows, type SettingsFiles } from './settings-rows.js';
import { diffText, loosening, type DiffLine } from './settings-share.js';
import { applyAgentCommandsChange, freshConfig, settingsFiles } from './settings.run.js';
import type { SettingChange } from './settings-file.js';
import { ConfigFile } from './settings-file.js';

/** A value of a setting as the list says it (sizes for MB settings, "default" for put-back, On/Off). */
function valueWords(key: string | null, value: unknown): string {
  if (typeof value === 'number' && key !== null && /Mb$/.test(key))
    return sizeText(key.split('.'), value) + (value >= 1024 ? ' (' + value + ')' : '');
  if (value === true) return 'On';
  if (value === false) return 'Off';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function rowOf(rec: Recommendation, dflt: unknown): RecommendationRow {
  const shownDefault =
    rec.key === null ? '' : typeof dflt === 'number' ? sizeText(rec.key.split('.'), dflt) : valueWords(rec.key, dflt);
  return {
    rule: rec.rule,
    key: rec.key,
    currentText: rec.key === null ? String(rec.current) : valueWords(rec.key, rec.current),
    toText: rec.to === undefined ? 'default (' + shownDefault + ')' : valueWords(rec.key, rec.to),
    reason: rec.reason,
  };
}

const tb = (gb: number): string => (gb >= 1024 ? (gb / 1024).toFixed(1) + ' TB' : gb + ' GB');

/** The lines about this PC above the list. */
function pcLines(facts: PcFacts): string[] {
  const ram = (facts.totalMb / 1024).toFixed(0) + ' GB RAM, ' + (facts.freeMb / 1024).toFixed(0) + ' GB free';
  const parts = [ram, facts.cores + ' cores'];
  if (facts.adapters) parts.push(facts.adapters[0] ?? 'no graphics card');
  parts.push('Windows build ' + facts.osBuild);
  const drives = facts.drives.map(
    (d) =>
      d.drive.slice(0, 2) +
      ' ' +
      tb(d.freeGb) +
      ' free of ' +
      tb(d.totalGb) +
      (d.drive.toUpperCase() === facts.dataDrive.toUpperCase() ? ' (your data)' : ''),
  );
  return ['This PC   ' + parts.join(' · '), ...(drives.length ? ['Disks     ' + drives.join(' · ')] : [])];
}

async function listOf(ctx: AppContext, io: OperationIO): Promise<{ recs: Recommendation[]; list: RecommendList }> {
  io.progress('Looking at this PC…');
  const facts = await readPcFacts(ctx);
  const config = freshConfig(ctx);
  const recs = recommend(config, facts);
  const files = settingsFiles(ctx);
  const items = recs.map((r) => rowOf(r, r.key === null ? undefined : files.user.defaultOf(r.key.split('.'))));
  return { recs, list: { pc: pcLines(facts), items } };
}

export const listRecommendationsRun = implement(listRecommendations, async (ctx) => (await listOf(ctx, quiet())).list);

function quiet(): OperationIO {
  const none = (): Promise<never> => Promise.reject(new Error('A query asked a question.'));
  return {
    progress: () => undefined,
    log: () => undefined,
    confirm: none,
    choose: none,
    text: none,
    secret: none,
    path: none,
    checklist: none,
  };
}

/** The message after a change: how many, and where the old file is kept. */
function doneMessage(verb: string, changed: number, backup: string | null): string {
  return (
    verb +
    ' ' +
    plural(changed, 'setting') +
    '.' +
    (backup ? ' Your old settings are in ' + backup + '.' : '') +
    (verb === 'Changed' ? ' New sandboxes use them.' : '')
  );
}

export const applyRecommendationsRun = implement(applyRecommendations, async (ctx, input, io) => {
  const { recs, list } = await listOf(ctx, io);
  const unknown = (input.rules ?? []).find((id) => !recs.some((r) => r.rule === id));
  if (unknown !== undefined)
    fail('There is no recommendation "' + safeText(unknown) + '" for this PC.', 'The list shows the ones there are.');
  const picked = input.rules?.length ? recs.filter((r) => input.rules!.includes(r.rule)) : recs;
  if (!picked.length)
    return { changed: 0, backup: null, message: 'Your settings already match the recommendations for this PC.' };
  const shown = { ...list, items: list.items.filter((i) => picked.some((r) => r.rule === i.rule)) };
  for (const line of recommendLines(shown)) io.log(line);
  const changes = picked.filter((r) => r.key !== null);
  if (!changes.length) return { changed: 0, backup: null, message: 'Nothing here changes a setting.' };
  let chosen = changes;
  if (!input.apply && !input.rules?.length) {
    const answer = await io.checklist({
      title: 'Apply which?',
      choices: changes.map((r) => {
        const row = shown.items.find((i) => i.rule === r.rule)!;
        return {
          value: r.rule,
          label: (r.key ?? r.rule) + '  ' + row.currentText + ' → ' + row.toText,
          description: r.reason,
        };
      }),
      checked: changes.map((r) => r.rule),
      noTerminal: {
        message: 'Nothing was changed: there is no terminal to ask in.',
        fix: 'Add --apply to apply all of them, or name the ones you want.',
      },
    });
    if (!answer?.length) cancelled('Nothing was changed.');
    chosen = changes.filter((r) => answer.includes(r.rule));
  }
  const edits: SettingChange[] = chosen.map((r) => ({ key: r.key!.split('.'), value: r.to }));
  const { outcome, backup } = ConfigFile.user(ctx.loaded.configPath).setManyWithBackup(edits);
  if (typeof outcome === 'object')
    fail('Could not apply: ' + outcome.problems.join('; '), 'Nothing was written. Your settings are unchanged.');
  return {
    changed: outcome === 'saved' ? chosen.length : 0,
    backup,
    message: doneMessage('Changed', chosen.length, backup),
  };
});

/** Does this setting hold a secret (an API key, a login), or sit under accounts? Those are never reset in bulk. */
function keptKind(key: readonly string[]): 'secret' | 'machine' | null {
  if (key.join('.') === 'storage.root') return 'machine';
  if (key[0] === 'accounts') return 'secret';
  const holds = secretPaths().some((p) =>
    p.slice(0, Math.min(p.length, key.length)).every((part, i) => part === '*' || part === key[i]),
  );
  return holds ? 'secret' : null;
}

export const resetToDefaultsRun = implement(resetToDefaults, async (ctx, input, io) => {
  const files: SettingsFiles = settingsFiles(ctx);
  const file = files[input.scope];
  let rows = settingRows(files, input.scope);
  if (input.key) {
    const { key } = findSetting(file, input.key);
    const id = key.join('.');
    rows = rows.filter((r) => r.id === id || r.id.startsWith(id + '.'));
  }
  if (input.category) {
    if (!CATEGORIES.some((c) => c.id === input.category))
      fail(
        'There is no category "' + safeText(input.category) + '".',
        'The categories are: ' + CATEGORIES.map((c) => c.id).join(', ') + '.',
      );
    rows = rows.filter((r) => r.category === input.category);
  }
  const kept = rows.filter((r) => r.set && keptKind(r.key) !== null);
  const set = rows.filter((r) => r.set && keptKind(r.key) === null);
  if (kept.length) {
    const machine = kept.filter((r) => keptKind(r.key) === 'machine').map((r) => r.id + ' (where your data is)');
    const secrets = kept.length - machine.length;
    io.log('Kept: ' + [...machine, ...(secrets ? [plural(secrets, 'secret')] : [])].join(', ') + '.');
  }
  if (!set.length)
    return { changed: 0, backup: null, message: 'Nothing to reset: these are at their defaults already.' };
  const toLine = (r: (typeof set)[number]): DiffLine => ({
    key: r.key,
    from: r.value,
    to: file.isProject ? undefined : file.defaultOf(r.key),
  });
  // A reset that puts a protection back to a looser default is asked on its own, and --yes never answers it. One
  // named setting (--key) keeps the single question: the person named exactly that.
  const riskyKeys = new Set<string>();
  if (!input.key && !file.isProject) {
    const plan = {
      changes: set.map((r) => ({ key: r.key, value: file.defaultOf(r.key) })),
      lines: set.map(toLine),
      skipped: [],
      problems: [],
    };
    for (const line of loosening(plan, freshConfig(ctx))) riskyKeys.add(line.key.join('.'));
  }
  const ordinary = set.filter((r) => !riskyKeys.has(r.id));
  const risky = set.filter((r) => riskyKeys.has(r.id));
  let chosen: typeof set = [];
  if (ordinary.length) {
    io.log(
      'This puts ' +
        plural(ordinary.length, 'setting') +
        (file.isProject
          ? ' back to not set'
          : ordinary.length === 1
            ? ' back to its default'
            : ' back to their defaults') +
        ':',
    );
    for (const line of diffText(ordinary.map(toLine))) io.log('  ' + safeText(line));
    const yes = await io.confirm({
      title: 'Reset ' + plural(ordinary.length, 'setting') + '?',
      yes: 'Reset',
      danger: !input.key && !input.category,
      noTerminal: {
        message: 'Nothing was changed: there is no terminal to ask in.',
        fix: 'Add --yes to reset them without asking.',
      },
    });
    if (yes) chosen = ordinary;
    else if (!risky.length) cancelled('Nothing was changed.');
  }
  let keptProtections: string[] = [];
  if (risky.length) {
    io.log('These loosen a protection you have on:', 'warn');
    for (const line of diffText(risky.map(toLine))) io.log('  ' + safeText(line));
    const loosen = await io.confirm({
      title: 'Also put back ' + plural(risky.length, 'protection') + ' to a looser default?',
      yes: 'Loosen',
      danger: true,
      skipWithYes: true,
      noTerminal: { message: 'Protections were not changed.', fix: 'Run the reset in a terminal to answer.' },
    });
    if (loosen) chosen = [...chosen, ...risky];
    else keptProtections = risky.map((r) => r.id);
  }
  const keptNote = keptProtections.length
    ? ' Kept: ' + keptProtections.join(', ') + ' (protections; reset them one by one).'
    : '';
  if (!chosen.length) return { changed: 0, backup: null, message: 'Nothing was changed.' + keptNote };
  const { outcome, backup } = file.setManyWithBackup(chosen.map((r) => ({ key: r.key, value: undefined })));
  if (typeof outcome === 'object')
    fail('Could not reset: ' + outcome.problems.join('; '), 'Nothing was written. Your settings are unchanged.');
  if (chosen.some((r) => r.id.startsWith('agentCommands'))) applyAgentCommandsChange(ctx, input.scope, 'agentCommands');
  return {
    changed: outcome === 'saved' ? chosen.length : 0,
    backup,
    message: doneMessage('Reset', chosen.length, backup) + keptNote,
  };
});
