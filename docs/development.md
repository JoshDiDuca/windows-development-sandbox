# Development

```powershell
npm install               # dependencies + build
npm test                  # offline, security and live ConPTY/daemon/git tests; ends with ALL TESTS PASSED
npm run install:global    # install this checkout globally as a COPY
npm run lint              # ESLint (typescript-eslint): the coding standard and the architecture boundaries
npm run format            # Prettier (120 columns); npm run format:check only checks
```

**Outside contributors:** before a pull request, the full `npm test` must print `ALL TESTS PASSED`, and
you do not bump the version. **Maintainers and agents:** `npm test -- --affected` per change, the full run once per
integration, and a version bump (with the changelog) when a finished change is committed ([CLAUDE.md](../CLAUDE.md)).
For both, `npm run lint` and `npm run format:check` must
pass. ESLint also enforces the layers: guest code never imports host, CLI or sync code; core and shared import
neither; only the CLI, `api.ts` and `bin/` sit on top. C# (`sandbox/csharp`, `native/csharp`) is C# 5 and must compile
with `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`. `.ps1` and `.cmd` files use CRLF.

The self-test only runs inside a Windows Sandbox (`sandbox start`, then `npm test` in it) or on GitHub Actions, because
the live tests create files, links and processes. `sandbox self-test` is the same thing. While it runs,
`AGENT_SANDBOX_SELFTEST=1` makes host code refuse outward actions and any write or delete outside the test's temp folder
(`src/shared/test-guard.ts`, `src/host/test-guard.ts`); the `test-guard` suite checks that.

## Tests

`npm test` runs every suite and ends with `ALL TESTS PASSED` (or `N TEST(S) FAILED`). Run part of it:

```powershell
npm test -- config                                    # one suite (builds first)
node dist/bin/sandbox.js self-test cli,sync     # several, without building
node dist/bin/sandbox.js self-test nope         # prints the list of suite names
```

- One file per area in `src/selftest/`, named `<area>.test.ts`, exporting a `Suite` (`support/suite.ts`). `index.ts`
  lists the suites in run order. A suite that throws or hangs (default 2 minutes, `timeoutMs`) fails alone; the rest
  still run. At its limit a suite's harness closes (`runner/suite-run.ts`): its work ends at its next check, and the limit
  is the only failure shown.
- `support/harness.ts`: `t.equal(actual, expected, name)` (failures show both), `t.includes`, `t.excludes`, `t.matches`,
  `t.throws(fn, 'text' | /regex/, name)` (message and fix hint), `t.check(ok, name, detail)`, `t.waitFor(read, ms)`,
  `t.touch(file)` (make a change clearly newer instead of sleeping), temp helpers `t.at`, `t.dir`, `t.write`,
  `t.writeJson`, `t.readJson`.
- `support/fixtures.ts`: a fake PC (Node, Claude Code, a profile, workspaces) with `f.makeConfig()`, `f.run()`,
  `f.launch()` (resolve + generate), `f.runGuest()` and `f.runBin()` (a built command as its own process).
- Live suites (`live-*.test.ts`, helpers in `support/live.ts`) start the real daemon, ptyhost and git shim, and
  compile SandboxTools and HostTools. They never sleep for a fixed time: they poll until the condition holds, with long
  deadlines, and print the viewer's screen and the daemon log when a check fails. Keep it that way: a flaky test is a
  bug in the test or the product. Under heavy load they can still flake, so run once more before calling a failure real.
- The `layout` suite checks the compiled imports: guest code reaches no host, cli, sync or selftest file and from core
  only the portable core (`PORTABLE_CORE`), host,
  cli, core, sync and shared import no guest file, no test loads the guest runtime (`guest/runtime/session.js` and
  `log.js` read session.json and create the log folder on import), the pure guest files tests rely on (`PURE_GUEST`)
  stay that way, nothing imports an entry point, and there are no import cycles. It also checks that the commands in
  `dist/bin` are bundled. A new guest file that host-side tests import goes in `PURE_GUEST`.
- The `menu-perf` suite keeps the menu quick: no key or draw runs a program or waits for one, the first screen does not wait for the
  process list, a key is drawn at once, Esc is not held back, and an idle menu writes nothing.
- **Cost rule:** a process start is 1-2 s (PowerShell, or Node with compiled modules from the mapped share; a bundle
  takes 0.3 s), and on a busy sandbox any single start can take 10-50 s, so a check that starts one is expensive. Start processes
  through `support/spawn.ts` (`runProcess`, `runPowerShellFile`, `inParallel`, at most `PS_AT_ONCE` = 6 at a time),
  never `spawnSync` in a loop and never a fixed sleep.
