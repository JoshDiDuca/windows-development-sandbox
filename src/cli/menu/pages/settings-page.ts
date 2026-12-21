// Section 5: every setting, for all projects or just this project (two scopes), grouped into categories on the left and
// searchable, with each value, its default and its description. The rows (which settings, their values, secrets as
// ***) are the settings feature's; this page lays the unsaved changes over them: changes are staged in the Draft
// (marked *) and written with Ctrl+S; Enter edits, r resets to the default, z undoes an unsaved change.
import _ from 'lodash';
import {
  applyRecommendations,
  CATEGORIES,
  labelOf,
  listSettings,
  nameOf,
  RECOMMEND_TEXT,
  resetToDefaults,
  settingRow,
  settingsOf,
  settingsPage,
  type ConfigFile,
  type Setting,
  type SettingRow,
  type SettingsSource,
} from '../../../app/features/settings/index.js';
import { changeDataFolder } from '../../../app/features/storage/index.js';
import { vpnLogin, vpnLoginRowOf, vpnLogout, vpnStatus, type VpnStatus } from '../../../app/features/vpn/index.js';
import {
  githubLogin,
  githubLogout,
  githubStatus,
  githubTokenRowOf,
  type GithubStatus,
} from '../../../app/features/github/index.js';
import { action, valueText } from '../../../app/kernel/index.js';
import { readQuery } from '../../../app/registry.js';
import type { Config } from '../../../core/types.js';
import type { Context } from '../../commands/context.js';
import { errMsg } from '../../../core/util/index.js';
import {
  Text,
  Theme,
  type App,
  type Category,
  type ListAction,
  type ListItem,
  type ListOptions,
  type ListResult,
} from '../../tui/index.js';
import { MenuOperations } from '../io-menu.js';
import type { Draft } from '../settings/draft.js';
import { ValueEditor } from '../settings/value-editor.js';
import { SCOPES, scopeStatus, type Scope } from './scopes.js';
import { ListPage, type Outcome } from './list-page.js';

export { settingsOf, type Setting };

/** The rows in General that export and import your settings (the page's actions of the settings feature). */
export const EXPORT_SETTINGS = '@export-settings';
export const IMPORT_SETTINGS = '@import-settings';
/** The rows in General that look at this PC and put settings back to their defaults. */
export const RECOMMEND_SETTINGS = '@recommend-settings';
export const RESET_DEFAULTS = '@reset-defaults';

export function shareSettingsRows(): { value: string; label: string; hint: string; description: string }[] {
  return [
    {
      value: EXPORT_SETTINGS,
      label: 'Export settings…',
      hint: '.json',
      description:
        'Write the settings you changed to a .json file you can share with a team. Secrets, the data folder and folders or files of this PC are left out.',
    },
    {
      value: IMPORT_SETTINGS,
      label: 'Import settings…',
      hint: '.json',
      description:
        'Read a settings file someone shared, see what it would change, and apply it once you say yes. Secrets, the data folder and paths in it are never taken.',
    },
    {
      value: RECOMMEND_SETTINGS,
      label: 'Recommended settings…',
      hint: 'for this PC',
      description: RECOMMEND_TEXT,
    },
    {
      value: RESET_DEFAULTS,
      label: 'Reset to defaults…',
      hint: 'one category or everything',
      description:
        'Put the settings of one category, or every setting, back to their defaults. You see the list first; your old file is kept.',
    },
  ];
}

/** The files with the menu's unsaved changes laid over them. */
function draftSource(draft: Draft): SettingsSource {
  const written = (file: ConfigFile, key: string[]): unknown =>
    draft.has(file, key) ? draft.value(file, key) : file.valueInFile(key);
  return {
    written,
    effective: (file, key, config) =>
      file.isProject
        ? written(file, key)
        : draft.has(file, key)
          ? (draft.value(file, key) ?? file.defaultOf(key))
          : _.get(config, key),
  };
}

/** A value of a row in one short line, painted like every value in the menu. */
function shown(row: SettingRow, value: unknown, max = 60): string {
  const v = valueText(value, row.field, max);
  return v.tone === 'ok' ? Theme.ok(v.text) : v.tone === 'muted' ? Theme.muted(v.text) : v.text;
}

