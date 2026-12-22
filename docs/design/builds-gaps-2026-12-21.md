# Build gaps that 1.40 does not cover (2026-12-21)

Status: plan, for Sonnets. Inputs:

- `.worktrees/notes/build-matrix-2026-12-21.md`: a live matrix in a sandbox that booted a pre-1.39 runtime;
- `builds-all-languages-2026-12.md`: packages A to G, merged or merging for 1.39/1.40;
- measurements made for this doc in the same sandbox.

These share failures in the matrix are 1.39/1.40 work, and they are only re-checked here (section 5):

- MSVC writes zero-filled exes;
- node-gyp fails with LNK1000;
- cargo fails with 1392 and writes zero-filled exes;
- bun fails with EINVAL;
- the debug CRT is missing;
- uv picks its own Python and warns about hard links.

## 1. Node workspaces and monorepos on the share

### 1.1 What was measured (share, `.worktrees/ba2`, a 2-package workspace where `a` requires `b`)

| Manager and setting | Result |
| --- | --- |
| npm 11 workspaces (default) | EPERM symlink |
| npm `file:` dep with `install-links=true` | EPERM symlink (measured earlier, 2026-12-21) |
| pnpm 11, `nodeLinker: hoisted` + `injectWorkspacePackages: true` | fails in `hoistWorkspacePackagesToRoot` (a link); `b` not found |
| pnpm 9.15, hoisted + `inject-workspace-packages=true` | fails in `headlessInstall` (a link); `b` not found |
| yarn 4, `nodeLinker: node-modules` + `nmMode: hardlinks-local` | "Failed with errors" (workspace portals are links); `b` not found |
| **yarn 4, `nodeLinker: pnp`** | **works**: `yarn node packages/a/i.js` prints 42 |
| bun workspaces | the member links need symlinks (guide.ts, 1.40) |

No package-manager setting makes npm, pnpm or bun workspaces work without links. Yarn PnP works, but it changes how
the project resolves modules: no `node_modules`, `yarn node` instead of plain `node`, and editor SDKs. That is a choice
for the project, not something for the sandbox to switch on. It goes in the docs as "works on the share" and nowhere
else.

What does work: links inside a folder that the guest's bind filter redirects to a local NTFS folder.
`build-disk-2026-12.md` section 2.4 measured junctions and rename-over inside a bound folder, and section 2.3 measured
links from the local volume to the share. npm and pnpm on Windows make junctions for directory links, so a bound
`node_modules` is a real NTFS folder in which every manager's links work. The project stays on the share, and the
source of `packages/b` is still read and edited on the share, through the junction.

### 1.2 Decision: bind `node_modules` of a workspace root to a local folder, automatically

When an install starts in a mapped project whose root is a workspace or has a local-path dependency, the root's
`node_modules` is bound in place to a local folder before the manager runs. The target is:

- **build disk on:** `C:\BuildDisk\p\<project>\<rel>\node_modules`, which survives the wipe. This uses the existing
  `diskFolder` from `src/guest/builddisk/plan.ts` and the existing bind bookkeeping, so the disk's shutdown unbinds it.
- **build disk off (the default):** `C:\nvm\local-binds\<fnv1a(guest path)>\node_modules`. It is lost at the wipe and
  the next install refills it from the kept npm, pnpm, yarn and bun caches. The guest's own daemon unbinds it at
  shutdown; the bind dies with the VM anyway.

