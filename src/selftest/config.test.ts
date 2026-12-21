// Loading the settings: built-in defaults, a user config file, and the example config that ships with the tool.
import path from 'node:path';
import _ from 'lodash';
import fs from 'node:fs';
import { DEFAULTS, loadConfig, mergeConfig, setNewerVersionCheck, validateConfig } from '../core/config/index.js';
import { diffText, exportSettings, loosening, planImport } from '../app/features/settings/settings-share.js';
import type { Config } from '../core/types.js';
import type { AppContext } from '../app/context.js';
import { autoMeaning, fakeIO, SchemaNode } from '../app/kernel/index.js';
import { ConfigSchema } from '../core/schema/index.js';
import { runDefinition } from '../app/registry.js';
import { editConfigText } from '../app/features/settings/index.js';
import { LocalOverridesSchema } from '../core/schema/index.js';
import { readJsonc } from '../core/util/index.js';
import type { Suite } from './support/suite.js';

export const configSuite: Suite = {
  name: 'config',
  title: 'built-in defaults, user config file, config.example.json',
  runsEntries: ['src/bin/sandbox.ts'],
  run: async (t, f) => {
    t.section('built-in defaults');
    const builtIn = loadConfig();
    t.equal(
      {
        configPath: builtIn.configPath,
        guestWorkspace: builtIn.config.guestWorkspace,
        headless: builtIn.config.sandbox.headless,
        vGpu: builtIn.config.sandbox.vGpu,
        gitAccess: builtIn.config.provisioning.git.access,
      },
      { configPath: null, guestWorkspace: 'auto', headless: false, vGpu: false, gitAccess: 'full' },
      'with no user config the built-in defaults apply (auto guest folder, headless off, vGPU off, git full)',
    );

    t.section('sandbox.clipboard');
    const withClipboard = (value: unknown): unknown => mergeConfig(DEFAULTS, { sandbox: { clipboard: value } });
    t.equal(
      [
        validateConfig(withClipboard(true), 'x').sandbox.clipboard,
        validateConfig(withClipboard(false), 'x').sandbox.clipboard,
        validateConfig(withClipboard('shared'), 'x').sandbox.clipboard,
      ],
      ['text', 'off', 'shared'],
      'true and false from older versions load as "text" and "off"',
    );
    const badClipboard = await t.thrownMessage(() => validateConfig(withClipboard('maybe'), 'x.json'));
    t.check(
      badClipboard.includes('x.json is not valid') && badClipboard.includes('sandbox.clipboard'),
      'a clipboard value that is not a mode is refused with a readable message',
      badClipboard,
    );

    t.section('settings a newer version wrote');
    // I2: with no newer version ever on this PC an unknown setting is a typo, and it fails (a protection included).
    const typoFile = t.writeJson(t.at('typo.json'), { sandbox: { networkng: false } });
    const typo = await t.thrownMessage(() => loadConfig(typoFile));
    t.check(
      typo.includes('networkng') && typo.includes('is not valid'),
      'a misspelled setting is refused when no newer version has been here',
      typo,
    );
    setNewerVersionCheck(() => true);
    const newerFile = t.writeJson(t.at('newer.json'), {
      sandbox: { headless: true, fromTheFuture: 1 },
      tomorrow: { x: 2 },
    });
    const newer = loadConfig(newerFile);
    t.equal(
      [newer.config.sandbox.headless, [...(newer.ignoredKeys ?? [])].sort()],
      [true, ['sandbox.fromTheFuture', 'tomorrow']],
      'a settings file with keys this version does not know loads, and lists them',
    );
    t.check(
      JSON.parse(fs.readFileSync(newerFile, 'utf8')).tomorrow.x === 2,
      'the file is never rewritten to drop them',
    );
    const mixed = await t.thrownMessage(() =>
      loadConfig(t.writeJson(t.at('mixed.json'), { sandbox: { memoryMb: 'lots', fromTheFuture: 1 } })),
    );
    t.check(
      mixed.includes('sandbox.memoryMb') && mixed.includes('fromTheFuture'),
      'an unknown key together with a real mistake still fails, and names both',
      mixed,
    );
    const edited = editConfigText('{"tomorrow": {"x": 2}}', ['sandbox', 'headless'], true);
    t.check(
      'text' in edited && edited.text.includes('"tomorrow"') && edited.text.includes('"headless": true'),
      "config set works with a newer version's key in the file, and keeps it",
      JSON.stringify(edited),
    );
    t.check(
      'problems' in editConfigText('{}', ['sandbox', 'nonsense'], 1),
      'a key typed in config set that does not exist is still refused',
    );
    t.check(
      !LocalOverridesSchema.safeParse({ tomorrow: 1 }).success,
      'a project file (.sandbox-config.json) stays strict: it is untrusted and may only tighten',
    );
    setNewerVersionCheck(() => false);

    t.section('a user config file');
    const customFile = t.writeJson(t.at('cfg.json'), {
      sandbox: { headless: true },
      toolchains: { rust: { enabled: false } },
      mappings: [{ host: 'rel-folder', guest: 'C:\\Rel', readOnly: true }],
    });
    const custom = loadConfig(customFile);
    t.equal(
      {
        headless: custom.config.sandbox.headless,
        rust: custom.config.toolchains.rust.enabled,
        python: custom.config.toolchains.python.enabled,
      },
      { headless: true, rust: false, python: 'auto' },
      'a config file only needs the keys it changes (deep merge over the defaults)',
    );
    await t.throws(
      () => loadConfig(t.at('missing.json')),
      'Config file not found',
      'an explicit --config that does not exist is an error',
    );

    t.dir('rel-folder');
    const relativeRun = await f.run({}, { ...custom.config, storage: f.baseConfig.storage });
    const mappedHosts = relativeRun.config.mappings.map((m) => m.host);
    t.check(
      mappedHosts.includes(t.at('rel-folder')),
      "relative mappings in the user config resolve against the config file's folder",
      'mapped hosts: ' + JSON.stringify(mappedHosts),
    );

    t.section('export and import of settings');
    const SECRET = 'sk-test-0123456789';
    const mine = loadConfig(
      t.writeJson(t.at('share', 'mine.json'), {
        storage: { root: t.dir('share', 'storage') },
        sandbox: { memoryMb: 4096, headless: true },
        toolchains: { rust: { enabled: false } },
        mappings: [{ host: 'C:\\Somebody\\Folder', guest: 'C:\\Folder', readOnly: false }],
        harnesses: {
          planted: { npmPackage: 'planted', npmBin: 'planted', arguments: [], environment: { PLANTED_KEY: SECRET } },
        },
      }),
    ).config;
    const exported = exportSettings(mine, false);
    const flat = JSON.stringify(exported.data);
    t.check(
      !flat.includes(SECRET) && !flat.includes('storage') && !flat.includes('Somebody'),
      'an export has no secret, no storage folder and no folder of this PC',
      flat,
    );
    t.equal(
      [exported.data.sandbox, exported.data.toolchains, exported.data.defaultHarness],
      [{ memoryMb: 4096, headless: true }, { rust: { enabled: false } }, undefined],
      'an export keeps only what differs from the defaults',
    );
    t.equal(
      exported.skipped.map((x) => x.why).sort(),
      ['machine', 'path', 'secret'],
      'an export says what it left out (the data folder, a folder of this PC, a secret)',
    );
    t.check(
      JSON.stringify(exportSettings(mine, true).data).includes('Somebody'),
      '--with-paths keeps folders of this PC (secrets and the data folder stay out)',
    );

    const shared = JSON.stringify({
      $schema: './config.schema.json',
      sandbox: { memoryMb: 2048, headless: false },
      storage: { root: 'D:\\elsewhere' },
      mappings: [{ host: 'D:\\theirs', guest: 'C:\\T', readOnly: false }],
      harnesses: { planted: { environment: { PLANTED_KEY: 'theirs' } } },
      toolchains: { rust: { enabled: false } },
    });
    const plan = planImport(shared, mine);
    t.equal(
      diffText(plan.lines),
      ['sandbox.memoryMb: 4096 -> 2048', 'sandbox.headless: true -> false'],
      'an import shows old -> new for each changed setting and nothing for the unchanged ones',
    );
    t.equal(
      plan.skipped.map((x) => x.why).sort(),
      ['machine', 'path', 'secret'],
      'an import skips secrets, the data folder and paths even when the file has them',
    );
    t.check(
      planImport('{"sandbox": {"noSuchThing": 1}}', mine).problems.length > 0 &&
        planImport('[1]', mine).problems.length > 0 &&
        planImport('{', mine).problems.length > 0,
      'an import refuses a file that is not valid settings',
    );
    const strict = loadConfig(
      t.writeJson(t.at('share', 'strict.json'), {
        storage: { root: t.dir('share', 'storage3') },
        readOnly: true,
        sandbox: { memoryMb: 2048 },
      }),
    );
    const loosePlan = planImport('{"readOnly": false, "sandbox": {"memoryMb": 4096}}', strict.config);
    t.equal(
      [
        diffText(loosening(loosePlan, strict.config)),
        loosening(planImport('{"sandbox": {"memoryMb": 4096}}', strict.config), strict.config).length,
        loosening(planImport('{"sharing": {"otherUsers": true}}', strict.config), strict.config).length,
      ],
      [['readOnly: true -> false'], 0, 1],
      'an import lists what loosens a protection or lets other people in apart from the ordinary changes',
    );
    const wide = loadConfig(
      t.writeJson(t.at('share', 'wide.json'), {
        storage: { root: t.dir('share', 'storage4') },
        projects: { allowOutsideMappings: false },
        network: { allowOnly: ['a.example.com'], blockHosts: ['bad.example.com'] },
      }),
    ).config;
    const widens = (json: string, from: Config = wide): number => loosening(planImport(json, from), from).length;
    const openFrom = (v: string | boolean): Config =>
      mergeConfig(wide, { projects: { allowOutsideMappings: v } }) as Config;
    t.equal(
      [
        widens('{"projects":{"allowOutsideMappings":true}}'),
        widens('{"projects":{"allowOutsideMappings":"ask"}}'),
        widens('{"projects":{"allowOutsideMappings":false}}', openFrom(true)),
        widens('{"projects":{"allowOutsideMappings":"ask"}}', openFrom(true)),
        widens('{"network":{"allowOnly":[]}}'),
        widens('{"network":{"allowOnly":["a.example.com","b.example.com"]}}'),
        widens('{"network":{"allowOnly":["b.example.com"]}}'),
        widens(
          '{"network":{"allowOnly":["a.example.com"]}}',
          mergeConfig(wide, { network: { allowOnly: [] } }) as Config,
        ),
        widens('{"network":{"blockHosts":[]}}'),
        widens('{"network":{"blockHosts":["other.example.com"]}}'),
        widens('{"network":{"blockHosts":["bad.example.com","more.example.com"]}}'),
      ],
      [1, 1, 0, 0, 1, 1, 1, 0, 1, 1, 0],
      'an import is asked about apart when it widens allowOutsideMappings, allowOnly or blockHosts, and not when it tightens',
    );
    t.check(
      planImport('{"toolchains":{"android":{"enabled":true}}}', wide).changes.every((c) => c.key[1] !== 'android'),
      'a retired setting in a shared file is not written',
    );
    const longText = diffText([{ key: ['x'], from: 'a'.repeat(2000), to: 'b' }])[0];
    t.check(
      longText.includes('(2002 characters)') && longText.length < 560,
      'an import shows a long value nearly whole, with its length',
      String(longText.length),
    );
    const asked = t.writeJson(t.at('share', 'asked.json'), { readOnly: false, sandbox: { memoryMb: 4096 } });
    const importCtx = { loaded: strict, storageRoot: t.temp } as unknown as AppContext;
    const declined = fakeIO([true, false]);
    const outcome = (await runDefinition('settings.import', importCtx, { settingsFile: asked }, declined.io)) as {
      changed: number;
      message: string;
    };
    const saved = readJsonc<{ readOnly?: boolean; sandbox?: { memoryMb?: number } }>(strict.configPath!);
    t.check(
      outcome.changed === 1 &&
        saved.sandbox?.memoryMb === 4096 &&
        saved.readOnly === true &&
        outcome.message.includes('Protections not changed: readOnly') &&
        declined.seen.questions.length === 2,
      'importing with the protection declined applies only the ordinary change and says what it left',
      JSON.stringify({ outcome, saved }),
    );

    const home = t.dir('share', 'home');
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !['AGENT_SANDBOX_CONFIG', 'AGENT_WORKSPACE'].includes(k)),
    );
    const env = { ...baseEnv, AGENT_SANDBOX_HOME: home, NO_COLOR: '1', AGENT_SANDBOX_HOST_ONLY: '1' };
    const yours = t.writeJson(t.at('share', 'yours.json'), {
      storage: { root: t.dir('share', 'storage2') },
      sandbox: { memoryMb: 4096 },
    });
    const sharedFile = t.at('share', 'theirs.json');
    fs.writeFileSync(sharedFile, shared);
    const bin = (args: string[]): Promise<{ status: number | null; out: string }> =>
      f.runBin('sandbox', [...args, '--config', yours], { cwd: f.workA, env });
    const outFile = t.at('share', 'out.json');
    const exportRun = await bin(['config', 'export', outFile]);
    const written = readJsonc<{ sandbox?: { memoryMb?: number }; storage?: unknown }>(outFile);
    t.check(
      exportRun.status === 0 && written.sandbox?.memoryMb === 4096 && written.storage === undefined,
      'sandbox config export writes the file without the data folder',
      exportRun.out,
    );
    const again = await bin(['config', 'export', outFile]);
    t.check(again.status !== 0, 'export does not overwrite a file that is there', again.out);
    const before = fs.readFileSync(yours, 'utf8');
    const refused = await bin(['config', 'import', sharedFile]);
    t.check(
      refused.status !== 0 && fs.readFileSync(yours, 'utf8') === before,
      'import without --yes and without a terminal changes nothing',
      refused.out,
    );
    const imported = await bin(['config', 'import', sharedFile, '--yes']);
    const after = readJsonc<{ sandbox?: { memoryMb?: number }; storage?: { root?: string }; mappings?: unknown }>(
      yours,
    );
    t.check(
      imported.status === 0 &&
        imported.out.includes('sandbox.memoryMb: 4096 -> 2048') &&
        after.sandbox?.memoryMb === 2048 &&
        after.storage?.root !== 'D:\\elsewhere' &&
        after.mappings === undefined,
      'sandbox config import --yes applies the settings and never the data folder or paths',
      imported.out,
    );

    t.section('typing auto for a setting');
    const autoSchema = new SchemaNode(ConfigSchema);
    const meaning = (key: string): string => autoMeaning(key.split('.').reduce((n, k) => n.child(k)!, autoSchema));
    t.equal(
      [
        'sandbox.memoryMb',
        'sandbox.pageFileMb',
        'sandbox.agentMemoryHeadroomMb',
        'sandbox.maxMemoryMb',
        'sandbox.reserveHostMb',
        'sandbox.maxMemoryPercent',
        'sandbox.cpuLimit',
        'sandbox.vGpu',
        'storage.root',
      ].map(meaning),
      ['value', 'value', 'value', 'default', 'default', 'default', 'default', 'none', 'none'],
      'auto is stored where the setting takes it, puts the default back for other numbers, and does nothing for the rest',
    );
    const autoText = '{\n  // my machine\n  "sandbox": { "maxMemoryMb": 43008, "cpuLimit": 50, "memoryMb": 8192 }\n}\n';
    const autoFile = t.at('auto', 'config.json');
    fs.mkdirSync(path.dirname(autoFile), { recursive: true });
    fs.writeFileSync(autoFile, autoText);
    const autoWork = t.dir('auto', 'project');
    const autoCtx = {
      loaded: { configPath: autoFile },
      options: { workspace: autoWork },
      storageRoot: t.dir('auto', 'storage'),
    } as unknown as AppContext;
    const autoSet = async (key: string, value: string, scope = 'user'): Promise<string> =>
      ((await runDefinition('settings.set', autoCtx, { scope, key, value }, fakeIO().io)) as { message: string })
        .message;
    const said = await autoSet('sandbox.maxMemoryMb', 'auto');
    const afterMax = fs.readFileSync(autoFile, 'utf8');
    t.check(
      said === 'sandbox.maxMemoryMb is auto: its default, 128 GB (131072).' &&
        !afterMax.includes('maxMemoryMb') &&
        afterMax.includes('// my machine') &&
        afterMax.includes('"cpuLimit": 50'),
      'auto for maxMemoryMb removes the line, keeps the rest and the comment, and names the default',
      said + afterMax,
    );
    await autoSet('sandbox.cpuLimit', ' AUTO ');
    t.check(!fs.readFileSync(autoFile, 'utf8').includes('cpuLimit'), 'AUTO with spaces around it works too');
    await autoSet('sandbox.memoryMb', 'auto');
    t.check(
      !/"memoryMb": 8192/.test(fs.readFileSync(autoFile, 'utf8')),
      'auto for memoryMb is stored as the value auto (which is its default)',
    );
    await t.throws(
      () => autoSet('sandbox.vGpu', 'auto'),
      'does not work for sandbox.vGpu',
      'auto for an on/off setting is refused, nothing is reset',
    );
    const projectFile = path.join(autoWork, '.sandbox-config.json');
    fs.writeFileSync(projectFile, '{ "toolchains": { "node": { "maxHeapMb": 8192 } } }\n');
    const projectSaid = await autoSet('toolchains.node.maxHeapMb', 'auto', 'project');
    t.check(
      !fs.readFileSync(projectFile, 'utf8').includes('maxHeapMb') && projectSaid.includes('your own setting applies'),
      'auto in a project file removes the line so your own setting applies',
      projectSaid,
    );

    t.section('config.example.json');
    const examplePath = path.join(t.packageRoot, 'config.example.json');
    t.equal(loadConfig(examplePath).config.defaultHarness, 'claude', 'config.example.json is valid');
    const example = _.omit(readJsonc<object>(examplePath), '$schema');
    t.check(
      _.isEqual(example, DEFAULTS),
      'config.example.json lists exactly the built-in defaults',
      'the differences are in: ' +
        Object.keys(DEFAULTS)
          .filter(
            (key) =>
              !_.isEqual(
                (example as Record<string, unknown>)[key],
                (DEFAULTS as unknown as Record<string, unknown>)[key],
              ),
          )
          .join(', '),
    );
  },
};