- **What not to test:** wording or help text, plain wiring (a flag reaching a function), constants, what TypeScript, zod
  or ESLint already enforce, the same rule again in another suite, that a `.ps1` parses (ps-variables parses every
  script). Test critical (security, hostile guest input, secrets, data loss, layout boundaries), important or tricky
  logic (parsers, state machines, concurrency, path and permission rules): one check per rule.

### How the runner works

`npm test` builds (tsc is incremental, so a warm build is quick), then runs the suites in lanes, each lane one child
process (`self-test --serial a,b,c`) of this CLI:

- **pool**: every suite without a `lane`, cut into up to 3 buckets (longest first, by the seconds of the last run in
  `%TEMP%\agent-sandbox-test-cache\timings.json`). `SANDBOX_TEST_WORKERS=1..8` sets the number of buckets.
- **timing** (`lane: 'timing'`: host-sim, menu-perf, web, remote) and **live** (`live: true` or `lane: 'live'`):
  one suite at a time. They run alongside the pool on 8+ cores, otherwise after it (and always after it on GitHub).
- The parent prints one line per finished suite, then the full output of failed suites only, then the usual summary and
  `ALL TESTS PASSED`. `--verbose` also prints every passing suite's output. The whole output is in
  `%TEMP%\agent-sandbox-test-logs\<time>.log` (last 5 kept).
- A live or timing suite that fails is re-run once, alone. If it passes, the summary says `ok (passed on re-run)` and
  prints `FLAKY: <suite> failed once and passed alone`: that is a pass, but report it. The log keeps what the first
  attempt printed.
- Each lane runs inside `scripts/LaneJob.cs` (compiled once per run, cached in the test cache folder), which holds a
  kill-on-close job object: whatever a lane's tests leave running ends with the lane, and nothing else is touched. The
  run ends with a line naming what had to be ended; that is information, not a failure, but the test that left it has
  a leak. Without the helper (no .NET Framework compiler) lanes run as plain processes and the run says so. The job does
  not allow breakaway, so a test cannot start a process that outlives its lane.
- `--serial` runs everything in one process, as before. A run of one suite (`npm test -- config`) is in-process too.

`npm test -- --affected` (also `npm run test:affected`) runs only the suites a change can reach: the changes since the
merge-base with master (`--base <ref>` changes that), plus uncommitted and new files. It prints its decision first and
ends with `ALL TESTS PASSED (affected: N of M suites)`. The rules (`runner/affected.ts`):

1. `package.json`, tsconfig, the bundle scripts, `selftest/index.ts` or `selftest/runner/**` changed: everything.
2. Always: layout, test-guard, hostile-input, secrets, test-runner.
3. A changed `src/**/*.ts`: every suite whose import closure (static and dynamic, from `dist`) holds it. A suite that
   runs a bundle as a process lists the bundle's source entry in `runsEntries` (e.g. `src/guest/entries/daemon.ts`).
4. A changed path matched by a suite's `covers` (a path prefix, or a glob with `*` and `**`): for files that are not
   TypeScript, such as the C# and `.ps1` a suite runs. New C# or `.ps1` a suite starts: add it to `covers`.
5. A changed non-TypeScript file whose name (5+ letters, no extension) appears in a suite's source selects that suite.
6. Documents, `.github`, lint and ignore files: nothing beyond rule 2.
7. Any other file: everything, with "not mapped to a suite".

The `test-runner` suite fails when a source file is reached by no suite or `covers`, so the map cannot rot silently.
Known gap: a `covers` entry that is too narrow can send a file to the wrong suite; the full `npm test` before each
release catches that.

With `SANDBOX_TEST_SLOT=1`, `npm test` first takes a heavy slot (`%TEMP%\wsbx-heavy-1.lock` / `-2.lock`, the same
folders agents use by hand) and releases it at the end; a slot whose owner process is gone, or that is older than 45
minutes (60 without an owner record), is taken over. It is off by default. After taking a slot by hand, `export
WSBX_HEAVY_SLOT=<that folder>`: the npm, pnpm, yarn and bun shims then never wait for another slot.

## Build