Host safety (owner's rule: never weaken it):

- nothing is created on the share: no links and no files;
- the PC never mounts, follows or parses anything;
- the share's own `node_modules`, if there is one, is hidden from the guest, not changed;
- the bound folder holds only package-manager output, and a hostile guest gains nothing it did not have;
- the helper refuses any root whose leaf is not exactly `node_modules`, any path with a `.git` part, and any target
  outside `C:\nvm\local-binds\` or `C:\BuildDisk\p\`;
- it never binds a `node_modules` that git tracks files in (the existing `hasTrackedFiles` in
  `builddisk/git-tracked.ts`);
- `.sandbox-config.json` cannot turn any of this on or off. It is not a setting at all: the trigger is only the
  project's shape.

What the owner sees: on the PC, the project's `node_modules` does not change while the sandbox installs (the same as a
build-disk folder today). One boot-summary or guide line says so: "`<project>\node_modules` is on the sandbox disk
(npm/pnpm/yarn/bun workspaces need links, which mapped folders do not allow); this PC keeps its own".

When it binds, decided by `nodeBindTarget(root)`, a pure function:

- `package.json` has `workspaces` (array, or object with `packages`); or
- `pnpm-workspace.yaml` exists; or
- a dependency, devDependency or optionalDependency value starts with `file:`, `link:` or `portal:`, or is a relative
  path (`./`, `../`).

In all other cases it does nothing: a single-package project installs on the share as today, and the PC still sees
its `node_modules`. The root is found by walking up from the cwd to the nearest `package.json` whose folder is a
workspace root, at most 6 levels, and never above the mapped project root. Git worktrees under `.worktrees/` are
their own roots, so each gets its own bind.

What triggers it: the package-manager entry points, so new worktrees made mid-session work too. 1.40's BunShim
(`sandbox/csharp/BunShim.cs`, `runtimes.ts`) is the model:

- one C# 5 shim, `sandbox/csharp/NodePmShim.cs`, copied as `npm.exe`, `npx.exe`, `pnpm.exe`, `yarn.exe` and `bun.exe`
  into `tools\shims\node-pm\`, which goes first on PATH. PATHEXT finds `.exe` before `.cmd`, and the folder comes
  first anyway;
- it reads `argv[0]`'s name and the verb. The install verbs are `install`, `i`, `ci`, `add`, `remove`, `rm`,
  `update`, `up`, `dedupe` and `link`. Bare `pnpm` and bare `yarn` are installs. `bun pm migrate` also counts;
- on an install verb in a mapped cwd, it runs `nodeBindTarget`. That logic lives in C# with a bounded file read:
  `package.json` up to 1 MB, parsed with `JavaScriptSerializer`, only `workspaces` and the dependency maps. Then it
  calls `BuildDisk.exe bind-local <root>\node_modules` (below). Then it runs the real tool. For bun, BunShim's
  lockfile logic runs as today;
- every other verb is pure pass-through. Pass-through costs about 60-85 ms (the LinkShim figure). That is acceptable
  for install verbs, but not for `npx` or `npm run` in tight loops. So the shim decides the verb from the raw command
  line before anything else, and the non-install path does only `CreateProcess` and wait;
- the real tools: `AGENT_REAL_NPM` (nvm's `npm.cmd`), `AGENT_REAL_PNPM` and `AGENT_REAL_YARN` (the corepack shims in
  `tools\bin`), and `AGENT_REAL_BUN`. A `.cmd` real tool is never run with the arguments: node and its script are started (`NodeLauncher.cs`)
  (`%ComSpec% /d /s /c`), with the arguments quoted;
- `AGENT_NODE_BIND=0` stops the bind; the shim then only passes through.

`BuildDisk.exe` gets one verb, `bind-local <virtualRoot>`. It computes the target itself, so the caller cannot choose
it:

- build disk mounted: `<mount>\p\<fnv1a>\...`, the same as `diskFolder`;
- otherwise: `C:\nvm\local-binds\<fnv1a(virtualRoot lowercased)>\node_modules`.

Rules for the verb:

- the leaf of `virtualRoot` must be `node_modules` and the path must not be protected (`IsProtected`, plus the
  `.git` part rule);
- it makes the target folder, then calls `BfSetupFilter`;
- "already mapped" counts as OK;
- it writes `{root, target}` into the same binds record the build disk reads, in its own section (`localBinds`), so
  `daemon/build-disk.ts`'s shutdown unbinds them.

First bind of a root whose share `node_modules` already exists and is not empty: **do not copy it**. It was made
without links and is the broken half-install. The manager refills the local one.

Tests (critical logic only, `src/selftest/node-bind.test.ts`):

1. the `nodeBindTarget` decisions, driven through a fake real tool like `FakeLink.cs`:
   - workspace array, workspace object, pnpm-workspace.yaml, `file:` dep, relative dep → bind;
   - a plain project → no bind;
   - a `package.json` over 1 MB → no bind, and no hang;
   - the walk stops at the mapped project root;
2. `bind-local`'s refusals: a leaf other than `node_modules`, a `.git` part, a protected path;
3. a pass-through verb never calls the binder.

These are pure argument and filesystem checks; `BfSetupFilter` itself runs only in acceptance.

Acceptance, by hand in a sandbox on the share. Each workspace (npm, pnpm 9, pnpm 11, yarn 4 node-modules, bun) must:

- install;
- run `node packages/a/i.js` and print 42;
- run `npm run build` across the workspace.

Also:

- an npm `file:` dependency installs;
- a plain project still writes `node_modules` on the share;
- the PC's `node_modules` is untouched;
- with the build disk on, a second sandbox's `npm install` is a no-op;
- `git status` on the share is clean (nothing new tracked).

### 1.3 Per-manager result after package N

| Manager | Zero-setup result on the share |
| --- | --- |
| npm workspaces and `file:` | works (bound `node_modules`) |
| pnpm 9/10/11 workspaces | works (bound; the global rc/config.yaml from 1.40 stay: local store, hoisted) |
| yarn 4 workspaces, node-modules linker | works (bound) |
| yarn 4, PnP linker | works today, no bind needed (docs only) |
| bun workspaces | works (bound; BunShim keeps writing bun.lock) |

## 2. The cc crate with lld: "undefined symbol c_add"

The matrix shows `c_add.lib` as 1 668 bytes of zeros. The cc crate archives with MSVC `lib.exe`, and on the share
`lib.exe` writes zeros just as `link.exe` does. lld-link then reads an empty archive and reports the symbol missing.
So it is the zero-write, not an lld or archive-format problem: lld-link reads MSVC `.lib` archives, and the same crate
passes locally with lld. The link shim (package A) swaps `lib.exe` as well (`link-shim.ts`, `TOOLS = ['link','lib']`).

No new code. The 1.40 re-run (section 5, row R7) must show `target\...\out\libc_add.a` or `c_add.lib` starting with
`!<arch>`, and `cargo build` passing. If it still fails with the shim in place, the fallback is package C2 (only
then): set `AR_x86_64_pc_windows_msvc` to the shim's `lib.exe` path explicitly in `rust-extras.ts`. That covers a cc
that finds a `lib.exe` outside the shimmed trees through PATH. First check which `lib.exe` cc ran (`CC_ENABLE_DEBUG_OUTPUT=1`).
Do not switch to llvm-lib: Rust ships none, and `rust-lld` has no lib mode by name.

## 3. VS MSBuild.exe cannot open SDK-style net48 projects (MSB4276)

Measured here. The kept VS 2022 17.14 has only `SdkResolvers\Microsoft.Build.NuGetSdkResolver` and
`Microsoft.VC.VcpkgSdkResolver`. The .NET SDK resolver (`Microsoft.DotNet.MSBuildSdkResolver`) is missing, because its
VS component is not in `vs-request.ts`. Results:

- with `MSBuildSDKsPath=tools\dotnet\sdk\10.0.401\Sdks` alone: `MSB4236 Microsoft.NET.SDK.WorkloadAutoImportPropsLocator`;
- with that plus `MSBuildEnableWorkloadResolver=false`: **restore, build and run work** (`n48 ok`).

Decision (package M): install the real resolver, not environment overrides.

- In `src/guest/toolchains/native/vs-request.ts`, add `Microsoft.NetCore.Component.SDK` to the component list when
  `toolchains.dotnet` is on, together with the existing `Microsoft.Net.Component.4.8.SDK`. That component carries the
  `Microsoft.DotNet.MSBuildSdkResolver` folder inside the VS tree, so it is kept on the data disk.
- It also installs a .NET SDK under `C:\Program Files\dotnet`, which is lost at the wipe. To make the resolver use the
  sandbox's own SDK (and honour `global.json`), set `DOTNET_MSBUILD_SDK_RESOLVER_CLI_DIR = tools\dotnet` in
  `dotnet.ts`'s `env.vars`. This is the resolver's documented override.
- A VS already kept without the component: the existing "modify" path of `ensureVisualStudio` must add it once, in the
  background (`lowPriority`). Check how a changed component list is handled today (`vs-request.ts` and `vs-persist.ts`
  marker), and reuse that; no new mechanism.
- **Fallback, only if the component cannot be added to a kept VS** (the worker reports why): set
  `MSBuildEnableWorkloadResolver=false` and `MSBuildSDKsPath=<newest tools\dotnet\sdk\*>\Sdks` **only in** the vcvars
  files the sandbox writes and in the VS Developer environment, never machine-wide. Machine-wide, `MSBuildSDKsPath`
  would pin `dotnet build` to one SDK and break a `global.json` that selects another.
- Test: none (component list and env wiring).
- Acceptance: in a new terminal, VS `MSBuild.exe -restore` builds and runs an SDK-style net48 exe. Also `dotnet build`
  with a `global.json` pinning the other installed SDK channel still works.

## 4. Packages

No version bump or CHANGELOG entry by workers: the entry text goes in the report. Docs text for
`docs/toolchains.md` also goes in the report; the integrator applies it.

| Pkg | Branch | Owns (only these) | Waits on |
| --- | --- | --- | --- |
| **N** node bind | `fix/node-workspaces-bind` | new `sandbox/csharp/NodePmShim.cs`; `sandbox/csharp/BuildDisk.cs` (only the `bind-local` verb and its usage line); `src/guest/runtime/csc.ts` (one registration line); `src/guest/toolchains/runtimes.ts` (the bun shim setup moves into one node-pm shim setup: BunShim's logic becomes a part of NodePmShim, or NodePmShim calls BunShim; the worker picks one and says why); `src/guest/toolchains/languages/node.ts` (PATH and `AGENT_REAL_*` vars); `src/guest/daemon/build-disk.ts` (unbind `localBinds` at shutdown, also when the build disk is off); `src/guest/boot/guide.ts` (replace the workspace sentence); new `src/selftest/node-bind.test.ts`; `src/selftest/fixtures/node-bind/FakePm.cs` | 1.40 merged (BunShim, pnpm config) |
| **M** MSBuild SDK resolver | `fix/vs-dotnet-sdk-resolver` | `src/guest/toolchains/native/vs-request.ts`; `src/guest/toolchains/native/dotnet.ts`; `vs-persist.ts` only if the modify path needs it | none |
| **C2** (only if R7 fails) | `fix/cc-archiver` | `src/guest/toolchains/native/rust-extras.ts` | the 1.40 re-run |

N is the large one. Split it if one Sonnet stalls: N1 is the `BuildDisk.cs` verb plus the daemon unbind, N2 is the
shim plus the guide. N2 calls N1's verb; agree the CLI (`bind-local <virtualRoot>` → exit 0, prints the target) first.

Worker rules, as before:

- C# 5, built with csc;
- no spawnSync in `src/guest`;
- no spawning by bare name;
- no PowerShell or C# in TS strings;
- `npm run build`, `npm test -- --affected` (gate on `ALL TESTS PASSED`), `npm run lint`, `npm run format:check`;
- a heavy-I/O slot for builds;
- no AI attribution.

## 5. The 1.40 re-run checklist

Boot a fresh sandbox from 1.40.x, then work through the steps below. Run every row both locally (`%TEMP%\br\<id>`)
and on the share (`<repo>\.worktrees\br\<id>`), using the matrix's sample projects. Take a heavy-I/O slot for each
heavy row. Delete both folders at the end, throttled.

**0. Pre-checks.** Each one must pass before the rows. Record the output.

- [ ] `sandbox --version` in the guest log says 1.40.x.
- [ ] The kept VS: every `VC\Tools\MSVC\*\bin\Host*\*\link.exe` contains the shim marker, and `link.real.exe` and
      `lib.real.exe` exist (`findstr /m AGENT_LINK_SHIM_BASE`).
- [ ] `echo %CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER%` gives `tools\shims\lld-link.exe`, even in a project with
      rust off. `where cargo` puts `tools\shims\cargo\cargo.exe` first.
- [ ] `tools\bin` has no `cargo`, `cargo.cmd`, `python` or `python.cmd`; the `.disabled` ones are there. The boot
      summary names them.
- [ ] `where bun` puts the bun shim first. `%LOCALAPPDATA%\pnpm\config\rc` and `config.yaml` hold the store at
      `C:\nvm\pnpm-store`. `echo %npm_config_node_linker%` is empty. `YARN_GLOBAL_FOLDER`, `PIP_CACHE_DIR`,
      `UV_LINK_MODE=copy` and `UV_PYTHON_PREFERENCE=system` are set.
- [ ] `XDG_DATA_HOME` is not set in a new terminal.
- [ ] The debug CRT folders are on PATH (`where ucrtbased.dll`, `where vcruntime140d.dll`).
- [ ] No `.dll` under the projects gets a `Zone.Identifier` (build one, then check with
      `Get-Item x.dll -Stream *` from PowerShell).

**Rows.** Each is PASS only if the build passes **and** the product runs:

| Id | Row | Pass when |
| --- | --- | --- |
| R1 | cl `/MD` Release, `/MDd` Debug, `/MTd` | all three exes start with `MZ` and run, on the share and locally |
| R2 | CMake + Ninja + cl (Debug) | configure passes; `baapp.exe` runs and prints 42 |
| R3 | `.vcxproj` Debug with `UseDebugLibraries=true`, and Release | both exes run |
| R4 | node-gyp addon | `require()` of the `.node` works |
| R5 | pip and uv C extension | `import` works; `uv venv` says CPython 3.15.x; no hard-link warning |
| R6 | cargo build, `--release`, test | exes run; `cargo test` passes; the target is under `C:\nvm\cargo-target\` (or the build disk) |
| R7 | build.rs + cc crate | builds; the archive starts with `!<arch>`. If it fails, start package C2 |
| R8 | npm, pnpm 9, pnpm 11 unpinned, yarn 4, bun | install twice, the second one warm; bun writes `bun.lock` on the share; nothing new in `C:\Projects\AgentProjects\.pnpm-store`; no npm `node-linker` warning |
| R9 | workspaces npm, pnpm, yarn, bun, and npm `file:` | **expected FAIL in 1.40**: package N fixes these. Record the error text, then re-run after N |
| R10 | dotnet build, test, publish (net10 + net48) on the share | net48 tests report "Passed: 1", not "No test is available" |
| R11 | VS `MSBuild.exe -restore`, SDK-style net48 | **expected FAIL in 1.40**: package M fixes it |
| R12 | Unreal: one incremental `Build.bat` of a small project on the share | passes; no more than 10 % slower than the 2026-12-20 numbers; the DLL starts with `MZ` |

**Also record, once:**

- cold and warm times per row;
- peak RAM, from `C:\AgentData\logs\memory-*.log`;
- any share-latency spike over 100 ms in that log;
- any hang.

Write the results into `.worktrees/notes/build-matrix-1.40.md` in the matrix's own format. A row that fails, other
than R9 and R11, is a regression in a 1.40 package: report it with the exact error and the package it belongs to.
