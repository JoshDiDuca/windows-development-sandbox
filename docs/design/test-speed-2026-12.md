# Test speed: fewer agents waiting on `npm test` (plan, 2026-12-20, master d375d82, v1.36.0)

Planner: Opus. No product code here. Two Sonnet packages: `test/runner` (can start now) and `test/suites` (starts
after the branches named in section 6 merge). Worktrees: `C:\Projects\AgentProjects\windows-sandbox\.worktrees\<slug>`,
removed after merge (`git worktree remove`, check that the folder is gone, delete the branch).

Owner's request: "Lots of agents waiting on test results, can you easily reduce this down so that we dont have agents
constantly waiting on tests? Are we writing too many tests? Can it be reduced down and also prevented in the future? We
should only be testing critical, important or messy code".

## 1. What was measured (this sandbox, 32 cores, 42 GB)

| Measurement | Result |
| --- | --- |
| Profile basis | The existing `dist` (built before master moved to d375d82). Line numbers were re-checked on d375d82. |
| Live suites not in the old logs | vm-crash 11.0 s, clipboard-live 3.3 s, live-git 1.7 s, live-network 7.4 s (1 check failed on this stale `dist`; not investigated) |
| Full run, old logs (`wsbx-wt\test.log`, `utest.log`, `bp-test.log`) | 3148-3157 checks, **435-485 s**, all suites one after another in one process |
| 16 slow suites re-run with per-line timestamps (scratchpad profile) | 352 s in total. **100 checks took 1 s or more and add up to 306 s (87 %).** Nearly all of them start `powershell.exe` with `spawnSync`, one after another. |
| `powershell.exe -NoProfile -Command "exit 0"` | 1.0-1.1 s. A real script start costs 1.5-2.0 s, and a contained dry run 2.5-3.6 s. |
| Starting the same script 1 / 4 / 8 / 16 times at once (async `spawn`) | 1.5 / 1.6 / 2.3 / 3.6 s **in total**, so 8 at once is about 5x faster. This is a lower bound: the script failed before its `Add-Type`. Measure a real dry run. |
| `csc` compiles (PtyHost, HcsHost, StorageHelper) | **0.18-0.21 s each.** A compile cache saves about 3 s per run, so it is not worth building. There is no real VHDX creation either: only `fakeVhdx`. |
| `scripts/check-variables.ps1` over the 57 `.ps1` files | 18 s. It parses every other file again for each file (lines ~222-229), so 57 x 56 parses. |
| `import('dist/selftest/index.js')` | 5 s (it loads all 86 suites and everything they import) |
| `tsc -p tsconfig.json --noEmit` / web `tsc --noEmit` | 15.4 s / 9.9 s. `npm test` always runs the whole build first (tsc, web tsc, two esbuild bundles, schemas). |
| `host-sim` | 30 CLI processes, `PARALLEL = 2` (`host-sim.test.ts:31`), 22-27 s |
| Heavy locks `%TEMP%\wsbx-heavy-{1,2}.lock` | At 15:06, slot 1 had been held since 14:34 and slot 2 since 14:58, and no build or test was running. At 15:21 slot 1 was still taken, with one build running. **Slot 1 looks leaked.** The lock is not in the repo: it is a convention in agent briefs, with no owner record and no stale check. |

The slow time per section (profile run), i.e. where the seconds go:

| Suite: section | s | What it does |
| --- | --- | --- |
| contained: the scripts in dry-run | 54.2 | 22 `mount-/dismount-contained.ps1 -DryRun` runs, one after another |
| sharing: set-folder-access.ps1 | 36.2 | about 15 runs of the script (each one also `Add-Type`-compiles FolderSecurity.cs) plus `read-folder-sddl.ps1` |
| host-sim: every command outside a sandbox | 21.9 | 30 node processes, 2 at a time |
| ps-variables: the repository scripts are clean | 18.0 | the O(N²) checker |
| remote: the firewall script checks everything again | 17.8 | 10 dry runs of `set-web-firewall.ps1`, one after another |
| live-folders: hcs-live-share.ps1 checks its request | 16.8 | PowerShell refusal runs in a loop |
| hcs / live-folders: HcsHost.exe refusals | 13.8 / 12.8 | about 0.9 s per `HcsHost.exe` call, through the product's sync `HcsHelper` |
| credentials: secrets print as *** | 10.3 | 3 CLI processes (`doctor --json` alone takes 6.9 s), one after another |
| install: the shims equal shimText() | 9.9 | 6 `install.ps1 -PrintShim` runs |
| storage-helper: set-storage-helper.ps1 | 8.4 | a parse check and 4 dry runs |
| every "X.ps1 parses in PowerShell 5.1" check (contained 5, sharing, storage-helper, install, update-service, vm-crash) | ~15 | `check-syntax.ps1` once per script, **already covered by ps-variables** (it reports `parse:` for every `.ps1` under native, sandbox and scripts) |

