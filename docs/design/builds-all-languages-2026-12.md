# Builds in every language: audit and fix plan (2026-12)

Status: done (packages A to G: 1.39.0, except C in 1.40.0). The text below is the plan as written on master 1.38.1. The
owner's top priority: "get builds for all languages working perfectly", together with speed, optimisations and crashes.
It was measured on 2026-12-21 inside a sandbox this tool made: a 1.38.x guest, 32 logical cores, 43 GB of RAM, guest
`C:` 40 GB. The project was `windows-sandbox`, so its toolchain config is the one under test. msvc, cpp, dotnet, bun,
uv, unreal and unity were on. **rust and python were off**, and both came from the persisted tools folder through
`installedToolPaths`.

## 1. Method

Each sample is tiny but real. It was built twice: on the local disk (`%TEMP%\build-audit\<lang>`, **L**) and on the
mapped workspace (`windows-sandbox\.worktrees\build-audit\<lang>`, **W**, which is what agents really do). Every heavy
step took a `wsbx-heavy-N.lock` slot. The times are wall clock. "Peak" is the drop in free RAM during the command,
sampled every 0.5 s, so it is a rough number. Over the whole session the machine's own log peaked at 7.8 GB RAM and
10 GB commit, out of 43/51 GB. Other agents' test runners were running at that time. No pressure event and no
governor action fired (`pressureResponse: false` in this session).

The samples:

- **node**: zod and lodash, with typescript, @types/lodash and esbuild (it has a postinstall script), then `tsc`. Also
  an npm workspace (2 packages) and a `file:` dependency.
- **python**: a setuptools project with one C extension (`PyInit__fast`), installed with pip into a venv, with
  `uv pip`, and built with `uv build`.
- **rust**: a workspace with a `proc-macro` crate, plus a bin crate with `build.rs` that uses serde (derive, so
  serde_derive, syn and proc-macro2) and serde_json.
- **cmake**: a static library and an executable, with `check_include_file_cxx` (a try_compile). Built with Ninja and
  g++ (MinGW), and with Ninja and cl (vcvars64 of the persisted VS 2022 17.14).
- **msbuild**: a `.vcxproj`, Application, v143, Debug|x64.
- **dotnet**: a class library and an xunit test project, `net10.0;net48`.
- Go and Java: not installed in this sandbox (the toolchains are off): not measured.
- Unreal: not rebuilt. `build-disk-2026-12.md` section 2.5 ran a real UBT build in this same sandbox type the day
  before (157 s on the share, UBT found VS). The DLLs it writes on the share are intact
  (`zombie-survival-game\Binaries\Win64\UnrealEditor-*.dll` starts with `MZ`).

## 2. Results

