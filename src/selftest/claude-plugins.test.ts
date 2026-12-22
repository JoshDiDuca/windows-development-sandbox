// Claude's plugins and settings across restarts: the three-way merge of the boot (what you changed inside wins, the PC's
// changes still arrive), env keys, missing files, duplicates, directory marketplaces and the sandbox layer.
import fs from 'node:fs';
import path from 'node:path';
import { mergeKeys, persistClaudeConfig, type PersistOptions } from '../guest/setup/plugin-persist.js';
import { markLayerKeys, PLUGIN_BASE_FILE, PluginBaseSchema, valueHash } from '../shared/claude/index.js';
import type { Harness } from './support/harness.js';
import type { Suite } from './support/suite.js';

type Json = Record<string, unknown>;
interface Settings {
  readonly enabledPlugins: Record<string, boolean>;
  readonly env: Record<string, string>;
}

const OFFICIAL = 'claude-plugins-official';

/** A Claude folder and a staged PC copy in the temp folder. */
class Sandbox {
  readonly claude: string;
  readonly source: string;
  readonly options: PersistOptions;

  constructor(t: Harness, name: string) {
    this.claude = t.dir(name, 'claude');
    this.source = t.dir(name, 'launch');
    this.options = {
      claudeDir: this.claude,
      source: this.source,
      hostConfigDir: 'C:\\Users\\Someone\\.claude',
      items: ['settings.json', 'plugins'],
      overwrite: true,
      layerFile: path.join(this.source, 'sandbox-layer.json'),
      copyTree: async (from, to, mirror) => {
        if (mirror) fs.rmSync(to, { recursive: true, force: true });
        fs.cpSync(from, to, { recursive: true });
      },
    };
  }

  write(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  }
  read<T = Json>(...parts: string[]): T {
    return JSON.parse(fs.readFileSync(path.join(this.claude, ...parts), 'utf8')) as T;
  }
  settings(): Settings {
    return this.read<Settings>('settings.json');
  }
  installed(): string[] {
    return Object.keys(this.read<{ plugins: Json }>('plugins', 'installed_plugins.json').plugins).sort();
  }

  /** This PC's settings and installed plugins, as a launch stages them. */
  pc(settings: Json, plugins: readonly string[]): void {
    fs.rmSync(this.source, { recursive: true, force: true });
    this.write(path.join(this.source, 'settings.json'), settings);
    this.records(this.source, 'C:\\Users\\Someone\\.claude', this.source, plugins);
  }

  /** installed_plugins.json of `root` for these keys, with their files under `files`. */
  records(root: string, recorded: string, files: string, keys: readonly string[]): void {
    const entries = keys.map((key) => {
      const [name = '', market = ''] = key.split('@');
      const rel = path.join('plugins', 'cache', market, name, '1.0.0');
      this.write(path.join(files, rel, 'plugin.json'), { name });
      return [key, [{ scope: 'user', installPath: path.join(recorded, rel), version: '1.0.0' }]] as const;
    });
    this.write(path.join(root, 'plugins', 'installed_plugins.json'), {
      version: 2,
      plugins: Object.fromEntries(entries),
    });
  }

  boot(): Promise<string[]> {
    return persistClaudeConfig(this.options);
  }
}

const on = (...keys: string[]): Record<string, boolean> => Object.fromEntries(keys.map((k) => [k, true]));
const at = (name: string, market = OFFICIAL): string => name + '@' + market;

