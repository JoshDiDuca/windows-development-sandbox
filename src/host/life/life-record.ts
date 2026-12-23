// Why the last sandbox stopped, when nobody stopped it. The background watcher writes a host-only "life" record (when
// the sandbox started, when it was last seen running, how it ended) and keeps this PC awake while it runs
// (sandbox.keepAwake). When the PC restarts, sleeps or crashes, the watcher stops too and the record has no end: the
// next launch reads Windows' System log from that moment on and says what happened, and what keeps it from happening.
import { z } from 'zod';
import { JsonFile } from '../../shared/io/index.js';
import { hostStateFile } from '../storage/index.js';
import { causeSince, IsoSchema, STOP_KINDS, type StopCause } from './stop-events.js';
import { stopWarning } from './stop-warning.js';
import { saveCrashReport } from './crash-report.js';

const LifeSchema = z.object({
  started: IsoSchema,
  /** The launch this record belongs to (absent in records of older versions). */
  launchId: z.string().max(128).optional(),
  /** Its virtual machine, once this PC showed which one it is (sandbox-vm.ts). */
  vmId: z.string().max(36).optional(),
  lastSeen: IsoSchema,
  keepAwake: z.boolean(),
  ended: z
    .object({
      at: IsoSchema,
      cause: z
        .object({
          kind: z.enum(STOP_KINDS),
          at: IsoSchema,
          text: z.string().max(400),
        })
        .nullable(),
      report: z.string().max(1000).optional(),
      /** Seconds between the sandbox's last heartbeat and the moment the watcher saw it gone. */
      heartbeatAgeS: z.number().int().min(0).max(100000000).optional(),
      /** Why a harmless end happened (cause is null then): "closed on this PC ...". */
      closed: z.string().max(400).optional(),
      /** The VM crash dump kept for this end, when there was one. */
      dump: z.string().max(1000).optional(),
    })
    .optional(),
  reported: z.boolean().optional(),
});
export type Life = z.output<typeof LifeSchema>;

/** What the watcher saw at the moment the sandbox's programs were gone. */
export interface EndExtra {
  readonly heartbeatAgeS?: number;
  readonly closed?: string;
  readonly dump?: string;
}

/** <storage>\sync\<data>-life.json: how the running (or last) sandbox lived and ended. */
export class LifeRecord {
  private readonly file: JsonFile<Life>;

  constructor(
    private readonly storageRoot: string,
    private readonly dataPath: string,
  ) {
    this.file = new JsonFile(LifeSchema, hostStateFile(storageRoot, dataPath, '-life.json'));
  }

  read(): Life | null {
    return this.file.read();
  }

  /** At launch: a fresh record (the previous one has been reported by then). */
  start(keepAwake: boolean, now = new Date(), launchId?: string): void {
    this.file.write({
      started: now.toISOString(),
      ...(launchId ? { launchId } : {}),
      lastSeen: now.toISOString(),
      keepAwake,
    });
  }

  /** The record while it is still this launch's (any launch when none is given) and has no end. */
  private open(launchId: string | undefined): Life | null {
    const life = this.read();
    return life && !life.ended && (launchId === undefined || (life.launchId ?? '') === launchId) ? life : null;
  }

  /** Every minute while the sandbox runs. */
  beat(now = new Date(), launchId?: string): void {
    const life = this.open(launchId);
    if (life) this.file.write({ ...life, lastSeen: now.toISOString() });
  }

  /** Which virtual machine the sandbox is, or null when that is not proven after all. */
  vm(vmId: string | null, launchId?: string): void {
    const life = this.open(launchId);
    if (life) this.file.write({ ...life, vmId: vmId ?? undefined });
  }

  /**
   * The watcher saw the sandbox close while this PC kept running: closed by you (no cause), or by sleep / low memory.
   */
  end(
    cause: StopCause | null,
    now = new Date(),
    report: string | null = null,
    extra: EndExtra = {},
    launchId?: string,
  ): void {
    const life = this.open(launchId);
    if (life)
      this.file.write({
        ...life,
        ended: {
          at: now.toISOString(),
          cause,
          ...(report ? { report } : {}),
          ...(extra.heartbeatAgeS !== undefined ? { heartbeatAgeS: extra.heartbeatAgeS } : {}),
          ...(extra.closed ? { closed: extra.closed } : {}),
          ...(extra.dump ? { dump: extra.dump } : {}),
        },
      });
  }

  /**
   * At launch: one warning when the last sandbox ended without anyone closing it (the PC restarted, crashed, slept or
   * ran out of memory), then never again for that run. `watcherAlive` = its watcher is still running (then it did not
   * end).
   */
  lastStopWarning(watcherAlive: boolean, find?: (since: string) => StopCause | null): string | null {
    const life = this.read();
    if (!life || life.reported || watcherAlive) return null;
    this.file.write({ ...life, reported: true });
    // The watcher writes the report when it sees the end; when this PC itself went down, it is written now.
    const report = (): string | null =>
      life.ended?.report ??
      (find ? null : saveCrashReport(this.storageRoot, this.dataPath, life.lastSeen, null, life.launchId, life.vmId));
    return stopWarning(life, find ?? ((since) => causeSince(since, this.storageRoot, life.vmId)), report);
  }
}