function item(row: SettingRow, file: ConfigFile, draft: Draft): ListItem<string> {
  const unsaved = draft.has(file, row.key);
  const paint = file.isProject ? Theme.project : Theme.changed;
  const value =
    file.isProject && !row.set
      ? Theme.muted('all projects: ') + shown(row, row.yours, 40)
      : (row.auto ?? shown(row, row.value));
  const details = [
    Theme.muted('Setting       ') + row.id,
    Theme.muted('All projects  ') +
      shown(row, row.yours, 40) +
      Theme.muted(row.yoursSet ? '  (your file)' : '  (built-in default)'),
    Theme.muted('This project  ') +
      (row.inProject === undefined ? Theme.muted('not set') : Theme.project(Text.strip(shown(row, row.inProject, 40)))),
    ...(!file.isProject ? [Theme.muted('Default       ') + (row.defaultText ?? shown(row, row.default, 40))] : []),
    ...(unsaved ? [Theme.warn('Unsaved: Ctrl+S saves, z undoes this change.')] : []),
    ...(file.isProject && row.locked
      ? [Theme.warn(Theme.glyph.lock + ' A project can only make this stricter than your own setting.')]
      : []),
  ];
  return {
    value: row.id,
    label: row.label,
    hint: unsaved
      ? paint(Text.strip(value)) + ' ' + Theme.warn('*')
      : row.set
        ? paint(Text.strip(value)) + ' ' + paint(Theme.glyph.changed)
        : value,
    description: row.field.help,
    details,
    section: row.section,
    category: row.category,
    keywords: row.id,
    flip: row.field.kind === 'boolean',
  };
}

/** What a setting is now for editing: the staged value, else the file's (a project), else what is in effect. */
function current(file: ConfigFile, draft: Draft, key: string[], config: Config): unknown {
  const source = draftSource(draft);
  return file.isProject ? (source.written(file, key) ?? _.get(config, key)) : source.effective(file, key, config);
}

/** The row in General that changes the data folder (your own settings only): the storage area's operation runs it. */
export const DATA_FOLDER = '@data-folder';

/** The row in Network that sets the VPN login (its operations are the VPN feature's). */
export const VPN_LOGIN = '@vpn-login';

const VPN_PATH = ['Settings', 'Network', 'VPN login'];

/** The row in Security that saves the GitHub token for sandboxes (its operations are the GitHub feature's). */
export const GITHUB_TOKEN = '@github-token';

const GITHUB_PATH = ['Settings', 'Security & privacy', 'GitHub token'];

/** The row's words: where the saved data is, and what Enter does. */
function dataFolderRow(ctx: Context): { label: string; hint: string; description: string } {
  return {
    label: 'Data folder',
    hint: ctx.storageRoot,
    description:
      'Where your tools, logins, history and logs are kept between sandboxes. Press Enter to move them to another folder or drive, or to use a different folder.',
  };
}

