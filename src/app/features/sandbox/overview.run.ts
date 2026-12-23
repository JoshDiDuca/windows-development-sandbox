// Where the overview's extra facts come from: the sandbox's last heartbeat and its problem list (the guest's words,
// read through the schemas and printed through safeText), and what this PC remembers: a newer version, a freeze, the
// last health check. Cheap reads only, because an open page asks every few seconds: nothing is checked or downloaded
// here.
import path from 'node:path';
import { userDir } from '../../../core/config/index.js';
import { BEAT_STALE_MS, lastBeatAge, readFreezes, readHeartbeat, readOpenProblems } from '../../../host/life/index.js';
import { UpdateService } from '../../../cli/services/index.js';
import type { AppContext } from '../../context.js';
import { readLastHealth } from '../health/index.js';
import type { SandboxStatus } from './sandbox.def.js';

/** A freeze this long ago is still news. */
const FREEZE_NEWS_MS = 24 * 60 * 60 * 1000;

/** How full the sandbox is, or nothing when its daemon has not beaten lately. */
function loadOf(dataPath: string, startedAt: number | null): SandboxStatus['load'] {
  const age = lastBeatAge(dataPath, startedAt);
  if (age === null || age >= BEAT_STALE_MS) return undefined;
  const beat = readHeartbeat(dataPath);
  return beat ? { memoryPercent: Math.round(100 - beat.ramFreePct), cpuPercent: beat.cpuPct ?? null } : undefined;
}

/** The newest freeze of this data folder's sandboxes, if it is still news. */
function freezeNews(storageRoot: string, dataPath: string, nowMs: number): SandboxStatus['frozen'] {
  const last = readFreezes(storageRoot, path.basename(dataPath)).at(-1);
  return last && nowMs - Date.parse(last.at) < FREEZE_NEWS_MS ? { at: last.at } : undefined;
}

function healthNews(storageRoot: string): SandboxStatus['health'] {
  const last = readLastHealth(storageRoot);
  return last?.summary.needsYou ? { needsYou: last.summary.needsYou, at: last.at } : undefined;
}

/**
 * The extra facts for this user. Another user's sandbox shows its load and problems, never what their PC remembers.
 */
export function overviewFacts(
  ctx: AppContext,
  state: Pick<SandboxStatus['sandbox'], 'running' | 'startedAt'>,
): Pick<SandboxStatus, 'load' | 'problems' | 'newVersion' | 'frozen' | 'health' | 'defaultAgent'> {
  const load = state.running ? loadOf(ctx.dataPath, state.startedAt) : undefined;
  const problems = state.running ? readOpenProblems(ctx.dataPath) : [];
  const inSandbox = { ...(load ? { load } : {}), ...(problems.length ? { problems } : {}) };
  if (ctx.borrowed) return inSandbox;
  const newVersion = UpdateService.forPackage(ctx.packageRoot, undefined, { userDir: userDir() }).lastFound();
  const frozen = freezeNews(ctx.storageRoot, ctx.dataPath, Date.now());
  const health = healthNews(ctx.storageRoot);
  return {
    ...inSandbox,
    ...(newVersion ? { newVersion } : {}),
    ...(frozen ? { frozen } : {}),
    ...(health ? { health } : {}),
    defaultAgent: ctx.loaded.config.defaultHarness,
  };
}
