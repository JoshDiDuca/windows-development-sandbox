// Recommended settings: the rules on fixture PCs, the guard against loosening a protection, and the backup that is
// made before your settings file is changed.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, mergeConfig } from '../core/config/index.js';
import type { Config } from '../core/types.js';
import { ConfigFile } from '../app/features/settings/settings-file.js';
import type { PcFacts } from '../app/features/settings/recommend-facts.js';
import { RULES, recommend } from '../app/features/settings/recommend-rules.js';
import { loosening } from '../app/features/settings/settings-share.js';
import type { Suite } from './support/suite.js';

const GB = 1024;
const configWith = (override: unknown): Config => mergeConfig(DEFAULTS, override) as Config;

const OWNER: PcFacts = {
  totalMb: 63170,
  freeMb: 49152,
  commitLimitMb: 71 * GB,
  cores: 24,
  adapters: ['NVIDIA GeForce RTX 4080 SUPER'],
  drives: [
    { drive: 'C:\\', freeGb: 120, totalGb: 930 },
    { drive: 'F:\\', freeGb: 1434, totalGb: 3600 },
  ],
  dataDrive: 'F:\\',
  osBuild: '22631',
};
const LAPTOP: PcFacts = {
  totalMb: 16 * GB,
  freeMb: 9 * GB,
  commitLimitMb: 20 * GB,
  cores: 8,
  adapters: ['Intel(R) UHD Graphics'],
  drives: [{ drive: 'C:\\', freeGb: 200, totalGb: 476 }],
  dataDrive: 'C:\\',
  osBuild: '22631',
};
const FIXTURES = [OWNER, LAPTOP];

const ids = (config: Config, facts: PcFacts): string[] => recommend(config, facts).map((r) => r.rule);

export const recommendSuite: Suite = {
  name: 'recommend',
  title: 'recommended settings: the rules, the guard, the backup',
  run: async (t) => {
    t.section('the rules on fixture PCs');
    t.equal(
      ids(configWith({ sandbox: { vGpu: true, maxMemoryMb: 43008 } }), OWNER),
      ['max-memory-default'],
      "the owner's PC with the 1.38.0 workaround gets exactly the advice to put maxMemoryMb back",
    );
    const laptop = recommend(configWith({ sandbox: { memoryMb: 14 * GB, pageFileMb: 0 } }), LAPTOP);
    t.check(
      laptop.map((r) => r.rule).join() === 'memory-auto,pagefile-auto' &&
        laptop[0].reason.includes('every launch lowers it'),
      'a 16 GB laptop with a fixed 14 GB and no paging file is told to use auto for both',
      JSON.stringify(laptop),
    );
    for (const facts of FIXTURES)
      t.equal(ids(configWith({}), facts), [], 'the defaults get no recommendation on ' + facts.totalMb + ' MB');
    const noGpu = { ...OWNER, adapters: ['Microsoft Basic Display Adapter'] };
    t.equal(
      ids(configWith({ sandbox: { vGpu: true } }), noGpu),
      ['vgpu-off-no-gpu'],
      'vGPU with no real graphics card',
    );
    t.equal(
      ids(configWith({ sandbox: { vGpu: true } }), { ...OWNER, adapters: null }),
      [],
      'vGPU is left alone when the adapters could not be read',
    );
    t.equal(
      ids(configWith({ github: { usePcLogin: false } }), OWNER),
      [],
      'a setting that was declined is never recommended',
    );
    const crowded = {
      ...LAPTOP,
      drives: [
        { drive: 'C:\\', freeGb: 18, totalGb: 476 },
        { drive: 'D:\\', freeGb: 500, totalGb: 1000 },
      ],
    };
    const advice = recommend(configWith({}), crowded);
    t.check(
      advice.length === 1 && advice[0].rule === 'data-drive-room' && advice[0].key === null,
      'a nearly full data drive with room elsewhere is advice only: no setting changes',
      JSON.stringify(advice),
    );

    t.section('never loosens a protection');
    // Every rule's recommendation, fed through the import guard, must not loosen anything.
    const everything = configWith({
      sandbox: {
        vGpu: true,
        memoryMb: 8192,
        maxMemoryMb: 8192,
        pageFileMb: 0,
        agentMemoryHeadroomMb: 'none',
        pressureResponse: false,
        reserveHostMb: 1024,
      },
      toolchains: { rust: { targetDir: 'shared' } },
    });
    for (const facts of [...FIXTURES, noGpu, crowded]) {
      const recs = recommend(everything, facts);
      const loosened = recs.filter(
        (r) =>
          r.key !== null &&
          loosening(
            {
              changes: [{ key: r.key.split('.'), value: r.to }],
              lines: [{ key: r.key.split('.'), from: undefined, to: r.to }],
              skipped: [],
              problems: [],
            },
            everything,
          ).length > 0,
      );
      t.equal(loosened, [], 'no recommendation loosens a protection (' + recs.length + ' of ' + RULES.length + ')');
    }

    t.section('the backup before a write');
    const file = t.at('recommend', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = '{\n  // my machine\n  "sandbox": { "maxMemoryMb": 43008, "pageFileMb": 0 }\n}\n';
    fs.writeFileSync(file, original);
    const config = new ConfigFile('user', file);
    const done = config.setManyWithBackup([
      { key: ['sandbox', 'maxMemoryMb'], value: undefined },
      { key: ['sandbox', 'pageFileMb'], value: 'auto' },
    ]);
    const saved = fs.readFileSync(file, 'utf8');
    t.check(
      done.outcome === 'saved' &&
        done.backup !== null &&
        fs.readFileSync(done.backup, 'utf8') === original &&
        !saved.includes('maxMemoryMb') &&
        saved.includes('// my machine'),
      'both changes are written with the comment kept, and the backup is the old file byte for byte',
      JSON.stringify(done) + saved,
    );
    const before = fs.readdirSync(path.dirname(file)).length;
    const bad = config.setManyWithBackup([{ key: ['sandbox', 'maxMemoryMb'], value: 'lots' }]);
    t.check(
      typeof bad.outcome === 'object' &&
        bad.backup === null &&
        fs.readFileSync(file, 'utf8') === saved &&
        fs.readdirSync(path.dirname(file)).length === before,
      'a change that makes the file invalid writes nothing and leaves no backup',
    );
    const same = config.setManyWithBackup([{ key: ['sandbox', 'pageFileMb'], value: 'auto' }]);
    t.check(same.outcome === 'unchanged' && same.backup === null, 'no change, no backup');
    fs.writeFileSync(file + '.bak-1.38', 'the owner kept this');
    for (let n = 0; n < 7; n++)
      config.setManyWithBackup([{ key: ['sandbox', 'maxMemoryMb'], value: 40000 + n * 1024 }]);
    const names = fs.readdirSync(path.dirname(file));
    t.check(
      names.filter((n) => /\.bak-\d{8}-\d{6}/.test(n)).length === 5 && names.includes('config.json.bak-1.38'),
      'seven saves keep five backups, and a backup with another name is never touched',
      names.join(),
    );
  },
};