`npm run build` runs tsc, the esbuild bundle and the JSON Schema generation; commit the changed `schemas/*.json`. The
build bundles the commands (`dist/bin/*.js` and their `chunk-*.js`, `scripts/bundle.mjs`) over what tsc wrote, because
the CLI as hundreds of separate modules took most of a second to load before the menu could draw. The rest of `dist`
stays as tsc wrote it (the self-test, `api.js` and the tests load it). In the menu, nothing runs a program per draw, key
or tick: the process list is fetched in the background, and only when it may have changed (`cli/menu/live.ts`).

CI builds on Node 22 and on the official Node 22.0.0 zip (so dependencies must not need anything newer), and runs the
self-test as information only. Releases and `npm run publish:npm` run no tests.

## Code layout

Feature folders, each with an `index.ts` barrel (re-exports only). Other folders import the barrel; inside a folder,
import siblings directly, never your own barrel. Guest code imports files directly, except the `guest/toolchains`,
`guest/databases` and `guest/apps` barrels.

| Folder | What lives there |
| --- | --- |
| `src/app/` | The shared core (no printing, terminal or DOM). `kernel/` (pure: `define.ts` operations, queries and views, `view.ts` the Page model, `fields.ts` zod to Fields, `io.ts` questions, `errors.ts`, `rpc.ts`), `features/<area>/` (`*.def.ts` pure definitions and view builders, `*.run.ts` the work over services and `io`), `features/defs.ts` (pure registry, the web's `NAV`), `registry.ts` (implementations, `createRpcHost`), `context.ts` (`implement`). See [shared-core.md](design/shared-core.md). |
| `src/cli/` | The only code that prints. `manifest.ts` defines every hand-written command, argument and option once (zod) and adds the shared core's commands from their CLI hints; `args.ts` builds commander from it; `index.ts` dispatches through `operations/` or `commands/registry.ts` (`HANDLERS`). `output/` (colours, progress, tables), `tui/` (screen toolkit), `menu/` (`render-view.ts` and `io-menu.ts` draw and run the shared core's views), `services/` (data for commands and menu, no printing), `commands/` by feature. `commands/projects/here.ts` is the one way to find the project a folder is in (`locateHere`, `joinHere`). |
| `src/core/` | Pure or host-side basics: `schema/` (zod by area: `XxxSchema` constants, `Xxx` types; `schemas/*.json` are generated), `config/` (`DEFAULTS`, loader), `local-config/` (`.sandbox-config.json`: overrides, trust, policy), `run/` (`resolveRun`), `detect/` (project detection), `util/` (`fail`, fs, paths, jsonc, process). |
| `src/shared/` | Host and guest: `channel/` (message schemas, `RunDir`, the one-shot secrets file), `io/` (`JsonFile`, atomic writes, `safeRemove`), `download/` (`Downloader`, checksums, GitHub page fallback), `pty/`, `paths/` (guest paths, project ids), `concurrency/` (the net, heavy and installer pools), `network/`, `apps/`, `web/`, `scripts.ts`, `system.ts` (`SYSTEM.*`). |
| `src/host/` | On the PC: `launch/` (`generateSandbox`, .wsb, mappings), `channel/` (`SandboxChannel`), `projects/`, `guard/` (`RepoGuard`), `profile/`, `sandbox/`, `life/` (stop events, `SessionLedger`), `install/` and `update/`, `secrets/` (`SecretStore`, the one-shot secrets files), `vpn/`, `sharing/`, `migrate/`, `storage/`, `tools/`, `native.ts`. |
| `src/sync/` | History and claude-mem sync, the background `Watcher`; `ownership.ts` decides which one serves which launch and when it ends. |
| `src/guest/` | In the sandbox, bundled by esbuild from `entries/` into `dist/runtime/*.js`: `boot/` (the boot task graph), `daemon/` (sessions, provisioning, idle shutdown), `sessions/` (ptyhost, viewer), `agents/`, `toolchains/` (steps from `plan.ts`), `databases/` (`sbx-db`), `apps/`, `setup/`, `git/`, `network/`, `audit/`, `vpn/`. |
| `sandbox/` | Copied into every launch folder: `bash-launcher/` (C, committed with its `bash.exe`: run `node scripts/build-bash-launcher.mjs` after every change), `git-runtime/` (the repaired MSYS runtimes of Git Bash, committed: `repair.patch`, `repairs.json` and the DLLs `node scripts/build-git-runtime.mjs <work folder>` builds from them; a new pinned or common Git version needs its entry there), `boot/` (`logon.cmd` -> `trust.cmd` -> `bootstrap.ps1` -> `runtime\main.js`), `scripts/` (verb-noun `.ps1`), `csharp/` (csc helpers such as `PtyHost.cs` and `GitShim.cs`, and Add-Type files). |
| `native/` | Shipped, runs on the PC: `csharp/HostTools/` (built on first use into `<storage>\bin`), other `csharp/` helpers, `scripts/` (PowerShell fallbacks and helpers). |
| `web/` | The web UI (React, Mantine, TanStack Query, xterm.js), bundled into `dist/web` by `scripts/bundle-web.mjs`: `src/rpc/`, `src/render/` (Page and Fields as Mantine), `src/shell/`, `src/pages/`. Imports only `src/shared/web`, `src/app/kernel` and `src/app/features/defs`. See [web-ui-standard.md](design/web-ui-standard.md). |
| `scripts/` | `install.ps1` (the `irm \| iex` installer, PowerShell 5.1, keeps its inline C#), bundling, schemas, publishing. |
| `src/selftest/` | `npm test`: one suite per area (`<area>.test.ts`), helpers in `support/`. Live tests need Windows (csc and ConPTY). |

## Coding standard

- Classes for state with behaviour or a lifecycle (a store file, a channel, a scheduler, a screen); pure helpers stay
  module functions. Composition; inheritance only for abstract bases with template methods. Constructor parameters
  `private readonly`; no `public` keyword; alternate constructors are static factories.
- Exported module functions are `function` declarations with explicit return types; arrows for callbacks.
- `interface` for object shapes, `type` for unions, `readonly` on data and inputs, constant tables `as const` /
  `satisfies`. No `enum` or `namespace`.
- zod for every shape read from disk (`JsonFile` or `readValid`). No lodash in guest, shared, web or pure shared-core
  code (`kernel/`, `*.def.ts`).
- Errors the user can act on: `fail(message, fix)`. An empty `catch` says why in a comment. Messages are short, plain
  English, no jargon.
- Prettier, 120 columns. Comments: a short file header, one-line `/** */` where a name is not enough, no banners.
  `node:` prefix for built-ins, `import type` for types.
- C# 5: Allman braces, P/Invoke in a nested `NativeMethods` class with `SetLastError`, failures as `Win32Exception`,
  named constants, handles closed in `finally`; no interpolation, `?.`, `nameof` or expression bodies.
- PowerShell: `#Requires -Version 5.1`, `param()`, approved verbs, CRLF.

## Recipes

- **Boot actions are tasks** in `src/guest/boot/graph.ts` (id, stage, `after`, critical or soft, which shared boot
  state it writes and reads), run in parallel by `boot/runner.ts` ([parallel-boot.md](design/parallel-boot.md)).
  Take the pools from `shared/concurrency` (net 3, heavy 2, installer 1) at the leaf, one at a time: a nested pool
  throws. Boot code that waits uses async calls (`execAsync`, `runScriptAsync`): a sync call stalls every task.
- **New setting or command:** `core/schema/` or `cli/manifest.ts` first (flags, menu and JSON Schema follow), then
  `DEFAULTS` and `config.example.json`, then the docs.
- **New toolchain:** a module under `guest/toolchains/languages/`, a step in `toolchains/plan.ts`, schema, `DEFAULTS`
  and `config.example.json`, markers in `toolchains/catalogue.ts` and `core/detect` for `auto`, docs. Long work uses
  `execAsync` and async downloads so parallel steps keep going. Read the project through `projectWorkspace()`; with
  `duringSession()`, never change machine-wide state that running sessions use.
- **Several projects in one sandbox:** the launch folder is the primary workspace. A project's guest path never
  depends on which project started the sandbox (git worktrees store absolute paths): inside a root it is
  `C:\Projects\<root>\<name>`, otherwise `C:\Workspace\<name>`, decided in `shared/paths/projects.ts`. Take the project
  from `ProjectSpec` or the registry, never assume one workspace.
- **Databases on demand:** `sbx-db` (`guest/entries/db.ts`, `guest/databases/sbx-db.ts`) reads `session.json`:
  `databases` are this project's plans, `databaseCatalog` what it may start later. `--database <name>` adds plans at
  launch.

## Traps handled in code

Keep these the way they are:

- A background program on the PC (`_watch`, `_web`) and a launch own their job by holding a named pipe
  (`src/host/helpers/slot.ts`): Windows gives it to one process and frees it when that ends. Never decide it by a pid
  file or a wait, and never end a program without its recorded start time.
- Postgres starts through `pg_ctl` (postgres.exe refuses to run as admin). Volta shims are copies of `volta-shim.exe`.
  pnpm runs hoisted (mapped folders refuse links) and Bun's cache is on local disk. Downloads fall back to the GitHub
  page when the API rate limit hits. nvm's TEMP is on the data disk (it unpacks to TEMP and moves, which fails onto a
  mapped folder). `.gitattributes` fixes line endings.
