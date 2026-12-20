// What a test file exports: a named group of checks that index.ts runs in order.
import type { Fixtures } from './fixtures.js';
import type { Harness } from './harness.js';

export interface Suite {
  /** Short name used to run just this suite: `sandbox self-test <name>`. */
  name: string;
  /** One line: what area this suite covers (shown by `self-test --list` style output and in failures). */
  title: string;
  run: (t: Harness, f: Fixtures) => void | Promise<void>;
  /** Starts real processes (the daemon, ptyhost, csc, git): skipped where Windows cannot run them. */
  live?: boolean;
  /** A suite that takes longer than this is reported as a failure and the run continues. Default 2 minutes. */
  timeoutMs?: number;
  /** Where the runner puts it: `live` (real processes) and `timing` (real timers) run one at a time; none = pool. */
  lane?: 'live' | 'timing';
  /** `--affected`: changed paths that are not TypeScript this suite reaches (a path prefix, or a `*` / `**` glob). */
  covers?: readonly string[];
  /** `--affected`: source entries (src/guest/entries/daemon.ts, src/bin/sandbox.ts) of the bundles it runs. */
  runsEntries?: readonly string[];
}