| Sample | L: works / cold / warm | W (mapped workspace): works / cold / warm | Problem |
| --- | --- | --- | --- |
| npm install + tsc | yes / 5.8 s / 4.6 s, tsc 3.8 s | yes / 7.0 s / 6.9 s, tsc 4.8 s | every npm command warns `Unknown env config "node-linker" ... will stop working in the next major version` |
| pnpm 9.15 (pinned) | yes / 2.2 s / 1.1 s | yes / 6.2 s / 3.0 s | the store is `C:\Projects\AgentProjects\.pnpm-store` (the PC's `F:\AgentProjects\.pnpm-store`, outside every project) |
| **pnpm 11.29 (no pin: corepack's default)** | yes | **FAILS** `[ERR_SQLITE_ERROR] disk I/O error` | the store moves to the share root ("cannot be hard linked"), and its SQLite index cannot work on a mapped folder |
| yarn 4.5 | yes / 2.3 s / 0.7 s | yes / 1.3 s / 0.7 s | the cache is `%LOCALAPPDATA%\Yarn\Berry\cache`, so it is lost at every wipe |
| **bun 1.4.3** | yes / 1.0 s / 0.4 s | **FAILS** `EINVAL: Failed to replace old lockfile with new lockfile on disk (NtSetInformationFile)` | `--no-save` works (1.2 s), but then there is no lockfile |
| npm workspaces, `file:` dep | yes / 3.3 s | **FAILS** `EPERM ... symlink` | `npm_config_install_links=true` does not help (npm 11). Only links fix it, and only the build disk can give them |
| pnpm workspace | yes / 7.0 s | FAILS (same SQLite error) | with `pnpm_config_store_dir=C:\nvm\pnpm-store` it **works** ("copied from the store") |
| pip venv + C extension | yes / venv 4.8 s, wheel 17.6 s / 16.4 s | **FAILS** `failed-wheel-build-for-install` | link.exe writes into `build\` on the share (section 3.1) |
| uv venv + C extension, uv build | yes / venv 0.6 s, 16.1 s, build 16.0 s | **FAILS** link.exe exits `3221225477` (0xC0000005) | uv warns "Failed to hardlink files; falling back to full copy" (the cache is on the share, the venv on C:). `uv venv` chose uv's own CPython 3.13.16, not the sandbox's 3.15 |
| **cargo (msvc host)** | yes / 12.3 s, incr 1.1 s, test 2.6 s | **FAILS** `The file or directory is corrupted and unreadable. (os error 1392)` (build script) | rust is off for this project, so no lld-link, cargo shim or link gate. With `CARGO_TARGET_..._MSVC_LINKER=tools\shims\lld-link.exe`: W works, 12.3 s, incr 2.2 s, test 3.3 s |
| cargo, target on `C:\nvm` | n/a | yes / 9.8 s | `config.toml` still has `jobs = 2` and `incremental = false` (the caps were removed in 1.36, but only by the rust step) |
| CMake + Ninja + g++ | yes / configure 9.1 s, build 2.8 s | yes / configure 8.4 s, build 2.8 s | none: try_compile works on the share with gcc |
| **CMake + Ninja + cl** | configure + build yes (11.2 s); **the Debug program does not start**: `ucrtbased.dll` / `VCRUNTIME140D.dll` not found (3.1b) | **FAILS** configure: `Detecting CXX compiler ABI info - failed`, `mt.exe ... c1010070: Failed to load and parse the manifest` | link.exe wrote the intermediate manifest as zeros |
| **MSBuild C++ (.vcxproj)** | yes / 4.2 s | **"Build succeeded", but `ba.exe` is 36 352 zero bytes** (`Exec format error`) | **silent**: the build is green and the program is empty |
| dotnet build, net10 + net48 | yes / 13.7 s, warm 3.7 s | yes / 7.6 s, warm 3.8 s | obj is redirected to `C:\nvm\msbuild` as designed. NuGet cache on the share: warm |
| **dotnet test, net48** | yes, 1 passed (net10 and net48) | **net48: "No test is available" and exit 0** | **silent**: `Failed to load extensions from ...\net48\xunit.runner.visualstudio.testadapter.dll`. The PC's `storage.markSandboxFiles` gave every `.dll` `Zone.Identifier` ZoneId=3, and .NET Framework will not load a zone-3 test adapter |
| Unreal (UBT) | n/a | works (2026-12-20 run, 157 s) | none new; the build-disk plan covers the share I/O |

Link test (`cl /c` plus one link of the same `.obj`, on the share):

| Linker / way | Output on the share |
| --- | --- |
| `link.exe /INCREMENTAL:NO /OUT:x.exe` | **all zeros** (113 152 bytes, 0 non-zero) |
| `link.exe /INCREMENTAL /OUT:x.exe` | **all zeros** |
| `link.exe /OUT:%TEMP%\x.exe`, then `copy` to the share | good (`MZ`, runs) |
| `tools\shims\lld-link.exe` (Rust's lld) `/OUT:x.exe` | good (`MZ`, runs) |

No hang, crash, share stall, file lock, path-length problem or Defender-like slowness showed. Share latency in the
memory log stayed at 1 ms. Peak RAM per build was 0.1 to 1.8 GB (cargo cold 1.75 GB; pip 1.4 GB).

Where each cache lives, and whether it survives the wipe:

| Cache | Where | Kept |
| --- | --- | --- |
| npm | `C:\AgentData\tools\npm-cache` (share) | yes |
| pnpm store | `XDG_DATA_HOME\pnpm` = `C:\nvm\agent-state\opencode\sqlite\pnpm` (section 3.5); for share projects `C:\Projects\AgentProjects\.pnpm-store` | local: no; share: yes, but on the PC's projects root |
| yarn berry | `%LOCALAPPDATA%\Yarn\Berry\cache` | **no** |
| bun | `C:\nvm\bun-cache` | no (by design: hard links) |
| pip | `%LOCALAPPDATA%\pip\cache` | **no** |
| uv | `C:\AgentData\tools\uv-cache` (share) | yes (copies, no hard links) |
| cargo registry and git | `CARGO_HOME` = `C:\AgentData\tools\rust\cargo` (share) | yes |
| cargo targets | rust on: `C:\nvm\cargo-target\<checkout>` (CargoShim); rust off: the hand-made `tools\bin\cargo` wrapper sends them to `<repo>\target\sandbox` **on the share** | no / yes |
| NuGet | `C:\AgentData\tools\nuget\packages` (share) | yes |
| MSBuild obj | `C:\nvm\msbuild` | no (by design) |
| C/C++ compiler cache | none (sccache.exe is in `tools\bin` but is not wired to anything) | n/a |

## 3. Failures and slowness, ranked by impact

### 3.1 link.exe writes zero-filled files into mapped folders: every MSVC C/C++ build in the workspace (critical)

Known since 2026-10 (held-back F2a). It was fixed only for Rust, by lld in 1.4.3. Everything else that links with
MSVC into the workspace either fails or, worse, succeeds and leaves an empty program:

- MSBuild C++: a green build and a zero exe.
- CMake with cl: configure fails, because the manifest link.exe writes is zeros.
- pip and uv C extensions: fail.
- cargo when the rust step did not run (3.2).
- node-gyp: the same path (not run here).

UBT's DLLs came out intact in that run because Unreal Build Accelerator wrote them, not the linker (3.1c). The measured
fix is to link to the local
disk and copy the result (the gta project already ships its own `link-via-temp.exe` for this, in `tools\bin`).

**Fix (package A): a link.exe shim inside the sandbox's own MSVC trees.**

- `sandbox/csharp/LinkShim.cs` (C# 5, built with csc like `LinkGate.cs`) becomes `link.exe` and `lib.exe`.
- The real ones are renamed `link.real.exe` and `lib.real.exe`, in every `VC\Tools\MSVC\<ver>\bin\Host*\*\` folder of:
  - the persisted Visual Studio (`tools\visualstudio\persist\Community`);
  - the portable MSVC tree (`native/msvc`).
- These are the guest's own copies on the data disk, never the PC's Visual Studio.
- No other route is universal. MSBuild, CMake (`CMAKE_LINKER` is found next to cl), setuptools and UBT all call
  link.exe by full path, so a PATH shim reaches none of them.

What the shim does:

1. Read the arguments. Expand `@response` files: UBT, CMake and MSBuild use them, as UTF-16 or UTF-8 with quotes.
   Write them again with the same encoding.
2. Collect the output paths: `/OUT:`, `/PDB:`, `/ILK:`, `/IMPLIB:`, `/MANIFESTFILE:`, `/MAP:`, `/PGD:`, `/WINMD:`,
   `/WINMDFILE:`, plus the `.exp` and `.lib` next to an `/IMPLIB` or `/DLL` output. Matching is case-insensitive, and
   `-` works as well as `/`.
3. If no output is under a mapped root (`C:\Projects\`, `C:\AgentData\`, `C:\PcInstalls\`, `C:\Mirror\`, `F:\`, plus
   any root listed in `AGENT_MAPPED_ROOTS`, which the guest sets from the session's mapped folders), run the real
   linker with the same arguments, unchanged. This pass-through costs nothing extra.
4. Otherwise:
   - make a temp folder under `C:\nvm\link-shim\<hash of the out path>` (kept, so `/INCREMENTAL` keeps its `.ilk`);
   - rewrite each mapped output path to that folder;
   - run the real linker, with its stdout and stderr passed through;
   - if it exits 0, copy every output that exists back to its real path. Copy through a temp name next to the target,
     then delete and rename, because mapped folders refuse rename-over. Keep the last-write time;
   - exit with the linker's code.
5. Pass the error through untouched, and never leave a half copy. If a copy fails, differs from the linker's file or is
   all zeros, delete that target, then exit 1 with `link shim: could not copy <file>: <reason>`. A link that cannot be
   planned fails too.
6. `AGENT_LINK_SHIM=0` turns it into pure pass-through.
7. Who the caller is does not matter. Only Unreal Build Accelerator changes what happens (3.1c).

Install code: `link-shim-install.ts` (the rules, tested on fake trees) and `link-shim.ts` (the call from the boot).

- It runs on every boot that uses MSVC, after Visual Studio is put back (`visual-studio.ts`) and after the portable MSVC
  is set up (`msvc/index.ts`), for every MSVC version folder found.
- `link.shim.json` holds the shim's source hash, the installed file's hash and what `sandbox-real\` was copied from. When
  they match, nothing is built or written.
- A .NET program is a shim (of any version), a native one is Microsoft's, and a file that is no whole program is
  damaged. So a shim or a file of zeros is never kept as `link.real.exe`, and a linker a Visual Studio update puts back is.
- Order: `link.real.exe`, then `sandbox-real\`, then the shim, then the stamp. Each file is copied beside its target,
  checked, and swapped by delete and rename. A linker in use cannot be deleted: that folder is left as it was.
- When the shim cannot be built, one of this layout stays; an older one (it damages Unreal builds) is taken out and
  Microsoft's linker put back. Both are said in the boot summary.

Tests (critical logic only, in a new `src/selftest/link-shim.test.ts`; no new rows in `toolchains.test.ts`, which
build-disk-rust-extras changes):

- argument rewriting as a pure function, extracted into `link-shim-args.ts` and mirrored in C#. Or test the C# exe
  directly with a fake `link.real.exe` that records its arguments and writes the `/OUT` file. The second is preferred:
  it tests the real code;
- a response file in UTF-16;
- an output that is not under a mapped root (pass-through);
- a failed link (nothing copied, the same exit code).

Acceptance, by hand in a sandbox, all on the share: `.vcxproj` Debug and Release run; CMake+cl configure and build;
pip and uv C extensions import; a UBT incremental build of a small project still works and takes no more than 10 %
longer.

### 3.1c The link shim under Unreal Build Accelerator (2026-12-22)

Unreal builds got zero-filled `.lib` and `.dll` files in two steps:

1. UBA loads `UbaDetours.dll` into every program it runs. It crashed in AnyCPU .NET programs (0xc0000005 at
   `UbaDetours.dll`+0x42ec0; UBA says 9666), or not, by the layout of the file: of 18 AnyCPU test programs that differ
   only in size 10 crashed, of 18 built with `/platform:x64` none. The disassembly there walks an import table in 8-byte
   entries; an AnyCPU program has 4-byte ones, so two are read as one address. Native images do not matter.
2. UnrealBuildTool then ran the link again without UBA, and the shim passed calls from UnrealBuildTool straight to the
   real linker, which left zeros. That rule was wrong: only links that UBA runs come out whole.

The real linker, tested with UbaCli 5.8.1 and an output on the workspace share:

| Run as | Result |
| --- | --- |
| `link.exe`, no UBA | zeros |
| `link.exe` under UBA | whole |
| `link.real.exe` under UBA | zeros: UBA picks its rules by the program's file name |
| `sandbox-real\link.exe` under UBA, its DLLs in the folder above (`SetDllDirectory`, `PATH`) | LNK1171, `mspdbcore.dll` not found |
| `sandbox-real\link.exe` under UBA, its DLLs beside it | whole |

So the shim is built with `/platform:x64` (the installer refuses any other), looks for `UbaDetours.dll` in its own process
and then runs `sandbox-real\link.exe`, a copy of Microsoft's tools with the DLLs they load (36 MB per 64-bit folder).
A native front was not needed: a 64-bit .NET program runs under UBA, and one C# file keeps all the rules.

### 3.1b MSVC Debug programs cannot start: no debug CRT in the sandbox (critical)

A CMake (or a `.vcxproj` with `UseDebugLibraries`) Debug build links `/MDd`, so the program imports `ucrtbased.dll` and
`VCRUNTIME140D.dll`. A Visual Studio install puts them on the system. The persisted VS put back from the data disk
does not, so `baapp.exe` fails at once with "ucrtbased.dll ... not found". Every Debug C++ test or program built with
MSVC is affected, wherever it is built. Both files are in the persisted tree:
`WindowsKits10\bin\<sdk>\x64\ucrt\ucrtbased.dll` and
`Community\VC\Redist\MSVC\<ver>\debug_nonredist\x64\Microsoft.VC143.DebugCRT\*.dll`.

**Fix (package G, `src/guest/toolchains/native/vcruntime.ts`, the "Visual C++ runtime" step, which already runs when
a VS is present):**

- Find the newest `<sdk>` folder and the newest `<ver>` folder with `fs` (no spawn).
- **Append** both folders to `env.append` (PATH). Do not copy them into System32: that changes no system folder and
  is gone with the session's PATH. The x86 folders are not needed (x64 only is installed).
- Summary: `MSVC debug runtime: on PATH (ucrtbased.dll, VCRUNTIME140D.dll)`.
- Also do it for the portable MSVC tree if it ships the DebugCRT. Check `native/msvc/packages.ts` for the package
  name. If it does not ship it, report that instead of adding packages.
- Test: the folder pick (newest version folder) as a pure function with a fake listing, but only if it is more than
  a one-liner.
- Acceptance: a CMake Debug and a vcxproj Debug (`UseDebugLibraries=true`) program run from a new terminal.

### 3.2 Persisted rust and python are on PATH without their setup (critical for Rust)

`installedToolPaths` (`src/guest/setup/path-plan.ts:165`) puts `tools\rust\cargo\bin` and python on PATH for projects
that do not turn them on. The Rust step is the one that sets `CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER` to lld, the
cargo shim (local targets) and the link gate, and removes the old `jobs = 2` / `incremental = false` caps. When it
does not run, none of that happens:

- cargo links with link.exe (os error 1392 on the share);
- cargo builds with 2 jobs and no incremental build;
- cargo targets go wherever the wrapper below says.

Also, `C:\AgentData\tools\bin` (first on PATH) holds **hand-made wrappers from earlier agents**: `cargo` and
`cargo.cmd`, which force `CARGO_TARGET_DIR=<repo>\target\sandbox` on the share, and `python` and `python.cmd`,
hard-coded to 3.15.2 while the newest installed one is 3.15.3. They shadow the tool's own shims for every project.

**Fix (package B):**

1. In `installedToolPaths`, when rust is installed but its step does not run (`!skip.has('rust')`), also do the
   following. All of it is pure: `fsApi.exists` checks only, and files made by an earlier boot.
   - `vars.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = tools\shims\lld-link.exe` when that file exists and the
     variable is not set in `process.env`.
   - `vars.AGENT_REAL_CARGO = tools\rust\cargo\bin\cargo.exe`, and **prepend** (not append) `tools\shims\cargo` when
     `cargo.exe` exists there, so targets are local. The return type gets a `prepend: string[]`.
   - Summary: `rust: rustup (already installed here; lld linking and local targets as in a rust project)`.
   - The GNU host's link gate needs `AGENT_LINK_SLOTS`, a runtime number, so it stays out: the msvc host is the
     default.
2. The cargo caps: after feat/build-disk-rust-extras merges, call `stripBuildCaps` from `cargo-config.ts` once per
   boot from `toolchains/setup.ts`, whenever rust is installed, whether its step ran or not. That branch owns
   `cargo-config.ts` and `rust-extras.ts`. Until it merges, this sub-item waits (rebase).
3. Stray wrappers. `toolchains/setup.ts` calls a new `src/guest/toolchains/stray-wrappers.ts`:
   - `findStrayWrappers(binDir)` lists `tools\bin\{cargo,cargo.cmd,python,python.cmd,pip*,node*,npm*}` that the tool
     did not write. The tool writes only pnpm, pnpx, yarn and yarnpkg, through corepack.
   - It **does not delete or rename them**: the owner's rule is no unasked behaviour change, and they are other
     agents' work.
   - One boot warning lists them, with the fix: "remove them, or rename them to `.disabled`; they shadow the
     sandbox's own cargo/python".
   - A `sandbox doctor` check is out of scope here: doctor is host-side and cannot see the guest's tools folder.
   - **Owner decision:** whether the boot may rename them to `<name>.disabled` by itself.

Tests: `installedToolPaths` with and without `lld-link.exe` and `shims\cargo\cargo.exe` (fake `ToolsFs`), and a user
`CARGO_TARGET_..._LINKER` that wins. `findStrayWrappers` on a temp folder.

### 3.3 net48 tests silently do not run in the workspace (high, silent)

`src/host/guard/mark-of-the-web.ts` (`storage.markSandboxFiles`, on by default) marks every new `.exe`, `.dll`,
script and so on in the projects with ZoneId=3 while the sandbox runs. The guest sees the mark through the share.
.NET Framework (testhost.net48) refuses the zone-3 xunit adapter DLL, so the run reports "No test is available" and
exits 0. The same blocks any net48 program that loads a plugin DLL built in the project. A DLL does not run on a
double-click, so marking it protects nothing on the PC; SmartScreen and RemoteSigned act on `.exe`, `.msi`, scripts
and `.lnk`.

**Fix (package C):**

- Drop only `dll` from `RISKY` (keep `cpl`: it opens on a double-click). Add a `NEVER_MARKED` comment/list next
  to `RISKY` (`dll`, `ocx`, `sys`, `node`: libraries Windows never runs by themselves) so a later edit sees why.
- docs/security.md, line 86: say which files are marked and why DLLs are not.
- Test in `src/selftest/repo-guard.test.ts` (where `markFromSandbox` is tested): `markFromSandbox` on a temp `x.dll` returns false, and on `x.exe` returns true.
- **Owner sign-off** (it narrows a protection): the plan recommends it, because the protection never covered DLLs in
  practice and it breaks .NET Framework tests and plugins.
- Second step, not in this package: `.exe` test hosts built into `bin\` are marked too. Windows does not block them
  from a command line, so leave them.

### 3.4 pnpm 11 fails in every mapped project; pnpm 9 writes its store at the projects root (high)

corepack picks pnpm 11 when a project pins nothing. In a mapped project:

1. pnpm 11 cannot hard-link from the store on `C:` (another volume).
2. It moves the store to the volume root, `C:\Projects\AgentProjects\.pnpm-store`, which is the PC's
   `F:\AgentProjects`.
3. It opens its SQLite index there and fails.

pnpm 9 uses the same root store (`v3`, 39 MB there today) and works, slowly. Measured: `pnpm_config_store_dir=
C:\nvm\pnpm-store pnpm install` works on the share ("Packages are copied from the content-addressable store").
`npm_config_store_dir` is ignored by pnpm 11.

**Fix (package D, `src/guest/toolchains/languages/node.ts`, the corepack block at about line 218):**

- Write pnpm's global rc file, `%LOCALAPPDATA%\pnpm\config\rc`, once per boot. Every pnpm from 7 to 11 reads it. It
  holds `store-dir=C:\nvm\pnpm-store`, `node-linker=hoisted` and `package-import-method=copy`. The text lives in a
  `sandbox/` file (`sandbox/scripts/pnpm/rc`), copied the way `Sandbox.Directory.Build.props` is.
- Only lines the file does not already have are added. A user's line wins, and so does `XDG_CONFIG_HOME` when the
  user set it.
- Remove `npm_config_node_linker` from `env.vars`. That ends npm's "Unknown env config node-linker" warning on every
  command, which the next npm major turns into an error.
- Check whether `pnpm_config_*` env names alone would do. They would also be cleaner than a file, but pnpm 9 does not
  read them. Measure it, and pick the file if pnpm 9 ignores them.
- Note in the boot summary: `pnpm store: C:\nvm\pnpm-store (local; mapped folders cannot hold pnpm's store)`.
- Tests: the rc merge as a pure function (`mergeRc(existing, wanted) -> text | null`) in the existing node or
  toolchain-adjacent test file the package owns, a new `src/selftest/pnpm-rc.test.ts`.
- Acceptance on the share: pnpm 9 pinned, pnpm 11 unpinned, and a pnpm workspace all install. Nothing new appears in
  `C:\Projects\AgentProjects\.pnpm-store`.
- **Owner:** the leftover `C:\Projects\AgentProjects\.pnpm-store` (39 MB, on the PC) can be deleted once this ships.
  The plan does not delete it, because it is outside the repo.

### 3.5 OpenCode's `XDG_DATA_HOME` is set for every process (medium)

`agentEnv` (`src/guest/setup/environment.ts:68`) spreads `localStateVars()` into the machine-wide environment. Every
program sees `XDG_DATA_HOME=C:\nvm\agent-state\opencode\sqlite`. pnpm's store lands inside OpenCode's staged state
(40 MB here, and part of it was already snapshotted into `C:\AgentData\state\opencode\sqlite\pnpm`), and so does
anything else that follows XDG.

**Fix (package E):**

- Remove `...localStateVars()` from `agentEnv`'s machine-wide variables. Keep the `mkdirp` of the folders.
- Have the OpenCode shim (`shimText` in `src/guest/agents/agent-files.ts`, which already has an
  `if not defined XDG_DATA_HOME` line) set it to the local-state folder: `set "XDG_DATA_HOME=<localStateDir>"`
  unconditionally, instead of the `%LOCALAPPDATA%\opencode-data` fallback. `shimText` gets the local-state map passed
  in. Check how the agent launcher (`agents/`) starts OpenCode in a session: if it does not go through the shim, it
  must add the vars to that one child's env.
- Test: `shimText` for opencode contains the local-state path, and `agentEnv` (or the function that builds the
  machine-wide set) no longer holds `XDG_DATA_HOME`.

### 3.6 bun install fails in mapped projects (medium)

Bun writes `bun.lock` with a POSIX-semantics rename (`NtSetInformationFile`), and the mapped folder refuses it with
EINVAL, even when there is no old lockfile. `bun install --no-save` works.

**Fix (package D, investigation first, at most 1 hour):**

- Try `bun install` with an existing `bun.lock`, with `bunfig.toml` `[install] saveTextLockfile = false` (binary
  `bun.lockb`), and with `BUN_CONFIG_*` env options. If any one writes a lockfile on the share, use it through bun's
  global `bunfig.toml` (`%USERPROFILE%\.bunfig.toml` is not allowed: write `$XDG_CONFIG_HOME/.bunfig.toml`, or use
  `BUN_INSTALL`'s folder if bun reads one there; check bun's docs).
- If none works, add one line to the agent guide (the build-disk branches own `boot/guide.ts`, so give the text in the
  report) and to docs/toolchains.md: "bun cannot save its lockfile in a mapped folder: `bun install --no-save`, or
  install in a folder on C:". It is already in the sandbox manifest.
- File the upstream bug text in the report.

### 3.7 Caches that are lost at every wipe (low, speed)

yarn berry's cache and pip's cache sit in `%LOCALAPPDATA%`, so every sandbox downloads again. Both are big-file,
share-friendly caches.

**Fix (package D for yarn, package F for pip and uv):**

- `YARN_GLOBAL_FOLDER=C:\AgentData\tools\yarn-berry` (`node.ts`, set with the corepack vars). Then
  `enableGlobalCache` (true by default) keeps zips there.
- `PIP_CACHE_DIR=C:\AgentData\tools\pip-cache` and `UV_LINK_MODE=copy` (`src/guest/toolchains/runtimes.ts`, next to
  `UV_CACHE_DIR`; and in `installedToolPaths` vars for the persisted-python case, owned by package B: B adds the two
  names). `UV_LINK_MODE=copy` only silences the "Failed to hardlink" warning: it was copying anyway.
- `uv venv` picking a uv-managed 3.13 over the sandbox's 3.15 is uv's own preference order (`managed` first). **Owner
  decision**, not built: `UV_PYTHON_PREFERENCE=system`.
- Test: none (env wiring). Acceptance: the second sandbox's `yarn install` and `pip install` print no downloads.

### 3.8 npm workspaces and `file:` deps in mapped projects (low; depends on build-disk)

npm always symlinks workspaces, and symlinks cannot be made on mapped folders. The only fix is links on a real
volume: the build disk with `storage.buildDisk.folders: ["node_modules"]` (feat/build-disk-*). No package here. Docs
(after build-disk merges): toolchains.md names this case as the reason to list `node_modules`.

### 3.9 Not found, or no change needed

- CMake try_compile on the share with gcc: works (configure 8.4 s against 9.1 s local).
- dotnet obj redirect: works (obj in `C:\nvm\msbuild`, the build on the share is as fast as local when warm).
- cargo on the share against `C:\nvm`: 12.3 s against 9.8 s cold, and 2.2 s against 1.1 s incremental, with lld. The
  cargo shim's local targets are worth it; the build disk keeps them across wipes (package C of build-disk).
- Parallel builds of several agents: several test runners and builds ran at once during the audit. RAM peaked at 7.8
  of 43 GB and share latency stayed at 1 ms. No gate, governor or pressure event. Not stress-tested beyond that: the
  memory-gate design covers it, and nothing here argues for a change.
- No hang, crash, lock or path-length failure was seen.

## 4. Packages

Each package is one Sonnet, in its own worktree off master, with its own branch. The files listed are the only ones
it changes, apart from CHANGELOG.md and the version bump: one bump per merged package, done at integration (tell
workers: no version bump, no CHANGELOG, put the entry text in the report). No two packages share a file.

| Pkg | Branch | Owns (only these files) | Waits on |
| --- | --- | --- | --- |
| **A** link shim | `fix/msvc-link-shim` | new `sandbox/csharp/LinkShim.cs`; new `src/guest/toolchains/native/link-shim.ts`; new `src/selftest/link-shim.test.ts`; `src/guest/runtime/csc.ts` (only the line that registers the `linkshim` helper, as `cargoshim` is); the selftest index line | none: it also owns the one call line in `native/visual-studio.ts` and in `native/msvc/index.ts` (no other branch touches them) |
| **G** debug CRT | `fix/msvc-debug-crt` | `src/guest/toolchains/native/vcruntime.ts` (and the test it needs) | none |
| **B** persisted rust/python | `fix/persisted-toolchain-env` | `src/guest/setup/path-plan.ts`; `src/guest/toolchains/setup.ts`; new `src/guest/toolchains/stray-wrappers.ts`; the `installedToolPaths` cases in `src/selftest/agent-paths.test.ts` | the `stripBuildCaps` call waits for feat/build-disk-rust-extras |
| **C** DLLs not marked | `fix/motw-no-dll` | `src/host/guard/mark-of-the-web.ts`; the mark cases in `src/selftest/repo-guard.test.ts`; `docs/security.md` | owner sign-off before merge |
| **D** node package managers | `fix/node-package-managers` | `src/guest/toolchains/languages/node.ts`; new `sandbox/scripts/pnpm/rc`; new `src/selftest/pnpm-rc.test.ts` | none |
| **E** XDG leak | `fix/opencode-xdg-scope` | `src/guest/setup/environment.ts`; `src/guest/agents/agent-files.ts`; `src/guest/agents/local-state.ts`; their existing tests | none (perf/boot-speed touches other `agents/` files only) |
| **F** python caches | `fix/python-caches` | `src/guest/toolchains/runtimes.ts`; `src/guest/toolchains/languages/python.ts` | none (B adds the same two names to `installedToolPaths`) |

Docs: `docs/toolchains.md` is changed by feat/build-disk-guest and build-disk-rust-extras. Every package puts its
toolchains.md text in its report, and the integrator applies it after the build-disk merge.

Priority and merge order: A, G and B first (they fix every broken MSVC and Rust build in the workspace), then D, C, E
and F. A's acceptance needs a real sandbox. Run it on the integration build before release.

The repo rules for every worker:

- no spawnSync or execSync in `src/guest`; use `execAsync`;
- never spawn by bare name: `SYSTEM.*` or absolute paths;
- no PowerShell or C# inside TS strings;
- C# 5 for `LinkShim.cs`, built with Framework64 v4.0.30319 csc;
- `npm run build`, `npm test -- --affected` (gate on `ALL TESTS PASSED`), `npm run lint` and `npm run format:check`
  before reporting;
- take a heavy-I/O slot for builds and tests;
- no AI attribution in commits.