export const claudePluginsSuite: Suite = {
  name: 'claude-plugins',
  title: 'Claude plugins and settings across restarts: three-way merge, missing files, duplicates, layer',
  run: async (t) => {
    t.section('one section, three ways');
    const base = { a: valueHash(true), b: valueHash(true), c: valueHash(true), gone: valueHash(true) };
    const merged = mergeKeys(
      { a: true, b: false, c: true, fresh: true },
      { a: false, b: true, gone: true, mine: true },
      base,
    );
    t.equal(
      JSON.stringify(merged.values),
      JSON.stringify({ a: false, b: false, c: undefined, fresh: true, mine: true }),
      'changed or added inside wins; removed inside stays removed; the rest follows this PC',
    );
    const first = mergeKeys({ a: true, b: true }, { a: false }, null);
    t.equal(JSON.stringify(first.values), JSON.stringify({ a: false, b: true }), 'no record: yours win, others added');

    t.section('restarts');
    const box = new Sandbox(t, 'restarts');
    const pc = [at('one'), at('two'), at('three')];
    const settings = (env: Json): Json => ({ enabledPlugins: { ...on(...pc), 'data@synced': true }, env });
    box.pc(settings({ PC_ONLY: 'pc-value', SHARED: 'pc-old' }), pc);
    await box.boot();
    // Inside the sandbox: one off, a claude.ai plugin off, one installed, env set.
    const inside = box.settings();
    inside.enabledPlugins[at('one')] = false;
    inside.enabledPlugins['data@synced'] = false;
    inside.enabledPlugins[at('boxed')] = true;
    inside.env.ENABLE_CODE_SECURITY_REVIEW = '0';
    box.write(path.join(box.claude, 'settings.json'), inside);
    box.records(box.claude, box.claude, box.claude, [...pc, at('boxed')]);
    // On the PC: one removed, one added, an env value removed (or stripped as a secret) and one changed.
    pc.splice(1, 1, at('four'));
    box.pc(settings({ SHARED: 'pc-new' }), pc);
    await box.boot();
    const after = box.settings();
    t.equal(after.enabledPlugins[at('one')], false, 'a plugin you turned off stays off');
    t.equal(after.enabledPlugins['data@synced'], false, 'a claude.ai plugin you turned off stays off');
    t.equal(after.enabledPlugins[at('boxed')], true, 'a plugin installed inside stays on');
    t.equal(after.enabledPlugins[at('four')], true, "this PC's new plugin arrives");
    t.equal(after.enabledPlugins[at('two')], undefined, 'what this PC removed goes');
    t.equal(
      box.installed().join(),
      [at('boxed'), at('four'), at('one'), at('three')].join(),
      'the installed list follows the same rule',
    );
    t.check(!fs.existsSync(path.join(box.claude, 'plugins', 'cache', OFFICIAL, 'two')), 'its files go too');
    t.equal(
      JSON.stringify(after.env),
      JSON.stringify({ SHARED: 'pc-new', ENABLE_CODE_SECURITY_REVIEW: '0' }),
      'an env key set inside survives; one the PC removed or stripped does not come back',
    );
    const record = fs.readFileSync(path.join(box.claude, PLUGIN_BASE_FILE), 'utf8');
    t.check(!/pc-new|pc-old|pc-value/.test(record), 'the record of the last boot holds no env value');
    const once = fs.readFileSync(path.join(box.claude, 'settings.json'), 'utf8') + record;
    await box.boot();
    t.equal(
      fs.readFileSync(path.join(box.claude, 'settings.json'), 'utf8') +
        fs.readFileSync(path.join(box.claude, PLUGIN_BASE_FILE), 'utf8'),
      once,
      'another boot changes nothing',
    );

    t.section('never on without files, never twice');
    const dup = new Sandbox(t, 'duplicates');
    const twice = at('tool', 'anthropic-plugin-directory');
    dup.pc({ enabledPlugins: on(at('tool'), at('lost')) }, [at('tool'), at('lost')]);
    fs.rmSync(path.join(dup.source, 'plugins', 'cache', OFFICIAL, 'lost'), { recursive: true });
    dup.write(path.join(dup.claude, 'settings.json'), { enabledPlugins: on(twice) });
    dup.records(dup.claude, dup.claude, dup.claude, [twice]);
    await dup.boot();
    t.equal(dup.settings().enabledPlugins[at('tool')], false, "the sandbox's own copy of a plugin is the one kept");
    t.equal(dup.settings().enabledPlugins[twice], true, 'and it stays on');
    t.equal(dup.settings().enabledPlugins[at('lost')], false, 'a plugin with no files is off');
    dup.write(path.join(dup.source, 'plugins', 'cache', OFFICIAL, 'lost', '1.0.0', 'plugin.json'), {});
    await dup.boot();
    t.equal(dup.settings().enabledPlugins[at('lost')], true, 'and on again once its files arrive');
    t.equal(dup.settings().enabledPlugins[at('tool')], false, 'the duplicate stays off');

    t.section('directory marketplaces and the sandbox layer');
    const layered = new Sandbox(t, 'layer');
    layered.pc({ enabledPlugins: {}, env: { LEVEL: 'pc' } }, []);
    const uploads = path.join('plugins', 'marketplaces', 'uploads');
    const elsewhere = t.at('layer', 'nobody', 'uploads');
    layered.write(path.join(layered.source, 'plugins', 'known_marketplaces.json'), {
      uploads: { source: { source: 'directory', path: elsewhere }, installLocation: elsewhere },
    });
    layered.write(path.join(layered.source, uploads, 'marketplace.json'), {});
    layered.write(layered.options.layerFile, { env: { LEVEL: 'layer' } });
    await layered.boot();
    const market = layered.read<{ uploads: { source: { path: string } } }>('plugins', 'known_marketplaces.json');
    t.equal(market.uploads.source.path, path.join(layered.claude, uploads), 'pointed at the folder that was copied');
    t.equal(layered.settings().env.LEVEL, 'layer', 'the sandbox layer goes on last');
    fs.rmSync(layered.options.layerFile);
    await layered.boot();
    t.equal(layered.settings().env.LEVEL, 'pc', 'and is gone when you remove it: it is no change of the sandbox');

    // The host puts a changed layer into a running sandbox: the next boot must not take it for your own change.
    const live = { env: { LEVEL: 'running' } };
    const marked = markLayerKeys(PluginBaseSchema.parse(layered.read(PLUGIN_BASE_FILE)), live, live);
    layered.write(path.join(layered.claude, PLUGIN_BASE_FILE), marked);
    layered.write(path.join(layered.claude, 'settings.json'), live);
    await layered.boot();
    t.equal(layered.settings().env.LEVEL, 'pc', 'a layer value put into a running sandbox is not sticky either');
  },
};