- Git is kept in `C:\AgentData\tools\git` and runs from `C:\nvm\tools\git`: take the folder from `gitRoot()`
  (`guest/runtime/paths.ts`) when it is needed, never a fixed path and never before the toolchains are done (until the
  copy has its stamp it answers with the store). The store's root also holds agents' files (it was `/` in their Git
  Bash): never list, copy or delete them.
- Under an all-users install, `Set-Acl` on a storage folder re-propagates over the whole subtree (minutes): change only
  what differs and write a folder's own DACL without walking it (`native/csharp/FolderSecurity.cs`).
- In `ci.yml` and `release.yml` a `pwsh` step ends with the exit code of its last native command: end with `exit 0`
  after commands that may fail on purpose (`git rev-parse`, `npm view` ...).

## Working on it with an agent

To work on this tool with an agent in its own sandbox, install it as a copy (`npm run install:global`), not with
`npm install -g .`. A linked install would let the sandboxed agent edit the code your PC runs. With a copy, the agent's
changes reach your PC only when you review them and install again.

`npm run install:global` refuses when this PC has a managed install (`%ProgramFiles%\WindowsDevelopmentSandbox` or
`%LOCALAPPDATA%\WindowsDevelopmentSandbox`): the copy would go first on the PATH and hide it, and the installed one would
stop getting updates. To test a checkout anyway, run `npm run install:global -- --force`; it prints how to undo it
(`npm uninstall -g windows-development-sandbox`). `sandbox doctor` lists every copy on the PATH, and
`sandbox --version` says where the running one is.

