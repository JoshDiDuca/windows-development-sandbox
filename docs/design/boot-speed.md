# Boot speed (plan, 2026-12-16)

Baseline: branch `fix/files-security` (master 1.32.0 + two security commits). Source: AUDIT_2026-11-18.md section 4
"Boot speed" and the last three guest logs (`C:\AgentData\logs\guest-2026-12-16T00-30-46-133Z.log`,
`...T00-51-28-838Z.log`, `...T01-15-42-866Z.log`: Unreal project Broadside-RT, warm data disk, claude, no VPN, no
allowOnly). Target: **~30-40 s from main.js to the agent on a warm data disk**, without changing what is installed, any
default, or adding settings. Work that moves to the background must still happen (it runs after the gate, like Visual
Studio's first install today). Already done, skip: the duplicate `lldLink` call (1.32.0).

Each package below is sized for one Sonnet agent and is committable on its own, in the order given (package 0 first;
the rest are ordered by seconds saved per effort). Read CLAUDE.md and docs/design/parallel-boot.md before starting any
package. Follow every package literally; where a fact is marked **UNVERIFIED**, check it first and stop and report if
it is false.

## Where the time goes today (log of 01:15:42, "Ready in 1m44s")

| Wall clock | What happened | Real cause |
| --- | --- | --- |
| 0 -> 4.5 s | Session host, Process audit, Personalisation, Browsers without the GPU all "done in 4.5s" at the same ms | All four are synchronous (`ensureCompiled` csc spawnSync, `exec` reg.exe, `runScript` set-desktop.ps1, `spawnSync` auditpol): they ran one after another and each reports the sum |
| 4.5 -> 25.9 s | Tool commands, claude-mem restore, Claude settings all "done in 21.4s"; Private-network blocking 25.0 s | `fs.cpSync` of skills (4.3 s) and plugins (16.9 s) in `syncClaudeProfile` froze the event loop; the firewall task's own work is ~3.6 s after the freeze ended |
| 29.6 -> 96.2 s | Developer tools 1m07s | Visual Studio waits ~4 s for a scheduler slot, restore 3 s; Visual C++ runtime waits for Visual Studio's lock (`visual`); the Unreal step then runs the DirectX End-User Runtime (~10-17 s, not logged) and the **Epic Games Launcher MSI (38 s)** in the one installer slot, every boot |
| 96.2 -> 100.8 s | Environment 4.6 s | `set-machine-environment.ps1` then `installShellPath` (csc of pathsync + a second PowerShell), in series |
| 100.8 -> 104 s | Agent install 3.2 s | 0.9 s event loop held by Git config (three `spawnSync git config`) and Boot summary files; update check 0.65 s; `putOnPath` -> `addMachineEnvironment` sync PowerShell 1.7 s |

The critical path is `ptyhost -> network -> hooksPreProvision -> toolchains -> env -> agentProvision -> session`; every
synchronous call anywhere also delays it. Expected after packages 1-6: ~4 s (stage 1) + ~4 s (network) + ~18 s
(toolchains without the Epic/DirectX installers) + ~3 s (env) + ~1 s (agent) = **~30-35 s**.

## Conventions for every package

- Run `npm run build`, `npm test` (gate on the text `ALL TESTS PASSED`; run a flaky live suite once more before
  calling it real), `npm run lint`, `npm run format:check`. One suite: `npm test -- <suite>`.
- Crash safety while developing: never search the whole repo; search `src/`, `sandbox/`, `docs/`, `native/` only;
  never `node_modules`.
- Commit per package; follow the owner's version rule (bump `package.json` patch for a code change; not for docs only).
- Boot code that waits uses async calls. A synchronous call inside any boot task stalls **every** task.
- Pools (`net` 4, `heavy` 2, `installer` 1): take one at the leaf, never while holding another: `Limiter.run` throws
  `nested pool` (`src/shared/concurrency/limiter.ts:45-46`; the held pool is one `AsyncLocalStorage` for all limiters,
  so a private `Limiter` also throws when the caller holds a pool slot).
- Mapped folders (the repo, `C:\AgentData`, the launch folder) refuse symlinks, junctions and rename-over. `%TEMP%` is
  the sandbox's own disk: rename-over works there.
- Guest import rules: host code and tests import only the pure guest files listed in CLAUDE.md; a new pure file goes
  into `PURE_GUEST` in `src/selftest/layout.test.ts:26-50` **and** the list in CLAUDE.md. Never spawn by bare name
  (`SYSTEM.*` or absolute paths). No PowerShell/C# inside TypeScript strings.

## Shared helpers (add when a package needs one and it is not there yet; exactly these signatures)

All in `src/guest/runtime/process.ts` unless said otherwise. They never take a pool themselves (callers decide).

```ts
/** A program's exit code and output, without blocking the event loop (output capped at `maxBytes`, default 4 MB). */
export function execResultAsync(
  file: string,
  args: readonly string[],
  options: SpawnOptions & { readonly maxBytes?: number } = {},
): Promise<{ status: number; stdout: string; stderr: string }>;
// spawn(file, [...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...options }); utf8; on 'error'
// resolve { status: -1, stdout: '', stderr: error.message }; on 'close' resolve { status: code ?? -1, ... }.

/** execOutput without blocking: stdout trimmed when the program exits 0, else ''. */
export async function execOutputAsync(file: string, args: readonly string[], options: SpawnOptions = {}): Promise<string>;

/** robocopy without blocking: same two passes, flags and error text as robocopy(); `mirror` uses /MIR instead of /E. */
export async function robocopyAsync(
  from: string,
  to: string,
  o: { readonly files?: readonly string[]; readonly mirror?: boolean } = {},
): Promise<void>;
// Non-Windows: mirror -> fs.promises.rm(to, { recursive: true, force: true }) first; then fs.promises.cp(from, to,
// { recursive: true }) (files: copy each named file with fs.promises.copyFile). Windows: build the argument list as
// robocopy() does at process.ts:211-236, replacing '/E' with '/MIR' when mirror; run with execResultAsync(SYSTEM.robocopy());
// success = !robocopyFailed(status); on failure after both passes throw the same message as process.ts:243-255.
```

`src/guest/runtime/csc.ts`:

```ts
/** ensureCompiled without blocking; one compile per helper per process (callers share the promise). */
export function ensureCompiledAsync(name: Helper): Promise<string>;
/** Starts compiling these helpers now, one after another, in the background (errors ignored: the caller compiles
 *  again and reports). Never takes a pool. */
export function warmHelpers(names: readonly Helper[]): void;
```

Both `ensureCompiled` and `ensureCompiledAsync` must compile to `<exe>.<pid>.tmp` and then `fs.renameSync(tmp, exe)`;
if the rename throws and `exe` exists (another process won), delete the tmp file and return `exe`. The boot and the
daemon are two processes sharing `%TEMP%\agent-sandbox`. Keep the header comment's rule: never cache in persistent
storage.

---

## Package 0 - Trustworthy per-task times (do this first)

**Goal.** "done in" must show a task's own time, and the log must name what froze the event loop. Saving: 0 s; every
later package is measured with it.

**Why the numbers lie (verified).** `BootRunner.start` (`src/guest/boot/runner.ts:153-181`) measures `began` when it
starts a task and `finish` (`runner.ts:240-257`) when the task's promise settles. A task whose work ended at 0.1 s but
whose `.then` could only run after another task's 17 s synchronous call reports 17 s (log: "Tool commands: done in
21.4s"). The scheduler logs nothing per step, so "Developer tools 1m07s" cannot be broken down.

**Changes.**

1. New pure file `src/guest/boot/stalls.ts` (no runtime imports; add to `PURE_GUEST` and CLAUDE.md's list):
   ```ts
   export interface Stall { readonly from: number; readonly to: number; readonly owner: string | null; readonly what: string | null }
   export class StallLedger {
     /** An unattributed stall (owner null) that overlaps an attributed one by half or more is dropped (same freeze). */
     add(stall: Stall): void;
     /** Time inside [from, to] frozen by someone else (owner !== title; null owners count), and who. */
     heldUp(title: string, from: number, to: number): { readonly ms: number; readonly by: readonly string[] };
     all(): readonly Stall[];
   }
   /** Calls `stalled(from, to)` when a timer tick comes more than `minStallMs` late (default tick 100 ms, min 500 ms).
    *  Returns stop(). The interval is unref'd. */
   export function watchLoop(o: { now(): number; stalled(from: number, to: number): void; tickMs?: number; minStallMs?: number }): () => void;
   ```
   `by` lists distinct owners in order of first appearance; a null owner is shown as `unnamed blocking work`.
2. New file `src/guest/runtime/blocking.ts` (no log import, like `routeOutput` in process.ts):
   ```ts
   export function onBlocking(listener: ((what: string, from: number, to: number) => void) | null): void;
   /** Runs synchronous work; when it took 250 ms or more, tells the listener. */
   export function timedSync<T>(what: string, work: () => T): T;
   ```
   Wrap with `timedSync` (label = program basename + first argument, or the copy): `exec`, `execOutput`, `runScript`,
   `robocopy` in `src/guest/runtime/process.ts` (60-73, 99-102, 105-119, 200-256), the spawnSync in `ensureCompiled`
   (`src/guest/runtime/csc.ts:49`), `fs.cpSync` in `src/guest/setup/claude-profile.ts:101`, `netsh` in
   `src/guest/network/firewall.ts:23-26`, the three `spawnSync` in `src/guest/setup/git-identity.ts:21-31`, the two in
   `src/guest/audit/process-audit.ts:26-45`.
3. `src/guest/runtime/log.ts`: add `export function currentTask(): string | undefined` (`context.getStore()?.task`).
4. `src/guest/boot/runner.ts`: `RunnerOptions` (51-67) gets
   `heldUp?(title: string, from: number, to: number): { readonly ms: number; readonly by: readonly string[] }`.
   `TaskOutcome` (19-25) gets `readonly ownMs?: number` and `readonly heldBy?: readonly string[]`. In `finish`:
   `const held = this.o.heldUp?.(d.title, began, began + ms)`; when `held && held.ms >= 100`, `ownMs = Math.max(0, ms -
   held.ms)` and the trace becomes `[3/9] Tool commands: done in 21.4s (21.3s of it held up by Claude settings)`;
   otherwise `ownMs = ms` and the line is unchanged.
5. `src/guest/boot/progress-view.ts:166-177`: "slowest" sorts and prints `o.ownMs ?? o.ms` (filter on the same value
   against `SLOW_MS`, line 112).
6. `src/guest/boot/boot.ts` `foreground()` (264-292): before `new BootRunner`, create a `StallLedger`; `onBlocking((what,
   from, to) => { const owner = currentTask() ?? null; ledger.add({ from, to, owner, what }); record('Blocked every
   task for ' + duration(to - from) + ': ' + what + (owner ? ' (' + owner + ')' : '')); })`; `const stop =
   watchLoop({ now: Date.now, stalled: (from, to) => { ledger.add({ from, to, owner: null, what: null });
   record('Event loop frozen for ' + duration(to - from) + ' (unnamed blocking work)'); } })`; pass `heldUp: (t, f, e) =>
   ledger.heldUp(t, f, e)`. Call `stop()` and `onBlocking(null)` after the background run finishes in `run()` (and on
   failure).
7. Per-step trace in the toolchain scheduler (`src/guest/toolchains/step-scheduler.ts`, pure, keep it pure):
   `RunOptions` (21-30) gets `trace?(e: { step: string; phase: 'started' | 'done'; ms?: number; slotWaitMs?: number })`.
   In `run()` (109-142) record the time a step became ready (after its `after` and fetch), the time it got a slot, and
   the end; emit `started` and `done`. Boot passes `trace` in `toolchains()` (`boot.ts:450-472`) formatting
   `Step Visual Studio: done in 3.1s (waited 4.0s for a slot)` with `record()`. Background runs (`split.ts:51`) pass none.
8. `src/guest/runtime/pools.ts` `runInstaller` (34-53): note `Date.now()` before `installer.run`, and inside the work
   callback, when the wait was 1 s or more, `log(path.basename(file) + ': waited ' + duration + ' for another
   installer')` (import `duration` from `../boot/runner.js`; runner.ts is pure).

**Tests.** `boot-runner` suite (`src/selftest/boot-runner.test.ts`):
- `StallLedger`: an owner's own stall is not subtracted from its own task; another owner's is; a null-owner stall
  overlapping an attributed one is dropped; two disjoint stalls add up; `by` order and the `unnamed blocking work` name.
- Runner with fake `now` and a stub `heldUp` returning `{ ms: 19000, by: ['B'] }`: the trace line contains
  `held up by B` and the outcome's `ownMs` is `ms - 19000`; without `heldUp` the line is unchanged (existing tests stay
  green).
- `watchLoop` with a fake clock driven by the test (call the tick through a small injected `setInterval` stub, or block
  the loop with a 700 ms busy-wait once): `stalled` is called once with a span >= 600 ms.
- Scheduler `trace`: with `parallel` 1 and two independent steps, the second step's `done` event has
  `slotWaitMs > 0`; events come `started` before `done` for each step.
`boot-console` suite: a final report whose outcomes carry `ownMs` sorts "slowest" by `ownMs`.

**Acceptance.** All suites pass. In the owner's next real boot log the four stage-1 tasks no longer share one
"done in" value, `Blocked every task for 16.9s: copy plugins (Claude settings)` (or similar) appears, and each toolchain
step has a `Step ...: done in` line.

**Pitfalls.** stalls.ts and step-scheduler.ts must stay pure (layout suite). `timedSync` must not import log.ts
(process.ts is imported by pure helpers). The watchdog interval must be `unref()`ed or the dry run never exits.

---

## Package 1 - Claude settings and claude-mem without freezing the boot (~20 s)

**Goal.** Copy `skills`, `commands`, `plugins` with an async mirror that only copies what changed; restore claude-mem
async. Today the 21 s freeze delays `network` and therefore `toolchains`.

**Changes.**
1. `src/guest/setup/claude-profile.ts` `syncClaudeProfile` (75-113) becomes
   `export async function syncClaudeProfile(credentials?: string): Promise<void>`. Replace lines 99-101 (`safeRemove` +
   `fs.cpSync`) for folders with `await heavy.run(() => robocopyAsync(from, to, { mirror: true }))` (import `heavy`
   from `../runtime/pools.js`); single files keep `fs.copyFileSync` (small). Keep everything else (KEEP_SANDBOX_COPY,
   overwrite, credentials, `fixPluginPaths`, `mergeMcpServers`) unchanged and in the same order. Mirror semantics equal
   today's "removed on this PC goes here too".
2. `src/host/profile/claude-profile.ts:139-143`: add `preserveTimestamps: true` to the `fs.cpSync` options so staged
   files keep their mtimes and robocopy skips unchanged ones on the next boot (today every staged file is new).
3. `src/guest/setup/claude-mem.ts` `restoreClaudeMem` (22-47) becomes async: line 36 `fs.cpSync` ->
   `await fs.promises.cp(..., { recursive: true })`; line 45 `robocopy(...)` -> `await heavy.run(() =>
   robocopyAsync(claudeMemPaths.store, claudeMemPaths.local))`. Leave `saveClaudeMem` (daemon) alone here.
4. `src/guest/boot/boot.ts:389`: `claudeMem: () => restoreClaudeMem()` stays (it now returns a promise).
5. Add the shared helper `robocopyAsync` (see "Shared helpers") if missing.

**Tests.** `guest-boot` suite, section "Claude state copied in" / "second boot" (`src/selftest/guest-boot.test.ts:78-125`):
- After the first boot, record `mtimeMs` of `state/claude/commands/review.md`; boot again with the same launch folder;
  check the mtime is unchanged (only what changed is copied).
- Delete `claude-profile/commands/review.md` from the launch folder, boot again: it is gone from `state/claude/commands`
  (mirror).
- Existing checks (settings, commands, plugin manifest paths, MCP merge) stay green.
Find the fixture's host Claude folder through the suite's `f` helpers (**UNVERIFIED** where it lives); if a host test
for `stageClaudeProfile` exists, add a check that a staged file's mtime equals its source's.

**Acceptance.** Real boot: no `Blocked every task` line for Claude settings; `Private-network blocking` own time
~4 s; `Developer tools` starts before t = 10 s.

**Pitfalls.** `heavy.run` inside a task that already holds a pool throws: `claudeProfile` and `claudeMem` hold none.
`/MIR` deletes files in the destination that the source lacks: only use it on the three mirrored folders, never on
`claudeDir` itself. Keep `/XJ` (no junctions followed). The Claude folder is on the mapped data disk: robocopy writes
in place (no rename-over), which mapped folders allow.

---

## Package 2 - Epic Games Launcher and DirectX after the agent starts (~40-48 s, Unreal projects)

**Goal.** The launcher MSI (38 s every boot) and the DirectX End-User Runtime (~10-17 s every boot, unlogged) leave the
foreground. They still install every boot, after the gate, like Visual Studio's first install.

**Verified facts.** `setupUnreal` (`src/guest/toolchains/native/unreal.ts:92-148`) runs, in order: `installDirectX`
(54-65), `ensureLauncher` (`src/guest/toolchains/engines/epic-launcher.ts:68-78`), `placeEngines` (88-101),
`restoreLauncherItems`, `ensureDebuggers`, the VS check, status and summary. Nothing in 'Unreal engines'
(`engines/unreal-engines.ts:155-...`) or Rust needs the launcher program. `runSplit` / `backgroundNames` make every step after a
background step background too (`src/guest/toolchains/split.ts:9-20`), so the new step must come **after** what stays
in the foreground, not before it.

**Changes.**
1. `src/guest/toolchains/native/unreal.ts`:
   - `fetchDirectX` (48-52) is renamed `fetchUnrealInstallers` (same body: DirectX redist when missing, then
     `fetchLauncher()`).
   - `setupUnreal`: remove the `installDirectX` call (102) and the `ensureLauncher` call (103). Keep `placeEngines` and
     `restoreLauncherItems` (they write settings before anyone opens the launcher). The status update writes
     `launcher: { installed: false, exe: null, ...place fields }` (the new step fills it later). The summary line
     (137-147) drops `, DirectX End-User Runtime` and `, Epic Games Launcher`. The dry-run line (98) becomes
     `(dry run) would check the Unreal tools`.
   - New `export async function setupUnrealInstallers(env: ToolEnv, config: Toolchains['unreal'], ctx: ToolCtx):
     Promise<void>`: dry run -> `log('(dry run) would install the DirectX End-User Runtime and the Epic Games
     Launcher')` and return. Else: `log('Installing the DirectX End-User Runtime ...')` before `installDirectX` (only when
     it is missing), wrapped in `part(...)`; `const launcher = await part('the Epic Games Launcher', ensureLauncher,
     null)`; then again `placeEngines(config.persistEngines)` and, when `persistEngines`, `restoreLauncherItems()`
     (the MSI may reset them: **UNVERIFIED**, so redo them); then `rewriteLauncherFiles(ctx)` (below);
     `updateUnrealStatus((s) => ({ ...s, launcher: { ...s.launcher, installed: launcher !== null, exe: launcher } }))`;
     `env.summary.push('unreal installers: DirectX End-User Runtime' + (launcher ? ', Epic Games Launcher' : ''))`.
2. `src/guest/toolchains/engines/unreal-engines.ts`: new
   `export function rewriteLauncherFiles(ctx: Pick<ToolCtx, 'pcInstalls'>): void` = the try/catch body of
   `registerEngines` lines 122-127 with `sandboxEngines(ctx)` as the engines (no registry script). Do **not** import
   `native/unreal.ts` from here (`epic-launcher.ts` is imported by `unreal-engines.ts`; a cycle fails the layout suite).
3. `src/guest/toolchains/plan.ts`: the 'Unreal' step (103-110) uses no `fetch`. Insert right after 'Unreal engines'
   (113-118):
   ```ts
   {
     name: 'Unreal installers',
     enabled: unreal && config.unreal.acceptLicense,
     shared: true,
     after: ['Unreal engines'],
     background: deferred,
     ...ahead(() => fetchUnrealInstallers(config.unreal)),
     install: (env) => setupUnrealInstallers(env, config.unreal, ctx),
   },
   ```
   (`deferred` is already false with a VPN, allowOnly, a dry run, and during a session: then it stays foreground.)
4. Docs: docs/configuration.md (or wherever toolchains.unreal is described; search `docs/` for "Epic Games Launcher")
   says the DirectX runtime and the launcher install in the background after the agent starts.

**Tests.** `boot-runner` suite next to the existing split tests (`boot-runner.test.ts:540-580`): steps `Visual Studio`,
`Unreal` (after VS), `Unreal engines` (after Unreal), `Unreal installers` (after Unreal engines, background), `Rust`
(after Unreal): `backgroundNames` is exactly `{ 'Unreal installers' }`; with `runSplit` and a gate, `Rust` and
`Unreal engines` finish before the gate opens and `Unreal installers` only after it; the merged summary keeps plan order.

**Acceptance.** Real boot of an Unreal project: `Developer tools` ~15-25 s; "Still installing in the background:
Unreal installers" in the final report; the log later shows `[background] Visual Studio and what needs it: done` with
`Installing the Epic Games Launcher ...` inside it; `run\unreal-status` (or the web Unreal page) shows the launcher
installed after that.

**Pitfalls.** The background run re-persists the environment and rewrites the guide (`boot.ts:537-573`): that now
happens every boot for Unreal projects (a few seconds of background work, expected). A project that joins before the
background step finishes runs the shared step itself in the daemon (no reuse yet): `ensureLauncher` returns early when
the program exists, and `runInstaller` retries exit 1618 when two MSIs collide (`pools.ts:34-53`). `updateUnrealStatus`
is a read-modify-write: only change the `launcher` field in the new step.

---

## Package 3 - Stage 1 off the critical path, helpers compiled early (~3-5 s)

**Goal.** `ptyhost`, `audit`, `desktop`, `browserGpu` become async so `network` starts as soon as the session host
exists; C# helpers compile in the background from the first second.

**Changes.**
1. Add `ensureCompiledAsync`, `warmHelpers` (csc.ts) and `execResultAsync`, `execOutputAsync` (process.ts) per
   "Shared helpers".
2. `src/guest/boot/boot.ts` prelude (`foreground()`, after `installPools()` at 274): when `isWin && !dryRun`, call
   `warmHelpers([...(session.attach.enabled ? ['ptyhost'] : []), 'pathsync', 'gitshim', 'openssl', 'memgov',
   ...(session.clipboard ? ['clipboardbridge'] : [])])` (order matters: ptyhost first). **UNVERIFIED:** the exact
   condition under which the daemon starts the clipboard bridge; mirror it from `src/guest/daemon/clipboard.ts`.
3. `src/guest/sessions/pty-host.ts`: add `export function ensurePtyHostAsync(): Promise<string>` (=
   `ensureCompiledAsync('ptyhost')`). `boot.ts:352-354` becomes `ptyhost: async () => { if (...) this.ptyHost = await
   ensurePtyHostAsync(); }`.
4. `src/guest/setup/desktop.ts:13-22`: `export async function applyPersonalization(): Promise<void>`; line 16 ->
   `await execAsync(SYSTEM.reg(), [...], { stdio: 'ignore' })`; line 20 -> `await runScriptAsync(...)`.
5. `src/guest/setup/browser-gpu.ts:14-21`: async; each `exec` -> `await execAsync(..., { stdio: 'ignore' })` (in series).
6. `src/guest/audit/process-audit.ts:24-47` `enableProcessAudit` async; both `spawnSync` -> `await spawnAsync(...)`
   (`shared/download`), in series. (The collector at 50-91 is Package 6.)
7. `src/guest/setup/shell-path.ts:13`: `await ensureCompiledAsync('pathsync')`.

**Tests.** The dedupe goes through a new pure helper `export function onceEach<K, V>(make: (k: K) => Promise<V>): (k:
K) => Promise<V>` in `src/shared/concurrency/once-each.ts` (exported from its `index.ts`; csc.ts cannot be imported by
tests because it imports runtime paths). `boot-runner` suite: two calls with the same key run `make` once and share the
promise; a rejected promise is forgotten so the next call tries again. `layout` suite unchanged. Live (Windows only, existing live-test pattern): compiling the same helper in
two processes at once leaves one working exe (optional; mark skipped off Windows).

**Acceptance.** Real boot: the four stage-1 tasks report different own times, `Private-network blocking` starts
under 1.5 s after main.js.

**Pitfalls.** `warmHelpers` must never use a pool (nested-pool throw when a toolchain step awaits a helper inside a
`heavy` slot). csc is CPU heavy: warm one at a time. Keep the sync `ensureCompiled` for callers not yet converted.

---

## Package 4 - Environment, git config and agent start trimmed (~4-5 s)

**Goal.** Shorten the end of the critical path: `env` -> `agentProvision` -> `session`.

**Changes.**
1. Shell start-up PATH as its own task. `src/guest/boot/graph.ts`: add after `env` (line 126)
   `{ id: 'shellPath', stage: 3, title: 'Shell start-up PATH', after: ['toolchains'], critical: false, writes: [],
   reads: [] }` and add `'shellPath'` to `hooksPreAgent.after` (231-257). `boot.ts`: remove line 507 (`await
   soft('Shell start-up PATH', installShellPath)`) and add `shellPath: () => installShellPath()` to `tasks()`. Verified:
   `sandbox/scripts/install-shell-path.ps1` writes only profile files and the cmd `AutoRun` value (line 57), never the
   Environment key, so it may run beside `set-machine-environment.ps1`.
2. `src/guest/setup/git-identity.ts:12-32`: `export async function setupGitConfig(env): Promise<void>`; the three
   `spawnSync` become `await spawnAsync(git, [...], { env: rest, stdio: 'ignore' })` **in series** (git locks
   `.gitconfig`; parallel writes fail).
3. Agent `putOnPath` (`src/guest/agents/agent-installer.ts:115-119`): new in `src/guest/setup/environment.ts`
   `export async function addMachineEnvironmentAsync(vars, dirs, additive = false): Promise<void>` (body of 137-146
   with `runScriptWithJsonAsync`), and a module-level `const persistedDirs = new Set<string>()` that
   `persistEnvironment` (97-130) fills with the lower-cased PATH entries it wrote. `addMachineEnvironmentAsync` drops
   dirs already in `persistedDirs` and returns without running the script when no vars and no dirs are left.
   `putOnPath` becomes async and awaits it; `provision` (132-147) chains it with `.then(() => putOnPath(...))`.
4. `linkHarnessProfile` (`src/guest/agents/profile-links.ts:47-49`, called at `agent-installer.ts:140`): add
   `linkHarnessProfileAsync(name, harness): Promise<void>` that skips agents already linked by
   `linkProfileDirsAsync` in this process (keep a module `Set<string>` of agent names linked successfully). Verified:
   `session.agentProfileDirs` holds every harness's `home.profileDirs` (`src/host/launch/session-file.ts:112-116`), so
   at boot it is always a repeat. `provision` starts with `linkHarnessProfileAsync(...).then(() => this.install(...))`.
5. Leave the agent update check where it is (moving it before the VPN would send traffic outside the tunnel; it costs
   ~0.6 s).

**Tests.** `boot-runner` suite graph checks: `shellPath` comes after `toolchains`, before `hooksPreAgent`; `env` no
longer depends on it; the existing "session depends transitively on every foreground task" check covers the rest.
`setup` suite (or wherever environment helpers are tested; search `src/selftest` for `addMachineEnvironment`): with
`persistedDirs` containing a dir, `addMachineEnvironmentAsync({}, [dir])` does not run the script (inject the script
runner, or test the pure filter `remainingDirs(dirs, persisted)` you extract for it).

**Acceptance.** Real boot: `Environment` own time ~2.5 s, `Agent install` ~1 s, no `Blocked every task` line from
git config.

**Pitfalls.** The daemon is another process: its `persistedDirs` is empty, so it keeps today's behaviour. Do not make
`shellPath` critical (today it is `soft`).

---

## Package 5 - Toolchain scheduler: explicit locks, locks before slots, critical steps first (~3-6 s)

**Goal.** Visual Studio no longer waits ~4 s for a slot behind Git/Node/Python; Visual C++ runtime no longer queues
behind Visual Studio by accident; a step waiting for a lock no longer holds one of the 3 slots.

**Verified.** `exclusive` keys on the first word of the name (`step-scheduler.ts:160-176`): 'Visual Studio' and 'Visual
C++ runtime' share `visual`. The lock is taken **inside** the slot (`step-scheduler.ts:126-132`). `PARALLEL = 3`
(line 19). Steps reach the slot loop in plan order, and plan order is PATH order (cannot be changed).

**Changes.**
1. `src/guest/toolchains/step.ts`: `ToolchainStep` gets `readonly lock?: string` ("steps with the same lock never run
   at once, in any run; default: the name").
2. `src/guest/toolchains/plan.ts:83`: the Node step gets `lock: 'node'` (its name carries the version). Search the plan
   for any other step whose name varies; none found besides Node.
3. `step-scheduler.ts`:
   - `exclusive(key, work)` takes the key, not the name; key = `(s.lock ?? s.name).toLowerCase()`.
   - Order inside `run()`: deps -> fetch -> **lock** -> slot -> install -> free slot -> free lock.
   - Rank = number of steps that depend on it, directly or transitively, within this run (compute once at the top of
     `run()`). Waiters become `{ rank: number; wake: () => void }[]`; a freed slot wakes the highest rank (ties: first
     come). Before a step first asks for a slot it yields one macrotask (`await new Promise((r) => setImmediate(r))`)
     so that ready steps queue together and the ranks decide.
4. Keep `PARALLEL = 3` (memory safety; the owner's crash rule).

**Tests.** `boot-runner` suite: parallel 1, steps A (no dependants) and B (C depends on B), both ready: B starts first.
'Visual Studio' and 'Visual C++ runtime' with parallel 2 overlap. 'Node 20' and 'Node 22' with `lock: 'node'` never
overlap. Two steps with one lock plus a third step, parallel 2: the third runs while the second waits for the lock.
Existing scheduler tests (merge order equals plan order whatever finishes first) stay green.

**Acceptance.** Package 0's step trace: `Step Visual Studio: started` within ~0.5 s of `Developer tools: started`.

**Pitfalls.** step-scheduler.ts is pure (no runtime imports). A lock held while waiting for a slot cannot deadlock (slot
holders already own their locks), but never take the slot before the lock again. Do not reorder `plan()`.

---

## Package 6 - Network task and process audit without blocking (~2-3 s)

**Goal.** The firewall's ~15 netsh runs, `route print`, `ipconfig /all`, `set-dns-servers.ps1` and the audit's
wevtutil polls stop freezing the boot and the daemon.

**Changes.**
1. `src/guest/network/firewall.ts`: add `export async function runAsync(commands: string[][]): Promise<void>` (same
   rules as `run`, 108-114, with `execResultAsync(SYSTEM.netsh(), c)`); `discoverExemptIps` (28-44) async with
   `execResultAsync`; `applyDns` (205-214) async with `execResultAsync(SYSTEM.powershell(), scriptArgs(...))`;
   `applyAttachRule` and `applyNetworkPolicy` await them. Keep the sync `run` export for its two other callers until
   they convert: `src/guest/network/allow-only.ts:9` and `src/guest/vpn/vpn.ts:26`; convert `allow-only.ts` here too
   (its `spawnSync(SYSTEM.reg(), ...)` at line 76 -> `execResultAsync`), since it sits between `toolchains` and `env`
   when allowOnly is on. Leave vpn.ts for Package 9.
2. `src/guest/audit/process-audit.ts:50-91`: `newestRecord` and the collector's `pass` use `execResultAsync(wevtutil(),
   ..., { maxBytes: 64 * 1024 * 1024 })`; `pass` must not overlap itself (skip a tick while one runs).

**Tests.** `network` suite: the dry-run firewall plan output is unchanged (existing checks). Add a unit test for the
order of `runAsync`: a failing non-delete command throws with the same message format as `run`; a failing `delete` is
ignored (inject the runner, or extract the pure decision `netshFailed(command, status)` and test that).

**Acceptance.** Real boot: `Private-network blocking` own time ~2-4 s with no `Blocked every task` lines from netsh.

**Pitfalls.** Keep the order of the rule groups and the two internet checks exactly (security: the LAN block must be
in before downloads start; `toolchains` still comes after `network`). Never run netsh commands in parallel.

---

## Package 7 - The daemon serves its first request at once (~2-5 s to the first session)

**Goal.** `src/guest/entries/daemon.ts:24-36` compiles up to three helpers synchronously (live folders `bindmount`,
clipboard `clipboardbridge`, governor `memgov`) and polls wevtutil before `new Daemon().start()`. The host's first
session request waits for all of it. (This time is not in "Ready in"; it is time to the agent when the host opens the
session itself, as in the measured boots.)

**Changes.**
1. `entries/daemon.ts`: order becomes `installPools()`, `adoptBootSecrets()`, log, `safely('leftover processes',
   ...)`, `new Daemon().start()`, then the other starters. Each starter that compiles becomes async and is started with
   `void x().catch((e) => warn(...))` inside `safely` semantics.
2. `src/guest/governor/governor.ts:59`: `ensureCompiledAsync('memgov')`; `governor.start()` returns a promise; start it
   **first** among the async starters (memory protection must not wait behind the others; owner's crash rule).
3. `src/guest/daemon/clipboard.ts:16`: `await ensureCompiledAsync('clipboardbridge')`.
4. `src/guest/daemon/live.ts:23,41`: `spawnSync` -> `execResultAsync`, `ensureCompiled` -> `ensureCompiledAsync`;
   callers await (**UNVERIFIED**: read its callers in `daemon/live-folders` handling and keep their order).
5. `src/guest/daemon/sessions.ts:186` and `src/guest/sessions/viewer.ts:10`: use the async compile (warm from Package
   3, so this is a cache hit).
Prerequisite: Package 3's `ensureCompiledAsync` / `warmHelpers` (the boot prelude warms `memgov` and
`clipboardbridge`).

**Tests.** `live-daemon` suite (live, Windows): the first request is answered before the governor reports started
(or: the daemon answers a ping within 2 s of spawn). Existing live suites stay green (run twice before calling a
failure real).

**Acceptance.** Real boot: in `daemon-*.log`, "Session daemon started" to the first session request handled < 1 s.

**Pitfalls.** `sweepLeftovers` stays before the request loop. An unhandled rejection in a starter must be caught
(the daemon logs and continues by design: `entries/daemon.ts:21-22`).

---

## Package 8 - Small ones (~2 s together)

Each item is independent; one agent may do all three.

1. **Unity Hub downloads before it checks the install** (`src/guest/toolchains/engines/unity-hub.ts:17-35`): move the
   `signedInstaller(...)` call inside the `ensurePersisted` install callback, so an installed Hub costs no network.
   The address itself returns HTTP 404 in every boot log; do **not** guess a new URL: report it to the owner. Caching
   the failure for a day is a behaviour change: not built (owner decision).
   Test: `unity-setup` or `persisted-installs` suite: with the marker present, the install callback (and so the
   download) never runs (inject a fake `signedInstaller` or assert through `ensurePersisted` deps).
2. **trust.cmd** (`sandbox/boot/trust.cmd:7-34`, ~27 `reg.exe` runs before the window): move every `reg add` into one
   static file `sandbox/boot/trust.reg` (Windows Registry Editor Version 5.00, CRLF, same keys/values/types; HKLM and
   HKCU both) and run `reg import "%~dp0trust.reg" >nul 2>&1` once; keep the `set SEE_MASK_NOZONECHECKS=1` line and the
   `netsh` line as they are. Check the launch generator copies `sandbox/boot/*` (search `src/host/launch` for
   `trust.cmd`) and that `.gitattributes` gives `.reg` CRLF.
   Test: `generate` suite: the launch folder contains `sandbox\boot\trust.reg`; a pure check that every value
   `trust.cmd` set before is present in trust.reg (list them in the test).
3. **Skip the Visual C++ runtime installer when the DLLs are there** is already done (`vcruntime.ts:35`). Nothing to
   build; the audit's "keep the DLLs on the data disk" changes how it is installed: not built.

---

## Package 9 - Lint rule: no blocking call in boot tasks or the daemon (structural; 0 s now, keeps the gains)

**Goal.** ESLint refuses synchronous process and copy calls in `src/guest/**` (boot tasks and the daemon live there),
with an explicit, shrinking debt list. Can land any time after Package 0; if it lands before Packages 1-7, each of those
removes its files from `BLOCKING_DEBT`.

**Rule (in `eslint.config.mjs`).** ESLint 9.39 / typescript-eslint 8.71 (package.json). `no-restricted-imports`
patterns accept `regex` together with `importNames` in ESLint 9 (**UNVERIFIED for 9.39.5**: prove it with a deliberate
violation, see acceptance).

```js
const BLOCKING =
  'Blocks the event loop: every boot task and the daemon stall. Use the async variant (docs/design/boot-speed.md).';
const BLOCKING_IMPORTS = [
  { regex: '^node:child_process$', importNames: ['spawnSync', 'execSync', 'execFileSync'], message: BLOCKING },
  { regex: '^node:fs$', importNames: ['cpSync'], message: BLOCKING },
  {
    regex: String.raw`(^|/)runtime/process(\.js)?$`,
    importNames: ['exec', 'execOutput', 'runScript', 'runScriptWithJson', 'scriptOutput', 'robocopy', 'copyNode'],
    message: BLOCKING,
  },
  { regex: String.raw`(^|/)runtime/csc(\.js)?$`, importNames: ['ensureCompiled'], message: BLOCKING },
  { regex: String.raw`(^|/)(signature|installers)(\.js)?$`, importNames: ['signedBy', 'signatureOf'], message: BLOCKING },
  { regex: String.raw`(^|/)tool-env(\.js)?$`, importNames: ['versionOf'], message: BLOCKING },
  { regex: String.raw`(^|/)setup/environment(\.js)?$|^\./environment(\.js)?$`, importNames: ['addMachineEnvironment', 'withRegistryPath'], message: BLOCKING },
  { regex: String.raw`(^|/)profile-links(\.js)?$`, importNames: ['linkProfileDirs', 'linkHarnessProfile'], message: BLOCKING },
];
```
- Replace the guest block (`eslint.config.mjs:94-97`) with one that sets `no-restricted-imports` to the boundary pattern
  of `forbid('host', 'cli', 'sync', 'selftest', 'app')` **plus** `BLOCKING_IMPORTS` (a later block for the same files
  replaces the rule, it does not merge), and `no-restricted-properties: ['error', { object: 'fs', property: 'cpSync',
  message: BLOCKING }]`.
- A following block `{ files: [...BLOCKING_ALLOWED, ...BLOCKING_DEBT], rules: { 'no-restricted-imports':
  forbid('host', 'cli', 'sync', 'selftest', 'app'), 'no-restricted-properties': 'off' } }`.
- `BLOCKING_ALLOWED` (synchronous by design; one comment each in the config):
  `src/guest/runtime/process.ts`, `src/guest/runtime/csc.ts` (they define the sync variants for command entry points),
  `src/guest/entries/gitguard.ts` (the git shim proxies one git call and its exit code),
  `src/guest/agents/claude-user.ts` (the interactive `claude-user` command), `src/guest/setup/hooks.ts` (hooks inherit
  the terminal; the runner runs them exclusive), `src/guest/daemon/idle-shutdown.ts` (shuts the sandbox down),
  `src/guest/devtools/**` (sbx-* commands run by `tool.js`; **UNVERIFIED**: confirm nothing in boot or the daemon
  imports them beyond `devtools/registry.ts` names, else move that file to the debt list).
- `BLOCKING_DEBT` (today's violations; each later package deletes its own entries; nobody adds to it). From the
  verified greps (raw sync calls and sync wrapper imports):
  - Package 1: `src/guest/setup/claude-profile.ts` (cpSync :101), `src/guest/setup/claude-mem.ts` (cpSync :36,
    robocopy :45).
  - Package 3: `src/guest/sessions/pty-host.ts` (:11), `src/guest/setup/desktop.ts` (:16, :20),
    `src/guest/setup/browser-gpu.ts` (:19), `src/guest/setup/shell-path.ts` (:13).
  - Package 4: `src/guest/setup/git-identity.ts` (:21-31), `src/guest/agents/agent-installer.ts` (:118 via
    addMachineEnvironment, :140 via linkHarnessProfile), `src/guest/agents/profile-links.ts` (:39).
  - Package 6: `src/guest/network/firewall.ts` (:24, :31, :41, :208), `src/guest/network/allow-only.ts` (:76),
    `src/guest/audit/process-audit.ts` (:26, :31, :51, :68).
  - Package 7: `src/guest/governor/governor.ts` (:59), `src/guest/daemon/clipboard.ts` (:16), `src/guest/daemon/live.ts`
    (:23, :41), `src/guest/daemon/sessions.ts` (:186 via ensurePtyHost), `src/guest/sessions/viewer.ts` (:10).
  - Package 10 (burn-down): `src/guest/setup/environment.ts` (:142, :161), `src/guest/setup/github-token.ts` (:28,
    :64), `src/guest/daemon/project-provisioner.ts` (:140), `src/guest/databases/sbx-db.ts` (:60),
    `src/guest/databases/database-server.ts` (:10), `src/guest/agents/local-state.ts` (:215),
    `src/guest/apps/shortcuts.ts` (:33), `src/guest/toolchains/tool-env.ts` (:25), `src/guest/toolchains/languages/go.ts`
    (:54), `src/guest/toolchains/languages/ruby.ts` (:77), `src/guest/toolchains/languages/node.ts` (:101, :107),
    `src/guest/toolchains/languages/php.ts` (:86), `src/guest/toolchains/managers.ts` (:88),
    `src/guest/toolchains/runtimes.ts` (:47), `src/guest/toolchains/native/cpp.ts` (:31, :40, :55),
    `src/guest/toolchains/native/rust.ts` (:66), `src/guest/toolchains/native/rust-extras.ts` (:61, :74, :82, :106),
    `src/guest/toolchains/native/debuggers.ts` (:20), `src/guest/toolchains/native/dotnet.ts` (:85, :128, :151),
    `src/guest/toolchains/native/mesa.ts` (:112, up to 30 s), `src/guest/toolchains/native/msvc/environment.ts` (:75),
    `src/guest/toolchains/native/msvc/packages.ts` (:103), `src/guest/toolchains/native/visual-studio.ts` (:97),
    `src/guest/toolchains/signature.ts` (:10), `src/guest/toolchains/fivem/fivem.ts` (:131, :144),
    `src/guest/toolchains/steam/client.ts` (:26, :33, :52), `src/guest/toolchains/steam/steamcmd.ts` (:14),
    `src/guest/toolchains/tools/cli.ts` (:77), `src/guest/toolchains/tools/git.ts` (:56, :143, :157),
    `src/guest/toolchains/tools/vscode.ts` (:30), `src/guest/vpn/openvpn.ts` (:31), `src/guest/vpn/vpn.ts` (sync `run`
    from firewall, :26).
  Run `npm run lint` after writing the lists: every remaining error is a file missing from a list; add it to
  `BLOCKING_DEBT` with its line numbers in a comment (the greps above may have missed indirect sync wrappers).
- Known gaps, written as a comment next to the rule (not caught; out of scope): `copyTreeTolerant`
  (`src/shared/io/copy-tree`) in `saveClaudeMem` (daemon tick), recursive `fs.rmSync`/`safeRemove` of big trees,
  `folderSize` in `toolchains/persisted.ts:115-140` (fresh installs only).
- CLAUDE.md, "Hard rules": one line: "Boot tasks and the daemon never block: ESLint refuses spawnSync/execSync/cpSync
  and the sync wrappers in src/guest (`BLOCKING_DEBT` only shrinks)."

**Tests.** None in selftest (lint is the gate). Acceptance proves the rule works.

**Acceptance.** `npm run lint` passes. Then, without committing: add `import { spawnSync } from 'node:child_process';`
and a call to `src/guest/boot/boot.ts`, and `import { execOutput } from '../runtime/process.js'` to
`src/guest/setup/headroom.ts`; `npx eslint src/guest/boot/boot.ts src/guest/setup/headroom.ts` must report both with
the BLOCKING message; revert. Also check a pure RegExp `.exec(` call is not flagged (it is a member call, not an
import).

**Pitfalls.** The second block must keep the boundary pattern or the allow-listed files lose the architecture check.
`import type` from `node:child_process` (e.g. `SpawnSyncOptions` in process.ts) is fine there (allow-listed).
`versionOf` also exists in `src/guest/agents/agent-files.ts:99` (pure text parser): the tool-env regex must not match
`agent-files`.

---

## Package 10 - Burn down BLOCKING_DEBT (1-5 s spread over toolchain steps; three agents, by folder)

Do after Package 9. Each agent takes one group, converts every call to its async variant (`execOutputAsync`,
`execResultAsync`, `robocopyAsync`, `ensureCompiledAsync`, `signedByAsync` / a new `signatureOfAsync` in
`toolchains/signature.ts` built on `scriptOutputAsync`, a new `versionOfAsync(exe, args?, options?)` in `tool-env.ts`,
a new `copyNodeAsync` in process.ts using `robocopyAsync` then `moveIntoPlace`), makes the callers `await` (most are
already inside async `install` functions), removes the files from `BLOCKING_DEBT`, and keeps behaviour and messages
identical.
- Group A, toolchains/languages + managers + runtimes + tool-env + native/cpp, rust, rust-extras, debuggers, dotnet,
  mesa, msvc, visual-studio.
- Group B, signature + fivem + steam + tools/cli, git, vscode + apps/shortcuts + databases + vpn.
- Group C, setup/environment (`withRegistryPath` is called per daemon session start: make an async variant and convert
  its daemon callers), github-token, project-provisioner, sbx-db, agents/local-state.
Tests: the existing suites for each area (`toolchains`, `steam`, `fivem`, `setup`, `vpn`, `live-daemon`,
`guest-boot`) must stay green; add one test per new async helper where a pure part exists. Pitfall: `dotnet.ts:128`
and `msvc/packages.ts:103` copy big trees during first installs: use `robocopyAsync` inside the `heavy` pool only if the
caller holds no pool (check the call chain; `extractArchive` already holds `heavy`).

---

## Not planned (and why)

- **Agent update check in the background** (audit row "~6 s"): measured 0.65 s now; running it before the VPN would
  send traffic outside the tunnel, and starting the cached version when a newer one exists changes behaviour.
- **Compile the C# helpers on the PC into the launch folder**: crosses the host/guest boundary and the csc.ts security
  note; Package 3's early async compile gets most of the gain.
- **Visual Studio restore in the background**: 3 s here, and Unreal projects build with it at once.
- **MCP server list written three times** (Developer tools, Unreal engines, MCP servers task): ~0.1 s each.
- **PC-side launch steps** (sequential host steps, 250 MB plugin copy per launch, five process-list checks): before
  the sandbox window, outside the guest boot; Package 1 item 2 makes the guest side incremental only.
- **Raising the runner's or scheduler's parallelism**: the sandbox has crashed from memory spikes; the gains above
  come from removing stalls, not from more parallel work.

## Expected result

| Package | Saving on the measured Unreal boot (warm disk) |
| --- | --- |
| 0 Trustworthy times | 0 s (measurement) |
| 1 Claude settings async + incremental | ~20 s (every claude boot with plugins) |
| 2 Epic + DirectX in the background | ~40-48 s (Unreal projects) |
| 3 Stage 1 async, helpers warmed | ~3-5 s |
| 4 Env, git, agent trims | ~4-5 s |
| 5 Scheduler locks and priority | ~3-6 s (projects with Visual Studio) |
| 6 Network and audit async | ~2-3 s |
| 7 Daemon first request | ~2-5 s to the first session (not in "Ready in") |
| 8 Small ones | ~2 s |
| 9 Lint rule | 0 s (keeps the gains) |
| 10 Debt burn-down | 1-5 s |

1m44s -> about 30-38 s to the agent; a non-Unreal claude project from ~45 s to ~20-25 s.
