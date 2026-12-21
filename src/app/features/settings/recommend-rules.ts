// The rules behind "Recommended settings": each looks at your settings and the facts about this PC and may recommend
// one change, with a plain reason. Pure (no program is started, no file read): tests feed it fixture PCs.
//
// Never recommended, so nobody adds them:
// - sandbox.vGpu on, even with a graphics card (it widens the attack surface; you turn it on per project).
// - Defender exclusions, Dev Drive, github.usePcLogin (declined: docs/design/held-back-2026-12.md F12j).
// - Anything that loosens a protection (see recommend()), any NEVER_LOOSER key towards looser, network, clipboard,
//   sharing, remote access, mappings, pcInstalls, accounts, secrets, storage.root (moved only by the storage flow).
// - sandbox.cpuLimit, sandbox.maxMemoryPercent, toolchain choices (taste, no evidence).
import _ from 'lodash';
import { DEFAULTS } from '../../../core/config/index.js';
import type { Config } from '../../../core/types.js';
import { decideMemory, residentCapMb } from '../../../host/launch/index.js';
import { VIRTUAL_ADAPTER } from '../../../shared/native-tools.js';
import type { PcFacts } from './recommend-facts.js';
import { loosening } from './settings-share.js';
import { sizeText } from './auto-values.js';

export interface Recommendation {
  /** The rule's id ('memory-auto'). */
  readonly rule: string;
  /** The setting to change; null: advice only (nothing in the file changes). */
  readonly key: string | null;
  readonly current: unknown;
  /** The new value; undefined = put the default back (the key is removed from the file). */
  readonly to: unknown;
  /** One plain sentence. */
  readonly reason: string;
}

export interface Rule {
  readonly id: string;
  readonly key: string | null;
  check(config: Config, facts: PcFacts): Recommendation | null;
}

const gb = (mb: number): string => sizeText(['x', 'xMb'], mb);
const defaultOf = (key: string): unknown => _.get(DEFAULTS, key);

