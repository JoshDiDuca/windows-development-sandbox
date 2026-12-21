// How a value reads where "auto" is involved: a setting that is not set shows what its default is, and the memory
// setting shows about how much it comes to on this PC now. Reads only os.totalmem / os.freemem (no program is
// started: the menu's lists call this on every redraw).
import os from 'node:os';
import _ from 'lodash';
import type { Config } from '../../../core/types.js';
import { decideMemory, vgpuCappedMb } from '../../../host/launch/index.js';
import type { Setting } from './settings-rows.js';
import { autoMeaning } from '../../kernel/index.js';

/** This PC's memory now, in MB. */
export interface MemoryNow {
  readonly totalMb: number;
  readonly freeMb: number;
}

export function memoryNow(): MemoryNow {
  return { totalMb: Math.floor(os.totalmem() / 1048576), freeMb: Math.floor(os.freemem() / 1048576) };
}

/** "128 GB", "1.5 GB", "512 MB" for a size in MB (settings whose name ends in Mb); other numbers as they are. */
export function sizeText(key: readonly string[], value: number): string {
  if (!/Mb$/.test(key[key.length - 1] ?? '')) return String(value);
  if (value < 1024) return value + ' MB';
  const gb = value / 1024;
  return (Number.isInteger(gb) ? String(gb) : gb.toFixed(1)) + ' GB';
}

/**
 * How a setting's value reads when auto is involved, or undefined to show the value as usual:
 * - not set and typing auto puts the default back: "auto (default: 128 GB)"
 * - sandbox.memoryMb "auto": "auto (about 42 GB on this PC now)"
 */
export function autoText(s: Setting, value: unknown, set: boolean, config: Config, mem: MemoryNow): string | undefined {
  const id = s.key.join('.');
  if (id === 'sandbox.memoryMb' && value === 'auto') {
    const decided = decideMemory(config.sandbox, mem.freeMb, mem.totalMb, null, null).mb;
    const mb = config.sandbox.vGpu ? vgpuCappedMb(decided, mem.freeMb) : decided;
    return 'auto (about ' + sizeText(s.key, mb) + ' on this PC now)';
  }
  if (!set && autoMeaning(s.node) === 'default') {
    const dflt = _.get(config, s.key) as unknown;
    return typeof dflt === 'number' ? 'auto (default: ' + sizeText(s.key, dflt) + ')' : undefined;
  }
  return undefined;
}