/** The list for the settings section. Pure (reads the files it is given). `extra` are rows that are not settings. */
export function settingsOptions(
  files: Record<Scope, ConfigFile>,
  scope: Scope,
  draft: Draft,
  extra: readonly ListItem<string>[] = [],
  extraActions: readonly ListAction<string>[] = [],
): ListOptions<string> {
  const file = files[scope];
  const config = files.user.userConfig();
  // The Data folder row stands in for the storage folder setting (changing it moves the data, which is asked about).
  const hideRoot = !file.isProject && extra.some((e) => e.value === DATA_FOLDER);
  const settings = settingsOf(file).filter((s) => !(hideRoot && s.key.join('.') === 'storage.root'));
  const rows = settings.map((s) => settingRow(s, files, scope, draftSource(draft), config));
  const set = new Set(rows.filter((r) => r.set).map((r) => r.id));
  const unsaved = new Set(rows.filter((r) => draft.has(file, r.key)).map((r) => r.id));
  const categories: Category[] = CATEGORIES.filter((c) => settings.some((s) => s.category === c.id)).map((c) => ({
    id: c.id,
    label: c.label,
    description: c.description,
  }));
  return {
    path: [],
    status: scopeStatus(file),
    tabs: { items: SCOPES.map((x) => x.tab), active: SCOPES.findIndex((x) => x.scope === scope) },
    // The project tab has no Data folder, VPN or export rows; Reset to defaults is on both tabs.
    items: [
      ...rows.map((r) => item(r, file, draft)),
      ...(file.isProject ? extra.filter((e) => e.value === RESET_DEFAULTS) : extra),
    ],
    categories,
    actions: [
      { key: 'r', label: file.isProject ? 'remove' : 'reset to default', applies: (id) => set.has(id) },
      { key: 'z', label: 'undo', applies: (id) => unsaved.has(id) },
      ...extraActions,
    ],
    enterLabel: (_category, id) =>
      id === DATA_FOLDER || id === VPN_LOGIN || id === GITHUB_TOKEN
        ? 'change'
        : id === EXPORT_SETTINGS || id === IMPORT_SETTINGS || id === RECOMMEND_SETTINGS || id === RESET_DEFAULTS
          ? 'open'
          : 'edit',
  };
}

export class SettingsPage extends ListPage<string> {
  readonly label = 'Settings';
  override readonly stages = true;
  private scope: Scope = 'user';
  private readonly editor: ValueEditor;
  private readonly operations: MenuOperations;
  /** The VPN status without asking the sandbox: the login row needs only the login's state. */
  private vpn: VpnStatus = {
    enabled: false,
    provider: 'nordvpn',
    protocol: 'udp',
    country: '',
    killSwitch: true,
    login: 'none',
    loginSavedAt: null,
    running: null,
    lastFailure: null,
  };
  /** Whether a GitHub token is saved (never the token): the token row needs only its state. */
  private github: GithubStatus = {
    shareToken: false,
    gitAccess: 'full',
    token: 'none',
    kind: null,
    savedAt: null,
    login: null,
    expiresAt: null,
    repoCount: null,
    checkedAt: null,
    tokenUrl: '',
  };

  constructor(
    app: App,
    private readonly files: Record<Scope, ConfigFile>,
    private readonly draft: Draft,
    private readonly ctx: Context,
  ) {
    super(app);
    this.operations = new MenuOperations(app, ctx);
    this.editor = new ValueEditor(app, {
      suggestions: (key) =>
        ['defaultHarness', 'harness'].includes(key.join('.'))
          ? Object.keys(this.files.user.userConfig().harnesses)
          : undefined,
    });
  }

  private get file(): ConfigFile {
    return this.files[this.scope];
  }

  protected async load(): Promise<void> {
    this.vpn = await readQuery(vpnStatus, this.ctx, { tunnel: false });
    this.github = await readQuery(githubStatus, this.ctx, {});
  }

  protected options(): ListOptions<string> {
    const row = dataFolderRow(this.ctx);
    return settingsOptions(
      this.files,
      this.scope,
      this.draft,
      [
        { value: DATA_FOLDER, category: 'general', ...row },
        { value: VPN_LOGIN, category: 'network', ...vpnLoginRowOf(this.vpn) },
        { value: GITHUB_TOKEN, category: 'security', ...githubTokenRowOf(this.github) },
        ...shareSettingsRows().map((r) => ({ ...r, category: 'general' })),
      ],
      [
        ...(this.vpn.login !== 'none'
          ? [{ key: 'x', label: 'delete VPN login', applies: (id: string) => id === VPN_LOGIN }]
          : []),
        ...(this.github.token !== 'none'
          ? [{ key: 'x', label: 'delete GitHub token', applies: (id: string) => id === GITHUB_TOKEN }]
          : []),
      ],
    );
  }

  /** Stages a value; your own file never keeps a line that only repeats the default. */
  private stage(key: string[], value: unknown): void {
    const file = this.file;
    if (
      !file.isProject &&
      value !== undefined &&
      _.isEqual(value, file.defaultOf(key)) &&
      file.valueInFile(key) === undefined
    )
      this.draft.unstage(file, key);
    else this.draft.stage(file, key, value);
  }