**Are there too many tests?** Not by count. About 2900 of the 3150 checks are pure logic and take under 1 ms each;
about 30 suites take under 0.1 s. Deleting them would save nothing. The time is in process starts done one after
another. So the plan makes those concurrent, adds a runner that uses the cores, and adds a mode that skips suites a
change cannot reach. The policy (section 5) stops new low-value tests and new serial process starts.

## 2. Target and honest estimate

| | Today | After `test/runner` | After both packages |
| --- | --- | --- | --- |
| Full self-test (after the build) | 435-485 s | **~2-2.5 min** (live and timing lanes run alongside the pool; ~3.5-4 min if they had to run after it) | **~1.5-2 min**, bounded by the live lane (live-terminal 34 + live-daemon 13 + live-projects 4-50 + vm-crash 11 + live-network 7 + clipboard-live 3 + live-git 2 = ~75-120 s) |
| `npm test` including the build | +~40 s build, cold | build incremental: ~15 s warm (measure) | same |
| Typical worker run (`--affected`, one area) | n/a (full run) | ~25-50 s including the build | ~20-40 s |
| Worker run touching a hub file (`core/types.ts`, `shared/io`) | n/a | ~60-77 suites selected (simulated): ~1.5 min | ~1-1.5 min |

To check `--affected`, the selection was simulated over the last 25 commits with the dist import graph and a filename
match for non-TS files. The result: 1-3 suites for lint, docs or small guest changes; 12-60 for host or CLI changes; 77
for the async-I/O helpers; a full run when `selftest/support` or `index.ts` changed. Guest-runtime files
(`guest/daemon/*`, `guest/network/*`) and `src/cli/index.ts` were **unmapped** by the graph: the live suites and
host-sim run the bundles as processes. That is why section 3.4 has `covers` lists and runs everything when a file is
unmapped.

## 3. Package `test/runner` (Sonnet; can start now on master d375d82)

### 3.1 Files

