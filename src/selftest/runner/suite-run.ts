// Runs one suite in this process: its time limit, its counts, and an end to its work when the limit stops it.
import { errMsg, sleep } from '../../core/util/index.js';
import type { Fixtures } from '../support/fixtures.js';
import type { RunningHarness } from '../support/harness.js';
import type { Suite } from '../support/suite.js';

export interface SuiteRun {
  readonly checks: number;
  readonly failed: number;
  readonly seconds: number;
}

const LIMIT_MS = 120000;
/** How long a stopped suite's work may take to end (it ends at its next check) before the next suite starts. */
const WIND_DOWN_MS = 10000;

/**
 * Runs the suite and reports an error it ends with, or the limit it ran into, as one failed check. After the limit its
 * harness is closed: its work can no longer report failures of its own (a removed temp folder) or start more, and the
 * next suite waits a moment for it, as both share this process.
 */
export async function runSuiteWork(suite: Suite, t: RunningHarness, f: Fixtures): Promise<SuiteRun> {
  const before = { checks: t.checks(), failed: t.failures() };
  const started = Date.now();
  const limitMs = suite.timeoutMs ?? LIMIT_MS;
  const own = t.forSuite();
  const work = (async () => suite.run(own.t, f))();
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<'limit'>((resolve) => {
    timer = setTimeout(() => resolve('limit'), limitMs);
  });
  const failure = (detail: string): void =>
    t.check(false, 'suite "' + suite.name + '" stopped with an unexpected error', detail);
  try {
    if ((await Promise.race([work, limit])) === 'limit') {
      own.stop();
      failure('suite "' + suite.name + '" did not finish within ' + Math.round(limitMs / 1000) + ' s');
      // However it ends now, the limit above is the reason.
      await Promise.race([work.catch(() => undefined), sleep(WIND_DOWN_MS)]);
    }
  } catch (e) {
    failure(errMsg(e) + (e instanceof Error && e.stack ? '\n' + e.stack : ''));
  } finally {
    clearTimeout(timer);
  }
  return {
    checks: t.checks() - before.checks,
    failed: t.failures() - before.failed,
    seconds: (Date.now() - started) / 1000,
  };
}