## HCS engine workflow

`.github/workflows/hcs-engine.yml` tests the alpha HCS engine on GitHub-hosted `windows-2022` and `windows-2025`
runners. It runs only by hand: Actions tab > "HCS engine (alpha)" > Run workflow (never on push or pull request). The
`require_hyperv` input makes the job fail when the Hyper-V utility VM cannot be started; by default that is reported
only. No secrets are used.

What it does, per runner: build; `self-test hcs,engine`; the read-only `Test-Hcs.ps1` probe; `engine check hcs` and
`engine --json`; build `HcsHost.exe` with csc; pull `mcr.microsoft.com/windows/servercore:ltsc2022`; run it with
Docker in process and in Hyper-V isolation (informational); then the go/no-go,
`scripts/experiments/hcs/Test-HcsLifecycle.ps1`: with the documents our code generates from the pulled image
(`export-documents.mjs`), HcsHost.exe creates the agent and scratch disks, grants the VM access, creates and starts the
Hyper-V utility VM, tries the container inside it (informational: the writable layer is not built yet), and terminates
both. A cleanup step always terminates leftovers, only ones HcsHost's guards accept (`agent-sandbox-*` ids with Owner
`agent-sandbox`). The job summary has a pass/fail table and says which isolation worked; logs are uploaded as the
`hcs-logs-<os>` artifacts.

What it cannot test: hosted runners are virtual machines, and Hyper-V isolation needs nested virtualization, which
GitHub does not document for them. If the utility VM step fails there, the summary says Hyper-V isolation still needs a
real PC. Process isolation (shares the host kernel) is not what the engine ships and is only run to show the image
works. Also not covered: the terminal bridge, Node and csc inside Server Core, VHDX formatting, networking.

Once a run confirms it works, make `release.yml` run it on version pushes by adding a job there and making the
publishing job wait for it:

```yaml
hcs:
  uses: ./.github/workflows/hcs-engine.yml
  with:
    require_hyperv: true
```

plus `needs: [hcs]` on the job that publishes. It is not added yet on purpose.

## Inside the sandbox

Project scripts can check `AGENT_SANDBOX=1` to know they run in the sandbox, and `AGENT_SANDBOX_WORKSPACE` for the
project's path there (for example to skip installers or GPU checks).

### Developing the sandbox inside a sandbox

