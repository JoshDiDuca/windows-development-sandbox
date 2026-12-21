// What the recommendations look at: facts about this PC. Node side. The memory and graphics-card reads each start a
// program (a second or two), so they run together, never block the event loop (the page draws inside the web server),
// and are kept for a minute: the card list and the total memory do not change, only the free memory does.
import os from 'node:os';
import path from 'node:path';
import { diskUsage } from '../../../core/disk.js';
import {
  readGraphicsAdaptersAsync,
  readHostMemoryAsync,
  type GraphicsAdapter,
  type HostMemory,
} from '../../../host/life/index.js';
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
/** How long the program-read facts are kept. */
export const FACTS_KEPT_MS = 60_000;

export interface FactReaders {
  memory(storageRoot: string): Promise<HostMemory | null>;
  adapters(): Promise<readonly GraphicsAdapter[]>;
  now(): number;
}

interface Slow {
  readonly commitLimitMb: number | null;
  readonly adapters: readonly string[] | null;
}

/** The two facts that need a program: read together, kept for FACTS_KEPT_MS, shared by callers arriving meanwhile. */
export class PcFactsCache {
  private kept: { at: number; root: string; slow: Slow } | undefined;
  private pending: { root: string; promise: Promise<Slow> } | undefined;

  constructor(private readonly readers: FactReaders) {}

  async slow(storageRoot: string): Promise<Slow> {
    if (this.kept && this.kept.root === storageRoot && this.readers.now() - this.kept.at < FACTS_KEPT_MS)
      return this.kept.slow;
    if (this.pending?.root === storageRoot) return this.pending.promise;
    const promise = Promise.all([this.readers.memory(storageRoot), this.readers.adapters()]).then(
      ([memory, adapters]): Slow => ({
        commitLimitMb: memory?.commitLimitMb ?? null,
        adapters: adapters.length ? adapters.map((a) => a.name) : null,
      }),
    );
    this.pending = { root: storageRoot, promise };
    try {
      const slow = await promise;
      this.kept = { at: this.readers.now(), root: storageRoot, slow };
      return slow;
    } finally {
      if (this.pending?.promise === promise) this.pending = undefined;
    }
  }
}

const pcFactsCache = new PcFactsCache({
  memory: readHostMemoryAsync,
  adapters: readGraphicsAdaptersAsync,
  now: Date.now,
});

export async function readPcFacts(ctx: AppContext, cache: PcFactsCache = pcFactsCache): Promise<PcFacts> {
  const slow = await cache.slow(ctx.storageRoot);
  return {
    totalMb: Math.floor(os.totalmem() / 1048576),
    freeMb: Math.floor(os.freemem() / 1048576),
    commitLimitMb: slow.commitLimitMb,
    cores: os.cpus().length,
    adapters: slow.adapters,
    drives: diskUsage(ctx.storageRoot).map((d) => ({
      drive: d.drive,
      freeGb: Math.floor(d.freeBytes / GB),
      totalGb: Math.floor(d.totalBytes / GB),
    })),
    dataDrive: path.parse(path.resolve(ctx.storageRoot)).root.toUpperCase(),
    osBuild: os.release().split('.')[2] ?? os.release(),
  };
}