New: `src/selftest/runner/lanes.ts`, `src/selftest/runner/lanes-run.ts`, `src/selftest/runner/affected.ts`,
`src/selftest/runner/markers.ts`, `src/selftest/support/import-graph.ts`, `src/selftest/support/spawn.ts`,
`src/selftest/test-runner.test.ts`, `scripts/test.mjs`.
Edited (keep each diff small; these files are shared): `src/selftest/index.ts`, `src/selftest/support/suite.ts`,
`src/cli/manifest.ts` (the `self-test` entry only), `src/cli/index.ts` (line ~107 only), `package.json` (scripts only;
**not** `version`), `tsconfig.json`, `web/tsconfig.json`, `.gitignore`, `.prettierignore`, `eslint.config.mjs` (the
`ignores` line only), `CLAUDE.md`, `CONTRIBUTING.md`, `docs/development.md` (#tests).

### 3.2 Lanes (`runner/lanes.ts`, `runner/lanes-run.ts`, `runner/markers.ts`)

- `support/suite.ts`: add `lane?: 'live' | 'timing'` (no value = the parallel pool) and `covers?: readonly string[]`
  (section 3.4). `Suite.live` stays as it is (it means "skip without csc/ConPTY").
- `lanes.ts` (pure): `planLanes(suites, workers, timings): Lane[]`.
  - The **live lane** gets every suite with `live: true` or `lane: 'live'`: live-daemon, live-projects, live-git,
    live-network, clipboard-live, live-terminal, vm-crash. They run in index order, one at a time.
  - The **timing lane** gets suites whose checks wait on real timers or count calls over a time window: host-sim,
    menu-perf, web, remote. Set `lane: 'timing'` in those 4 suite objects (a one-line edit each). They run in index
    order, one at a time.
  - The **pool** gets everything else, split into `workers` buckets by longest-first (LPT) on the last seconds from
    `timings`. Fallback weights: contained 70, live-folders 42, sharing 39, storage-helper 31, ps-variables 20,
    credentials 16, hcs 16, install 14, update-service 10, others 1.
  - `workers` = `SANDBOX_TEST_WORKERS` if it is set (1-8), else `Math.min(3, Math.max(1, os.cpus().length - 2))`.
  - The live and timing lanes run **alongside** the pool when `os.cpus().length >= 8` and not on GitHub Actions.
    Otherwise they run **after** the pool, so small machines and CI do not overload the timing-sensitive suites.
- `lanes-run.ts`: `runLanes(chosen, options): Promise<Result[]>`. Each lane is one child process:
  `spawn(process.execPath, [process.argv[1], 'self-test', '--serial', names.join(',')], { env: { ...process.env,
  AGENT_SANDBOX_TEST_LANE: '1' }, windowsHide: true })`. `process.argv[1]` is `dist/bin/sandbox.js`. `--serial` stops
  the child from starting lanes of its own. Each child runs `selfTest` itself, so it passes `onThrowawayMachine`, sets
  `AGENT_SANDBOX_SELFTEST` and the temp `AGENT_SANDBOX_HOME`/`MACHINE_HOME`/`LOCALAPPDATA` redirection, and has its own
  `createHarness` temp folder and its own process environment. That is what makes suites isolated from each other:
  9 suites write `process.env` (agents-web, fivem, health, menu-perf, service-accounts, shared-use, sharing, storage,
  workspace), and those writes stay inside their own process.
- `markers.ts` (pure): in lane mode (`AGENT_SANDBOX_TEST_LANE=1`), `index.ts` `runSuite` prints
  `\x1eSUITE <name>` before a suite and `\x1eDONE <name> <checks> <failed> <seconds> <note|->` after it, and prints no
  summary. `parseMarkers(line)` reads them back. The parent keeps each suite's output in a buffer, keyed by these
  markers.
- What the parent prints:
  - One line per finished suite as it finishes, the way the summary formats it: `  ok  contained  132 checks  24.1 s`.
  - Then the **full buffered output of failed suites only**.
  - Then the usual `-- summary` in SUITES order, and `ALL TESTS PASSED` / `N TEST(S) FAILED` as today. With
    `--affected`, add the scope on the same line: `ALL TESTS PASSED (affected: 6 of 86 suites)`. That way an affected
    pass cannot be mistaken for a full one, and `grep "ALL TESTS PASSED"` still matches.
  - `--verbose` replays every suite's output in SUITES order.
  - The full output goes to `%TEMP%\agent-sandbox-test-logs\<yyyymmdd-HHMMss>.log` (keep the last 5), and the path is
    printed. Never write it into the repo.
- Child failures:
  - A child that exits during a suite: that suite fails, with the child's last 40 lines.
  - A child that exits before reaching a suite: that suite fails ("its lane stopped before it ran").
  - A lane's deadline is the sum of its suites' `timeoutMs` (default 120 s) plus 60 s; past it, the parent kills the
    child (`taskkill /T /F` via `SYSTEM.taskkill()`).
- A suite from the **live or timing lane** that fails is re-run once, alone, in a fresh child after all lanes end. If
  it passes, the summary says `ok (passed on re-run)` and prints `FLAKY: <suite> failed once and passed alone`.
  Pool suites are not re-run.
- Timings: after a run, write `%TEMP%\agent-sandbox-test-cache\timings.json` (`{ [suite]: seconds }`, read with zod;
  ignore it when it is broken).
- `index.ts` `selfTest` takes options `{ affected?: boolean; base?: string; serial?: boolean; verbose?: boolean }`. It
  uses lanes when more than one suite is chosen, `serial` is false and it is not in lane mode. Otherwise it runs as
  today. Do not reorder or rename the import list or `SUITES` (other branches add lines to it); only add
  `testRunnerSuite` at the end of the "pure helpers" group.

### 3.3 CLI wiring

- `cli/manifest.ts`, `self-test`: add options `--affected` ("only the suites this change can reach, plus layout"),
  `--base <ref>` ("compare with this ref, default: the merge-base with master"), `--serial` ("one suite after another
  in one process, as before") and `--verbose` ("print every check, not only failed suites").
- `cli/index.ts:107`: pass them to `selfTest(PACKAGE_ROOT, options.positionals, { ... })`.
- `self-test` stays hidden and menu-exempt. Run `npm test -- cli,menu-coverage,app` after the change.

### 3.4 `--affected` (`runner/affected.ts`, `support/import-graph.ts`)

- `import-graph.ts`: the `STATIC` and `DYNAMIC` regexes from `layout.test.ts:18-19`, and a closure like layout's
  (`:116`) as exported functions over `dist/**/*.js`. **The affected closure follows static AND dynamic imports.**
  Layout's follows statics only, which is right for its own check; give it a `{ dynamic: boolean }` option. Do not edit `layout.test.ts` in this package (other branches own it); the
  second package switches layout over to this file. Map dist to src with `dist/x/y.js -> src/x/y.ts`. Build the graph
  only from the suites listed in `SUITES`, never from whatever `.test.js` files sit in `dist`. `dist` keeps stale files:
  `dist/selftest/android.test.js` is still there after its source was deleted.
- Changed files are `git diff --name-only <base>...HEAD`, plus `git diff --name-only HEAD` (staged and unstaged), plus
  `git ls-files --others --exclude-standard`. Find git with `findOnPath(['git.exe'])` (`core/util/paths.ts`), never by
  bare name. `base` is `--base`, else `git merge-base HEAD master`, else `origin/master`. When there is no git or no
  base, run everything and say why.
- `selectSuites(changed, suites, graph): { suites: string[]; reasons: Map<string, string>; everything: string | null }`
  (pure; tested). Rules, in order:
  1. **Everything** if any of these changed: `package.json`, `package-lock.json`, `tsconfig*.json`,
     `web/tsconfig.json`, `scripts/bundle*.mjs`, `scripts/schemas.mjs`, `src/selftest/index.ts`,
     `src/selftest/runner/**`.
  2. **Always**: `layout`, `test-guard`, `hostile-input`, `secrets`, `test-runner`. All of these take under 2.5 s.
  3. A changed `src/**/*.ts`: every suite whose import closure contains it. A suite that runs a bundle as a process
     declares the bundle's entry in `runsEntries?: readonly string[]` on `Suite` (e.g. `src/guest/entries/daemon.ts`,
     `src/bin/sandbox.ts`). Its closure then **also includes that entry's whole closure** (static and dynamic) from
     `dist/`. That makes the selection exact for everything a bundle reaches, including `guest/setup`, `guest/agents`
     and `cli/index.ts`, which the simulation showed as unmapped. `runsEntries`: live-daemon, live-projects,
     live-folders and vm-crash take `daemon`; live-terminal takes `daemon` and `view`; live-git takes `gitguard`;
     live-network takes `netproxy`; guest-boot and heavy-load take `main`; host-sim, credentials and cli take
     `src/bin/sandbox.ts` (and the other `src/bin/*.ts` they run). Confirm each against the processes the suite
     starts.
  4. Any changed path matched by a suite's `covers` (a plain path prefix, or a `*` / `**` glob). `**/*.ps1` is in
     ps-variables' `covers`, because ps-variables is now the parse check for every script.
  5. A changed non-TS file: every suite whose own
     `.test.ts` source mentions the file's base name without its extension (at least 5 characters, plain substring),
     e.g. `set-folder-access`, `StorageHelper`.
  6. No tests beyond rule 2 (an explicit list): `*.md`, `docs/**`, `.github/**`, `eslint.config.mjs`,
     `.prettierrc*`, `.prettierignore`, `.gitignore`, `.gitattributes`, `LICENSE`.
  7. **Everything** for any other changed file that matched none of rules 1-6 (whatever its folder: `hooks/`,
     `schemas/`, `scripts/*.mjs`, `config.example.json`, `sandbox/boot`, ...). Print: `everything: <file> is not
     mapped to a suite (add it to a suite's covers)`.
- Print the decision before running, e.g. `affected (base 1a2b3c4): 6 suites — sharing (src/host/sharing/acl.ts),
  ...`. With nothing changed: `nothing changed since <base>: layout and the always-run suites only`.
- Starting `covers`, for non-TS files only (TS reached through a bundle comes from `runsEntries`). The package fills
  these in from each suite's header and the processes it starts:

| Suite | covers |
| --- | --- |
| live-daemon, live-projects | `sandbox/csharp/**`, `sandbox/scripts/**` |
| live-terminal | `sandbox/csharp/PtyHost.cs`, `sandbox/csharp/VtInput.cs`, `sandbox/csharp/JobRun.cs` |
| live-git | `sandbox/csharp/GitShim.cs` |
| clipboard-live | `sandbox/csharp/Clipboard*.cs` |
| vm-crash | `native/scripts/set-vm-crash-dumps.ps1`, `sandbox/csharp/MemGov.cs`, `sandbox/csharp/JobRun.cs` |
| guest-boot, heavy-load | `sandbox/boot/**`, `sandbox/scripts/**`, `sandbox/csharp/MemGov.cs` |
| live-folders | `sandbox/csharp/BindMount.cs`, `native/csharp/HcsHost/**`, `native/scripts/hcs-live-share.ps1` |
| host-sim, credentials, cli | `native/**`, `hooks/**`, `config.example.json` |
| web, agents-web | `web/**` |
| ps-variables | `**/*.ps1`, `scripts/check-variables.ps1` |

- `test-runner.test.ts` (new suite, pure, about 15 checks: critical, because a wrong map skips tests silently):
  - `selectSuites` covers rules 1-7 on a fake graph, including the unmapped-file case and the docs-only case.
  - `parseMarkers` reads back what lane mode prints, including names with dashes.
  - `planLanes` puts every suite in exactly one lane, keeps live/timing suites out of the pool, and puts the heaviest
    suite alone first.
  - **A coverage check over the current build:** every `dist/**/*.js` that comes from an existing `src/**/*.ts`
    (except `src/selftest/**` and `*.d.ts`) is reached by some suite's closure (including `runsEntries`) or `covers`.
    This proves that every file is claimed, **not that it is claimed by the right suite**: section 7 says so. List the
    unreached files and fail. This keeps the map up to date, because a new guest file fails here instead of quietly
    making every `--affected` run a full run.

### 3.5 Spawn helpers (`support/spawn.ts`, used by the second package)

```ts
export interface ProcResult { readonly status: number | null; readonly out: string; readonly err: string; readonly ms: number }
export function runProcess(exe: string, args: readonly string[], options?: { input?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<ProcResult>;
/** powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File <script> ...args */
export function runPowerShellFile(script: string, args: readonly string[], options?: { timeoutMs?: number }): Promise<ProcResult>;
/** Runs fn over items, at most `limit` at a time; results in the order of `items`. */
export function inParallel<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]>;
export const PS_AT_ONCE = 6;
```

Use `SYSTEM.powershell()`, `windowsHide: true`, and kill the process at the timeout (default 120 s). It never throws:
a spawn error goes into `err`.

### 3.6 Build and the test slot (`scripts/test.mjs`, `package.json`, tsconfig)

- `package.json`: `"test": "node scripts/test.mjs"` and `"test:affected": "node scripts/test.mjs --affected"`. Do not
  touch `version` (the lead bumps it).
- `scripts/test.mjs`:
  1. **Only when `SANDBOX_TEST_SLOT=1`** (off by default until the lead removes the hand-made `wsbx-heavy` lock from
     every active brief; otherwise an agent that already holds a slot by hand waits for a second one, and two such
     agents block each other until the stale rule fires), it takes a **heavy slot**: the same `%TEMP%\wsbx-heavy-1.lock` / `-2.lock` folders agents use today, so the two
     schemes work together while briefs change.
  2. It runs `npm run build`: `spawn(process.execPath, [npmCli, 'run', 'build'])`, where `npmCli` is
     `process.env.npm_execpath`, else `<dirname(process.execPath)>\node_modules\npm\bin\npm-cli.js` when that exists,
     else it fails with "run it through npm test".
  3. It runs `node dist/bin/sandbox.js self-test ...args`.
  4. It releases the slot in `finally` and on SIGINT/SIGTERM, and exits with the self-test's exit code.
  - The slot: `mkdir` (atomic), then write `owner.json` `{ pid, started, cwd }`.
  - When both slots exist, a slot is **stale** if its `owner.json` pid no longer runs (`process.kill(pid, 0)` throws
    `ESRCH`), or it is older than 45 minutes, or it has no `owner.json` and the folder is older than 20 minutes (a
    hand-made lock left behind). Take a stale slot over (`rmSync`, then `mkdir`) and say so.
  - Otherwise wait: poll every 2 s and print `waiting for a test slot (pid N since HH:MM, <cwd>)` once a minute.
  - Outside a sandbox and on GitHub Actions, skip the slot (`onThrowawayMachine` logic: user `WDAGUtilityAccount`).
- `tsconfig.json`: `"incremental": true`, `"tsBuildInfoFile": "dist/.tsbuildinfo"`, and
  `"exclude": ["node_modules", "dist", ".worktrees"]`. Setting `exclude` replaces the defaults, so list all three.
  `web/tsconfig.json`: `"incremental": true`, `"tsBuildInfoFile": "../dist/.web.tsbuildinfo"`. The build info lives in
  `dist`, so `npm run clean` / `rebuild` reset it. It must not ship: add `"!dist/.tsbuildinfo"` and
  `"!dist/.web.tsbuildinfo"` to `files` in package.json, and check with `npm pack --dry-run`. The bundles read `src/`, not tsc output
  (`scripts/bundle.mjs:30-51`), so a tsc that skips emitting does not feed a stale file to esbuild. Measure the warm
  build before and after, and report both.
- `.gitignore`: add `.worktrees/` (today it is only in this clone's `.git/info/exclude`). `.prettierignore`: add
  `/.worktrees/`. `eslint.config.mjs` `ignores`: add `'.worktrees/**'`.

### 3.7 Acceptance (put the numbers in the report)

- `npm test` (full, lanes) prints `ALL TESTS PASSED` twice in a row. Report the wall time and the per-lane times next
  to today's 435-485 s; the expected time is about 2-2.5 min after the build.
- `npm test -- --serial` gives the same checks count as the lanes run, within ±5 (some checks are conditional), and
  `ALL TESTS PASSED`.
- `npm test -- --affected` on the branch itself prints its decision and passes. Also report the decision text for 3
  fake changes made in a scratch commit and then dropped: `src/host/sharing/acl.ts`,
  `native/scripts/set-folder-access.ps1`, `docs/README.md`.
- `npm test -- config` still runs in-process (no lanes), as today.
- Plant a failure in one pool suite: only that suite's output is printed in full, the summary says `1 FAILED`, the exit
  code is 1, and the log file has everything. Remove the plant.
- Kill a lane child by hand during the run: its suites show as failed with the reason, and the run ends.
- `npm run lint` and `npm run format:check` pass.

### 3.8 Pitfalls

- Lane children need `dist/bin/sandbox.js`, so the bundle must exist. Never spawn `npm` or `node` by bare name: use
  `process.execPath`.
- Every child loads all suites: 5 s per child, about 5 s of wall time with the lanes in parallel. Do not run one child
  per suite.
- Ports and pipes are already per-process (`listen(0)`; the storage-helper pipe is `agent-sandbox-test-<pid>`), and
  `remote.test.ts:827` uses `<tmp>\agent-sandbox-test-<pid>`. The guest csc output in `%TEMP%\agent-sandbox` is shared,
  but only the live lane uses it, and it writes with rename-into-place. heavy-load, guest-boot and live-folders use no fixed
  `Local\` / `Global\` job, mutex or pipe names (grep came back empty on d375d82). Run the full suite 3 times. If a
  pool suite flakes, move it to `lane: 'timing'`, or to `lane: 'live'` when it starts real processes, with a
  one-line reason. Do not loosen the check.
- Under 2 agents x 5 processes, PowerShell starts slow down: 8 at once took 2.3 s against 1.5 s alone. That is fine,
  but keep `PS_AT_ONCE` at 6.
- The gate text `ALL TESTS PASSED` and the summary format must not change: agents and briefs grep for them.

## 4. Package `test/suites` (Sonnet; after the branches in section 6)

Every change makes existing checks run concurrently or drops a check whose job another check already does. No
security, refusal or hostile-input check is removed. The "expected" times are for the suite alone.

| Suite / file | Change | Measured -> expected |
| --- | --- | --- |
| `contained.test.ts` | Delete the 5 `check-syntax.ps1` runs (:544-558); keep the CRLF, `#Requires` and `param()` text checks. Turn `dryRun` (:591) into `async` over `runPowerShellFile`. Keep the order-dependent group (first mount -> `fakeVhdx` -> existing -> dismount) in order. Run the 19 refusal cases as a table through `inParallel(cases, PS_AT_ONCE, ...)`, then report the checks in the table's order. **Every one of the 19 cases gets its own storage root** (`containedPaths(t.dir('contained', 'dry', <case>), 'main')`) with the files it needs. Several cases change the shared image: the missing-image cases rename it away (:723-724), and others rewrite it as a differencing image, a too-big image or a non-VHDX file. | 67-79 s -> ~25 s |
| `sharing.test.ts` | Delete the parse run (:213-222). Keep one `runFolderAccess` (the product wrapper: grant, then remove). Run the other groups (the junction refusal, "remove what is not there", the D:AI / this-folder / no-write group, the private folder, someone else's folder), each on its own temp folder, **as concurrent groups**. Inside a group, calls stay in order and call the script directly: `runPowerShellFile(nativeFile('scripts', 'set-folder-access.ps1'), <the args runFolderAccess builds>)`; read `host/sharing/acl.ts:92-118` and `runScript` for the JSON temp-file form. `read-folder-sddl.ps1` goes through `runPowerShellFile` too. | 36-39 s -> ~20 s (the D:AI chain stays in order: about 20 s) |
| `scripts/check-variables.ps1` | Parse each file once: before the main loop, build `$parsed[$fullPath] = @{ Ast; Top = Get-TopAssigned; Params = Get-ParamNames; Dots = <dot CommandAsts> }`. Use it in the dot-source lookup (:208) and the caller scan (:222-229). Cache `Get-ChildItem -Recurse` per (dir, leaf). The findings must not change: diff the stderr on the repo (empty) and on `BAD_SCRIPT` before and after. Keep the CRLF line endings. | 18-24 s -> ≤4 s (measure) |
| `install.test.ts` | Delete the parse run (:33-38). Run the 6 `-PrintShim` runs (:15) through `inParallel`. | 13-18 s -> ~4 s |
| `storage-helper.test.ts` | Delete the parse check (:579-593). Run the dry runs of `set-storage-helper.ps1` (:607, :630 loop) through `inParallel`. | 28-33 s -> ~20 s |
| `live-folders.test.ts` | Run the `hcs-live-share.ps1` refusal loop (section "hcs-live-share.ps1 checks its request") through `inParallel`; leave HcsHost as it is. | 37-44 s -> ~25 s |
| `remote.test.ts` | Run the 10 firewall dry runs (section "the firewall script checks everything again") through `inParallel`. | 18-21 s -> ~6 s |
| `credentials.test.ts` | Run the three `--json` CLI checks ("secrets print as ***") with `Promise.all`. Keep the DPAPI checks as they are (security). | 15-18 s -> ~10 s |
| `update-service.test.ts` | Take the `check-syntax.ps1` run out of the combined check (:349); keep the `-WhatIfOnly` run. | 8-12 s -> ~6 s |
| `vm-crash.test.ts` | Delete the parse loop (:265-275). | -2-4 s |
| `host-sim.test.ts` | `PARALLEL = Math.min(6, Math.max(2, Math.floor(os.cpus().length / 4)))` (:31). | 22-27 s -> ~9 s |
| `layout.test.ts` | Import `STATIC`, `DYNAMIC` and `closure` from `support/import-graph.ts`, with no copy of its own. | 0 |
| `eslint.config.mjs` | Prevention. For `src/selftest/**/*.test.ts`, `no-restricted-syntax` on `CallExpression[callee.name='spawnSync'][arguments.0.callee.property.name='powershell']` with the message "Start PowerShell through support/spawn.ts (runPowerShellFile, inParallel): each start costs 1-2 s". Files still allowed go in `TEST_PS_DEBT` (it only shrinks, like `BLOCKING_DEBT`). Check that the selector fires on a planted line before relying on it. | 0 |
| `runner/lanes-run.ts` | Print `SLOW: <suite> took N s (pool budget 20 s)` under the summary for a pool suite over 20 s (information only). | 0 |

Acceptance:
- Before/after seconds per changed suite, alone (`npm test -- <suite>`) and inside the full lanes run. The full run
  should take ~1.5-2 min after the build.
- Each suite's checks count is unchanged, apart from the deleted parse checks (list them: 9 in total, plus vm-crash's
  loop).
- Plant one parse error in a `native/scripts/*.ps1` and confirm that `npm test -- --affected` selects ps-variables and
  fails with `parse:`. Plant one wrong refusal (make `mount-contained.ps1` accept a `..` path in the dry run) and
  confirm contained fails. Revert both.
- `npm test` prints `ALL TESTS PASSED` twice in a row, and lint and format pass.

Pitfalls:
- Concurrent cases must not share a file they write. When in doubt, give the case its own folder.
- Report results in the table's order, not in the order they finish, so the output is the same on every run.
- `check-variables.ps1` runs under `Set-StrictMode -Version Latest`: initialise the new hashtables before the loop.
- Under Windows PowerShell 5.1, do not use `?.`, `??` or ternaries in the `.ps1`.

## 5. Policy (written into the repo by `test/runner`)

**`CLAUDE.md`, "Before you say it is done"**: replace the `npm test` bullet with:

```markdown
- `npm test -- --affected` must print `ALL TESTS PASSED` (gate on that text, not the exit code). It runs the suites your
  change can reach (against the merge-base with master, plus uncommitted and new files) and always layout and the
  security suites. It takes a test slot itself: never wrap it in a lock of your own. The full `npm test` runs once per
  integration (the lead, after merging a round and before the version bump), or when `--affected` says "everything".
  A live or timing suite that fails is re-run alone once by the runner; "FLAKY" in the summary is a pass, but say it
  in your report.
- Tests only for critical (security, hostile guest input, secrets, data loss, layout boundaries), important or tricky
  logic (parsers, state machines, concurrency, path and permission rules). One check per rule. Do not test: wording
  or help text, plain wiring (a flag reaching a function), constants, what TypeScript, zod or ESLint already enforce,
  the same rule again in another suite, or that a `.ps1` parses (ps-variables parses every script).
- A check that starts a process (PowerShell, csc, node) costs 1-2 s: start them through `support/spawn.ts`
  (`inParallel`), never `spawnSync` in a loop, and never a fixed sleep. New C# or `.ps1` that a suite runs as a process:
  add it to that suite's `covers`.
- Worktrees live only in `C:\Projects\AgentProjects\windows-sandbox\.worktrees\<name>`. Remove each one after its merge
  (`git worktree remove`, check that the folder is gone, delete the branch).
```

**`CONTRIBUTING.md`**:
- Line 33 `**Every change gets a test**` becomes `**A change to critical or tricky logic gets a test** (what counts:
  CLAUDE.md, "Before you say it is done")`.
- Line 38 becomes `npm test -- --affected passes (the full npm test before a release)`.
- Line 13: add `npm test -- --affected   # only what your change can reach`.

**`docs/development.md#tests`**:
- Document the lanes (pool, timing, live), `--affected`, `--base`, `--serial`, `--verbose`, `SANDBOX_TEST_WORKERS`,
  the log file, `covers`, the FLAKY re-run and the slot.
- Replace "Slowest suites: host-sim ..." with the cost rule (a process start is 1-2 s; use `support/spawn.ts`).
- Add a short "What not to test" list (the same as CLAUDE.md).

## 6. Order and ownership

- **`test/runner` can start now** on master d375d82 (1.36.0 is merged). It adds new files, and its edits to shared
  files are small: index.ts `selfTest`/`runSuite` plus one SUITES line; the `self-test` manifest entry; `cli/index.ts`
  line 107; scripts in package.json; the ignore files; the docs. Branches still open that touch the same files:
  agent-accounts (index.ts suite rename), agent-hygiene (adds `hygiene.test.ts`), web-users and qol (manifest).
  Conflicts are line-level. Whoever merges second rebases.
- **`test/suites` starts after** the open branches that edit its suite files merge. The lead checks with
  `git log --oneline master..<branch> -- src/selftest/{contained,sharing,storage-helper,live-folders,install,update-service,remote,credentials,host-sim,vm-crash,layout}.test.ts scripts/check-variables.ps1 eslint.config.mjs`
  for each open branch (today: agent-accounts and web-users touch sharing/credentials/remote; perf P2 touched
  live-folders; agent-hygiene touches live-terminal, which this plan leaves alone). It also needs `test/runner` merged
  (`support/spawn.ts`, `support/import-graph.ts`).
- Neither package edits `version` or `CHANGELOG.md`. The lead bumps a patch at integration and writes the changelog
  line: "Self-test: suites run in parallel lanes, `--affected` runs only what a change reaches, PowerShell checks run
  concurrently."

## 7. Guard rails: what still gets caught

- Unchanged: hostile-input, secrets, test-guard, layout (boundaries, cycles, pure guest files), local-config
  (`NEVER_LOOSER`), credentials (DPAPI, nothing in session.json or the launch folder), all 19 contained refusals, the
  storage-helper and HcsHost refusals, the firewall refusals and the hcs-live-share refusals. The refusal cases only run
  concurrently.
- `--affected` always runs layout, test-guard, hostile-input and secrets. A file no suite claims makes it run
  everything, and `test-runner`'s coverage check fails on the full run until the file is claimed.
- Known gap: the map can claim a file for the wrong suite (a `covers` entry that is too narrow), and no check can tell.
  The full run at every integration catches what that misses. That is why the full run stays mandatory before each
  version bump.
- Deleted: only the per-script "parses in PowerShell 5.1" checks (contained 5, sharing 1, storage-helper 1, install 1,
  update-service 1, vm-crash loop). This is safe because ps-variables parses every `.ps1` under native, sandbox and
  scripts with the same `Parser::ParseFile` and fails with `parse:`, and rule 4 selects it for every `.ps1` change. The
  acceptance in section 4 proves both with a planted error.
- The full suite still runs once per integration. CI still runs it, for information only.
