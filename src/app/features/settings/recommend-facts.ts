// What the recommendations look at: facts about this PC. Node side. readHostMemory and readGraphicsAdapters start a
// program (a second or two each), so this is only read inside the operation, never while a list draws.
import os from 'node:os';
import path from 'node:path';
import { diskUsage } from '../../../core/disk.js';
import { readGraphicsAdapters, readHostMemory } from '../../../host/life/index.js';
import type { AppContext } from '../../context.js';

export interface PcDrive {
  readonly drive: string;
  readonly freeGb: number;
  readonly totalGb: number;
}

export interface PcFacts {
  readonly totalMb: number;
  readonly freeMb: number;
  /** null: could not be read. */
  readonly commitLimitMb: number | null;
  readonly cores: number;
  /** Graphics adapter names; null: could not be read. */
  readonly adapters: readonly string[] | null;
  /** Fixed drives. */
  readonly drives: readonly PcDrive[];
  /** The drive the data folder is on ("C:\\"). */
  readonly dataDrive: string;
  /** Windows build number ("22631"). */
  readonly osBuild: string;
}

const GB = 1024 ** 3;

export function readPcFacts(ctx: AppContext): PcFacts {
  const memory = readHostMemory(ctx.storageRoot);
  const adapters = readGraphicsAdapters();
  return {
    totalMb: Math.floor(os.totalmem() / 1048576),
    freeMb: Math.floor(os.freemem() / 1048576),
    commitLimitMb: memory?.commitLimitMb ?? null,
    cores: os.cpus().length,
    adapters: adapters.length ? adapters.map((a) => a.name) : null,
    drives: diskUsage(ctx.storageRoot).map((d) => ({
      drive: d.drive,
      freeGb: Math.floor(d.freeBytes / GB),
      totalGb: Math.floor(d.totalBytes / GB),
    })),
    dataDrive: path.parse(path.resolve(ctx.storageRoot)).root.toUpperCase(),
    osBuild: os.release().split('.')[2] ?? os.release(),
  };
}