When a launch includes this source repo (the folder's `package.json` has the package name and the same repository url
as the installed copy; git worktrees count), the PC's recent crash reports and logs are copied into the launch folder,
so they show up read-only at `C:\AgentLaunch\pc-logs`: the newest 10 `crash-*.txt` reports and the freezes of this data
folder (reports from before they named it are left out; `<data>\logs\crashes` has copies), and the last 256 KB of the
PC memory log, the host watcher log, the flight log and the live-folders log, with a `README.txt`. They live only in that launch's
folder (gone when the sandbox closes), are never copied into a workspace, and so never enter git. Launches of other
projects get nothing, and the sandbox guide mentions the folder only when it exists.

## Releases

Releases are automatic. Bump `version` in `package.json` and push to master, and CI tags `v<version>` and publishes
a GitHub Release with:

- `windows-development-sandbox-<version>.tgz`
- `windows-development-sandbox.tgz` (the stable "latest" name)
- `install.ps1`

CI also publishes to GitHub Packages and to [npm](https://www.npmjs.com/package/windows-development-sandbox).
`npm run release:patch` bumps, tags and pushes in one go. Besides `package.json` and `package-lock.json` it also sets
the three `AssemblyInfo.cs` files and turns the `## Unreleased` heading in `CHANGELOG.md` into `## <version> (<date>)`
(`scripts/sync-version.mjs`, run by npm's `version` step).

### npm

npm only lets CI publish a package that already exists, so the first version is published once from your PC:

```powershell
npm login
npm run publish:npm      # builds, packs like CI and publishes (no tests); asks for your 2FA code if you use one
```

Then add an npm automation token as the repository's `NPM_TOKEN` secret. From then on every release reaches npm. Without
the secret CI skips npm, and a failed npm publish is only a warning: the GitHub release still goes out. Until the first
publish, CI skips npm with a warning.

### Signing releases

CI signs `install.ps1` (the file in each GitHub release) with Azure Artifact Signing (called Trusted Signing before).
The step is in `.github/workflows/release.yml` and does nothing until the secrets below exist: without them it prints
`Code signing skipped: no ... secret yet` and the release goes out unsigned, as before. Once the secrets are set, a
signing failure fails the release before anything is published, so a half-signed release cannot go out.

Not signed, and not signable by us: `HostTools.exe`, `HcsHost.exe` and `memgov.exe`. The installer and the sandbox build
them on your PC from source, so they carry no signature from us. The npm package and the `.tgz` are not Authenticode
signed either; the `.tgz` is covered by `SHA256SUMS` and the build provenance attestation.

**Set up once (the owner):**

1. In the Azure portal, create an Artifact Signing account and a certificate profile (public trust), after the identity
   validation the portal asks for.
2. Create an app registration (a service principal) with a client secret, and give it the signer role on the signing
   account's certificate profile (the "Artifact Signing Certificate Profile Signer" role).
3. In the repository's Settings > Secrets and variables > Actions, add these six repository secrets:

   | Secret                     | Value                                                                          |
   | -------------------------- | ------------------------------------------------------------------------------ |
   | `AZURE_TENANT_ID`          | the directory (tenant) ID of the app registration                              |
   | `AZURE_CLIENT_ID`          | the application (client) ID of the app registration                            |
   | `AZURE_CLIENT_SECRET`      | the client secret (it expires: add a new one before then)                      |
   | `TRUSTED_SIGNING_ENDPOINT` | the endpoint URL of the signing account, as the portal shows it (the region's) |
   | `TRUSTED_SIGNING_ACCOUNT`  | the name of the signing account                                                |
   | `TRUSTED_SIGNING_PROFILE`  | the name of the certificate profile                                            |

The next release after the secrets are set is signed. The action is `Azure/artifact-signing-action`, pinned to v2.0.0 by
commit, a composite action that runs PowerShell (it has no Node runtime to update).

**Check a signed file** (in PowerShell, on the downloaded `install.ps1`):

```powershell
Get-AuthenticodeSignature .\install.ps1 | Format-List Status, StatusMessage, SignerCertificate
```

`Status` must be `Valid`. The same is in the file's Properties > Digital Signatures tab. The release workflow runs this
check too and fails if the status is not `Valid`.

**What users see:**

- Before (unsigned): a downloaded `install.ps1` run as a file has no publisher to show, and PowerShell's RemoteSigned
  policy refuses it (see [security.md](security.md)). The one-line install (`irm ... | iex`) reads no file, so it is not
  affected either way.
- After (signed): the file's Digital Signatures tab names the publisher, and RemoteSigned runs it. Windows' reputation
  checks still start from zero for a new certificate, so a warning can appear for a while.

The code layout and the rules for contributors (and agents) are in [CLAUDE.md](../CLAUDE.md).
