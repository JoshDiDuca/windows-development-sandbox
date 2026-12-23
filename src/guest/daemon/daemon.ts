// The session daemon's polling loop: claims each valid request in run\requests and hands it to its handler.
import fs from 'node:fs';
import type { GuestRequest } from '../../core/types.js';
import { saveClaudeMem } from '../setup/claude-mem.js';
import { saveLocalState } from '../agents/local-state.js';
import { problems } from '../runtime/problems.js';
import { buildTrim } from './build-trim.js';
import { execCommand } from './exec.js';
import { sessions } from './sessions.js';
import { startBuildDisk } from './build-disk.js';
import { governor } from '../governor/index.js';
import { respond, safely } from './state.js';
import { isWin, run, testMode } from '../runtime/paths.js';
import { session } from '../runtime/session.js';
import { NativeImageQueue } from '../runtime/ngen.js';
import { useNativeImages } from '../runtime/csc.js';
import { onBlocking } from '../runtime/blocking.js';
import { withRequestSecrets } from '../runtime/secrets.js';
import { liveFolders, liveFoldersReady } from './live.js';
import { record, warn } from '../runtime/log.js';
import { errMsg } from '../../core/util/errors.js';
import { flushAccounts } from './accounts.js';
import { closeTidy } from './close-tidy.js';
import { registerWorktreeTidy } from '../hygiene/worktree-tidy.js';
import { captureLauncherEngines } from '../toolchains/engines/unreal-engines.js';
import { captureUnityEditors } from '../toolchains/engines/unity.js';

const POLL_MS = 400;
const MEM_SAVE_MS = 120000;
const LAG_CHECK_MS = 1000;
const LAG_REPORT_MS = 2000;
const MAX_NAMED = 4;
const seconds = (ms: number): string => (ms / 1000).toFixed(1) + ' s';

const sleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class Daemon {
  private lastMemSave = Date.now();

  /** Polls for requests for the rest of the sandbox's life; one failing iteration never stops it. */
  start(): void {
    // Nothing has failed yet: an earlier daemon's list is not this one's.
    problems.publish();
    this.watchLag();
    buildTrim.start();
    startBuildDisk();
    this.startNativeImages();
    registerWorktreeTidy();
    void this.loop();
  }

  /** sandbox.nativeImages: precompiles the helpers in the background once the boot is ready (guest/runtime/ngen.ts). */
  private startNativeImages(): void {
    if (!isWin || testMode || session.nativeImages === false) return;
    const queue = new NativeImageQueue();
    useNativeImages(queue);
    queue.start().catch((e) => warn('native images: ' + errMsg(e)));
  }

  /** One tick at a time: a slow scan delays the next one, never overlaps it. */
  private async loop(): Promise<void> {
    for (;;) {
      try {
        await this.tick();
      } catch (e) {
        warn('daemon loop: ' + errMsg(e));
      }
      await sleep(POLL_MS);
    }
  }

  /** Names a stall: when this loop is blocked for seconds, the log says so (file only). */
  private watchLag(): void {
    let expected = Date.now() + LAG_CHECK_MS;
    let cpu = process.cpuUsage();
    const named: string[] = [];
    onBlocking((what, from, to) => {
      if (named.length < MAX_NAMED) named.push(what + ' ' + seconds(to - from));
    });
    setInterval(() => {
      const late = Date.now() - expected;
      expected = Date.now() + LAG_CHECK_MS;
      const used = process.cpuUsage(cpu);
      cpu = process.cpuUsage();
      // Little CPU against much wall time: the loop waited (CreateProcess, a share); much: it was our own work.
      if (late > LAG_REPORT_MS)
        record(
          'daemon: the event loop was blocked for ' +
            seconds(late) +
            ' (' +
            (named.join(', ') || 'unnamed work') +
            '; CPU ' +
            seconds((used.user + used.system) / 1000) +
            ')',
        );
      named.length = 0;
    }, LAG_CHECK_MS).unref();
  }

  private async tick(): Promise<void> {
    const { valid, invalid } = await run.scanRequestsAsync();
    // Anything in requests/ that is not a valid request (wrong kind, bad id, junk) is deleted unread.
    for (const file of invalid) {
      try {
        await fs.promises.rm(file, { recursive: true, force: true });
      } catch (e) {
        warn('removing an invalid request failed: ' + errMsg(e));
      }
    }
    for (const req of valid) {
      try {
        await fs.promises.rm(run.requestFile(req.id), { force: true });
      } catch (e) {
        warn('claiming a request failed: ' + errMsg(e));
      }
      if (await run.readSessionAsync(req.id)) continue;
      // Not awaited: starting a session or running a command must not hold up other requests.
      void Promise.resolve(this.handle(withRequestSecrets(req))).catch((e: unknown) =>
        respond(req.id, { ok: false, message: errMsg(e) }),
      );
    }
    // Live folders (signed host requests in run\live): claimed here, handled one after another.
    // (after the daemon's start-up read the recorded mappings; requests wait in run\live until then)
    if (liveFoldersReady()) safely('live folders', () => liveFolders.tick());
    if (Date.now() - this.lastMemSave > MEM_SAVE_MS) {
      this.lastMemSave = Date.now();
      safely('claude-mem save', saveClaudeMem);
      safely('agent databases save', saveLocalState);
      void flushAccounts();
      // Engines the Epic Games Launcher installed on the data disk since: kept for the next sandbox.
      void captureLauncherEngines().catch((e: unknown) => warn('Unreal launcher save: ' + errMsg(e)));
      void captureUnityEditors().catch((e: unknown) => warn('Unity editors: ' + errMsg(e)));
    }
  }

  private handle(req: GuestRequest): Promise<void> | void {
    switch (req.kind) {
      case 'session':
        return sessions.start(req);
      case 'project':
        return sessions.prepare(req);
      case 'exec':
        return execCommand(req);
      case 'restart':
        return sessions.restart(req);
      case 'close':
        return sessions.close(req);
      case 'pressure':
        // No response: the host repeats it every few seconds while its memory stays low.
        return governor.hostPressure(req.seconds, req.reason, req.level ?? 'slow', req.diskQueue);
      case 'tidy':
        return closeTidy.runAll(req.budgetMs).then(() => respond(req.id, { ok: true, message: 'tidied' }));
      case 'claude-logins':
        return respond(req.id, { ok: false, message: 'not supported yet' });
      case 'ping':
        return respond(req.id, { ok: true, message: 'pong (' + sessions.count + ' session(s) running)' });
    }
  }
}