  /** Reset to defaults: which category (or everything), then the operation lists the changes and asks. */
  private async resetDefaults(): Promise<Outcome<string>> {
    const everything = '@everything';
    const present = new Set(settingsOf(this.file).map((s) => s.category));
    const picked = await this.app.choose<string>(
      ['Settings', 'Reset to defaults'],
      'Which settings go back to their defaults?',
      [
        ...CATEGORIES.filter((c) => present.has(c.id)).map((c) => ({
          value: c.id,
          label: c.label,
          description: c.description,
        })),
        { value: everything, label: 'Everything', description: 'Every setting in this tab.' },
      ],
    );
    if (picked === undefined) return {};
    return this.operations.perform(
      action(resetToDefaults, { scope: this.scope, ...(picked === everything ? {} : { category: picked }) }),
      ['Settings', 'Reset to defaults'],
      (t) => this.busy(t),
    );
  }

  protected async act(result: ListResult<string>): Promise<Outcome<string>> {
    if (result.kind === 'tab') {
      this.scope = SCOPES[result.index].scope;
      return {};
    }
    if (result.kind !== 'pick' && result.kind !== 'action') return {};
    if (result.value === undefined) return {};
    if (result.value === DATA_FOLDER) {
      if (result.kind !== 'pick') return {};
      return this.operations.perform(action(changeDataFolder, {}), [this.label, 'Data folder'], (text) =>
        this.busy(text),
      );
    }
    if (result.value === EXPORT_SETTINGS || result.value === IMPORT_SETTINGS) {
      if (result.kind !== 'pick') return {};
      const exporting = result.value === EXPORT_SETTINGS;
      const page = settingsPage(await readQuery(listSettings, this.ctx, { scope: 'user' }));
      const wanted = exporting ? 'settings.export' : 'settings.import';
      const act = page.actions?.find((a) => a.kind === 'operation' && a.op === wanted);
      if (!act) return {};
      return this.operations.perform(act, ['Settings', exporting ? 'Export settings' : 'Import settings']);
    }
    if (result.value === RECOMMEND_SETTINGS || result.value === RESET_DEFAULTS) {
      if (result.kind !== 'pick') return {};
      if (this.draft.count(this.file)) return { notice: Theme.warn('Save or undo your unsaved changes first.') };
      if (result.value === RECOMMEND_SETTINGS)
        return this.operations.perform(action(applyRecommendations, {}), ['Settings', 'Recommended settings'], (t) =>
          this.busy(t),
        );
      return this.resetDefaults();
    }
    if (result.value === VPN_LOGIN) {
      if (result.kind === 'action' && result.key === 'x')
        return this.operations.perform(action(vpnLogout, {}), VPN_PATH, (t) => this.busy(t));
      if (result.kind !== 'pick') return {};
      return this.operations.perform(action(vpnLogin, {}), VPN_PATH, (t) => this.busy(t));
    }
    if (result.value === GITHUB_TOKEN) {
      if (result.kind === 'action' && result.key === 'x')
        return this.operations.perform(action(githubLogout, {}), GITHUB_PATH, (t) => this.busy(t));
      if (result.kind !== 'pick') return {};
      return this.operations.perform(action(githubLogin, {}), GITHUB_PATH, (t) => this.busy(t));
    }
    const setting = settingsOf(this.file).find((s) => s.key.join('.') === result.value);
    if (!setting) return {};
    if (result.kind === 'action') {
      if (result.key === 'z') {
        this.draft.unstage(this.file, setting.key);
        return {};
      }
      this.stage(setting.key, undefined);
      return {};
    }
    try {
      const now = current(this.file, this.draft, setting.key, this.file.userConfig());
      const path = ['Settings', ...setting.key.slice(0, -1).map(nameOf), labelOf(setting.key)];
      const written = this.draft.value(this.file, setting.key);
      const edited = await this.editor.edit(path, setting.key, setting.node, now, written !== undefined);
      if (edited) this.stage(setting.key, edited.value);
    } catch (e) {
      return { notice: Theme.error(Theme.glyph.cross + ' ' + errMsg(e)) };
    }
    return {};
  }
}