export const RULES: readonly Rule[] = [
  {
    // Evidence: src/host/launch/wsb-file.ts residentCapMb / cappedMemoryMb, start-retry.ts vgpuCappedMb,
    // docs/design/fix-vgpu-memory-cap-2026-12.md (a fixed 45056 MB was refused at start).
    id: 'memory-auto',
    key: 'sandbox.memoryMb',
    check: (config: Config, facts: PcFacts): Recommendation | null => {
      const asked = config.sandbox.memoryMb;
      if (typeof asked !== 'number') return null;
      const cap = residentCapMb(config.sandbox, facts.totalMb);
      // A size you chose that fits this PC is a choice, not a problem; only one it cannot keep (or a fixed size with
      // vGPU, where a start can be refused) is worth a recommendation.
      if (asked <= cap && !config.sandbox.vGpu) return null;
      return {
        rule: 'memory-auto',
        key: 'sandbox.memoryMb',
        current: asked,
        to: 'auto',
        reason:
          asked > cap
            ? 'You ask for ' +
              gb(asked) +
              '; this PC can keep ' +
              gb(cap) +
              ' in RAM for the sandbox, so every launch lowers it. auto sizes it from this PC.'
            : 'With vGPU a fixed size can be refused at start. auto follows the memory free at launch, so the sandbox starts.',
      };
    },
  },
  {
    // Evidence: docs/design/fix-vgpu-memory-cap-2026-12.md "Workaround in place (revert once fixed)", CHANGELOG 1.38.1,
    // src/host/launch/start-retry.ts (a refused start is retried smaller).
    id: 'max-memory-default',
    key: 'sandbox.maxMemoryMb',
    check: (config: Config, facts: PcFacts): Recommendation | null => {
      const dflt = defaultOf('sandbox.maxMemoryMb') as number;
      if (!config.sandbox.vGpu || config.sandbox.maxMemoryMb >= dflt) return null;
      const now = decideMemory(config.sandbox, facts.freeMb, facts.totalMb, null, facts.commitLimitMb);
      if (now.limitedBy !== 'max') return null;
      const later = decideMemory(
        { ...config.sandbox, maxMemoryMb: dflt },
        facts.freeMb,
        facts.totalMb,
        null,
        facts.commitLimitMb,
      );
      const lost = later.withoutCommitMb - now.withoutCommitMb;
      return {
        rule: 'max-memory-default',
        key: 'sandbox.maxMemoryMb',
        current: config.sandbox.maxMemoryMb,
        to: undefined,
        reason:
          'This was the workaround for 1.38.0, when vGPU sandboxes would not start. Since 1.38.1 the size follows the memory free at launch and a refused start is retried smaller, so the limit only costs you ' +
          gb(Math.max(0, lost)) +
          '.',
      };
    },
  },
  {
    // Evidence: src/core/schema/sandbox.ts pageFileMb, docs/troubleshooting.md "Paging file that grows".
    id: 'pagefile-auto',
    key: 'sandbox.pageFileMb',
    check: (config: Config, facts: PcFacts): Recommendation | null => {
      const size = config.sandbox.pageFileMb;
      if (typeof size !== 'number') return null;
      const ram = decideMemory(config.sandbox, facts.freeMb, facts.totalMb, null, facts.commitLimitMb).mb;
      if (size > 0 && size >= ram) return null;
      return {
        rule: 'pagefile-auto',
        key: 'sandbox.pageFileMb',
        current: size,
        to: 'auto',
        reason:
          size === 0
            ? "Windows' own paging file is about 1 GB, so big builds run out of memory. auto makes a fixed one up to the sandbox's RAM."
            : "auto sizes it to the sandbox's RAM within the free space of C:.",
      };
    },
  },
  {
    // Evidence: src/core/schema/sandbox.ts agentMemoryHeadroomMb, docs/design/memory-gate.md.
    id: 'headroom-auto',
    key: 'sandbox.agentMemoryHeadroomMb',
    check: (config: Config): Recommendation | null =>
      config.sandbox.agentMemoryHeadroomMb === 'none'
        ? {
            rule: 'headroom-auto',
            key: 'sandbox.agentMemoryHeadroomMb',
            current: 'none',
            to: 'auto',
            reason:
              'With no backstop, a build that takes the last memory makes Windows inside the sandbox fail instead of the build.',
          }
        : null,
  },
  {
    // Evidence: docs/troubleshooting.md protections table (pressure response is on by default).
    id: 'pressure-on',
    key: 'sandbox.pressureResponse',
    check: (config: Config): Recommendation | null =>
      config.sandbox.pressureResponse === false
        ? {
            rule: 'pressure-on',
            key: 'sandbox.pressureResponse',
            current: false,
            to: undefined,
            reason: 'Builds then slow down when memory runs low instead of the sandbox failing. Nothing is stopped.',
          }
        : null,
  },
  {
    // Evidence: docs/troubleshooting.md "Memory sizing", wsb-file.ts residentCapMb comment.
    id: 'reserve-default',
    key: 'sandbox.reserveHostMb',
    check: (config: Config): Recommendation | null =>
      config.sandbox.reserveHostMb < (defaultOf('sandbox.reserveHostMb') as number)
        ? {
            rule: 'reserve-default',
            key: 'sandbox.reserveHostMb',
            current: config.sandbox.reserveHostMb,
            to: undefined,
            reason:
              'Your PC keeps only ' +
              gb(config.sandbox.reserveHostMb) +
              ' for itself while a sandbox runs (the default is ' +
              gb(defaultOf('sandbox.reserveHostMb') as number) +
              '); with less it can freeze under a big build.',
          }
        : null,
  },
  {
    // Evidence: src/core/schema/sandbox.ts vGpu (attack surface), docs/troubleshooting.md "vGPU".
    id: 'vgpu-off-no-gpu',
    key: 'sandbox.vGpu',
    check: (config: Config, facts: PcFacts): Recommendation | null => {
      if (!config.sandbox.vGpu || facts.adapters === null) return null;
      if (!facts.adapters.every((name) => VIRTUAL_ADAPTER.test(name))) return null;
      return {
        rule: 'vgpu-off-no-gpu',
        key: 'sandbox.vGpu',
        current: true,
        to: undefined,
        reason: 'This PC has no graphics card the sandbox can use, so vGPU only widens what the sandbox can reach.',
      };
    },
  },
  {
    // Evidence: docs/troubleshooting.md (Rust builds go to the sandbox's own disk), src/core/schema/toolchains.ts.
    id: 'rust-target-auto',
    key: 'toolchains.rust.targetDir',
    check: (config: Config): Recommendation | null => {
      const dir = config.toolchains.rust.targetDir;
      if (dir !== 'shared' && dir !== 'separate') return null;
      return {
        rule: 'rust-target-auto',
        key: 'toolchains.rust.targetDir',
        current: dir,
        to: undefined,
        reason:
          "Rust builds then write through the mapped folder, which is slow and has stalled under load; auto builds on the sandbox's own disk.",
      };
    },
  },
  {
    // Evidence: src/host/storage/move.ts (a move needs room), docs/configuration.md "Moving later". The 30 GB is
    // the build disk's minimum free space (docs/design/build-disk-2026-12.md).
    id: 'data-drive-room',
    key: null,
    check: (_config: Config, facts: PcFacts): Recommendation | null => {
      const mine = facts.drives.find((d) => d.drive.toUpperCase() === facts.dataDrive.toUpperCase());
      if (!mine || mine.freeGb >= 30) return null;
      const other = [...facts.drives]
        .filter((d) => d !== mine && d.freeGb >= 100)
        .sort((a, b) => b.freeGb - a.freeGb)[0];
      if (!other) return null;
      const free = (d: { freeGb: number }): string =>
        d.freeGb >= 1024 ? (d.freeGb / 1024).toFixed(1) + ' TB' : d.freeGb + ' GB';
      return {
        rule: 'data-drive-room',
        key: null,
        current: mine.drive.slice(0, 2) + ' ' + free(mine) + ' free',
        to: undefined,
        reason:
          'Your data folder is on ' +
          mine.drive.slice(0, 2) +
          ' with ' +
          free(mine) +
          ' free; ' +
          other.drive.slice(0, 2) +
          ' has ' +
          free(other) +
          '. Moving the data folder there (Maintenance > Storage) keeps tool installs from filling ' +
          mine.drive.slice(0, 2) +
          '.',
      };
    },
  },
];

/** Does applying this recommendation loosen a protection (the guard)? */
function loosens(rec: Recommendation, config: Config): boolean {
  if (rec.key === null) return false;
  const key = rec.key.split('.');
  const value = rec.to === undefined ? _.get(DEFAULTS, key) : rec.to;
  const from = _.get(config, key) as unknown;
  const plan = {
    changes: [{ key, value }],
    lines: [{ key, from, to: value }],
    skipped: [],
    problems: [],
  };
  return loosening(plan, config).length > 0;
}

/** Every rule that fires, in order, minus any that would loosen a protection. */
export function recommend(config: Config, facts: PcFacts): Recommendation[] {
  return RULES.flatMap((rule) => {
    const rec = rule.check(config, facts);
    return rec && !loosens(rec, config) ? [rec] : [];
  });
}
