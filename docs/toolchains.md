# Tools and databases

Everything installs once into persistent storage (`C:\AgentData` inside) and is reused by every later sandbox.

Only what the project needs is installed. Every language defaults to **auto**: at launch your PC looks at the
project's files, in the workspace and one folder down (`go.mod`, `*.csproj`, `*.py` ...). A folder that is not a
project yet gets the languages your PC has. The launch output lists each toolchain and why. `true` or `false` in your
settings always win.

## Languages

✅ means tested on real projects. The others are installed for real in a sandbox and checked with a small project.

|                              |                                                                                                                                                                                                                                  | Version from                                                                                                                           |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Node** ✅                  | nvm, npm, pnpm and yarn through corepack, **Volta** when the project pins it. **Playwright** works with Edge, which every sandbox has (`channel: 'msedge'`); browsers that `npx playwright install` downloads are kept           | `.nvmrc`, `.node-version`, `package.json` volta, your PC                                                                               |
| **Python** ✅                | CPython 3 and pip, Python 2.7 (`python2`), uv, pyenv-win when your PC uses pyenv. `py` (`py -3`, `py -2`, `py -3.12`) runs the sandbox's Python                                                                                  | `.python-version`                                                                                                                      |
| **Rust** ✅                  | rustup and cargo: the MSVC host when MSVC is on, else GNU; `rust.crates` prebuilt through cargo-binstall ([Rust builds](#rust-builds))                                                                                           | `rust-toolchain.toml`                                                                                                                  |
| **C / C++** ✅               | MinGW-w64 GCC, CMake, Ninja, premake5, win_flex/bison                                                                                                                                                                            |                                                                                                                                        |
| MSVC                         | `cl`, `link` and the Windows SDK, portable (about 1-2 GB, once); `vcvars64.bat` and `vswhere` work. Needs `toolchains.msvc.acceptLicense` ([MSVC](#msvc))                                                                        | `*.vcxproj`, `CMakePresets.json`, scripts that call vcvars/vswhere, Rust when your PC uses MSVC                                        |
| Unreal                       | Visual Studio Community 2022 with the C++ game workload, and the DirectX runtime. Needs `toolchains.unreal.acceptLicense` ([Unreal Engine](#unreal-engine))                                                                      | `*.uproject`, `*.uplugin`                                                                                                              |
| Unity                        | The editor version each project asks for (exact: on the data disk, or read-only from this PC), its modules, and the Unity CLI with its MCP server and skills. Needs `toolchains.unity.acceptLicense` ([Unity](unity.md))                  | `ProjectSettings/ProjectVersion.txt`                                                                                                   |
| **C# / .NET** ✅             | .NET SDK, workloads, global tools, .NET Framework reference assemblies (net48, net472 ...)                                                                                                                                       | `global.json`                                                                                                                          |
| Go                           | from go.dev, `GOTOOLCHAIN=auto`                                                                                                                                                                                                  | `go.mod`                                                                                                                               |
| Java                         | Temurin JDK, Maven, Gradle                                                                                                                                                                                                       | `.java-version`, `.sdkmanrc`                                                                                                           |
| Ruby                         | RubyInstaller, gems                                                                                                                                                                                                              | `.ruby-version`                                                                                                                        |
| PHP                          | PHP with common extensions, Composer                                                                                                                                                                                             | `.php-version`                                                                                                                         |
| Deno                         | single binary                                                                                                                                                                                                                    |                                                                                                                                        |
| Bun                          | single binary, `bun` on PATH                                                                                                                                                                                                     | auto: `bun.lock`, `bun.lockb` or `bunfig.toml`, or claude-mem sync on for Claude                                                       |
| uv                           | the Python package manager (`uv tool install`)                                                                                                                                                                                   | auto: `uv.lock`, a `[tool.uv]` pyproject.toml, `toolchains.python.tools`, an agent installed with uv, or claude-mem sync on for Claude |
| PowerShell 7                 | portable `pwsh` (`powershell` stays 5.1), with a Windows Terminal profile                                                                                                                                                        | `#Requires -Version 7` or `pwsh ...` in a `.ps1`                                                                                       |
| CLI tools (`toolchains.cli`) | `gh` (only with git access `full`; `auto` = the project has a `.github` folder), `zstd` (off unless `true`), `openssl` (a small `openssl.exe` that starts Git for Windows' own, so programs that run it without a shell find it) |                                                                                                                                        |
| VS Code                      | portable, `code .`; settings and extensions are kept ([VS Code](#vs-code))                                                                                                                                                       | auto: when VS Code is installed on this PC                                                                                             |
| Mesa 3D (opt-in)             | software OpenGL 4.5, and with `mesa.vulkan` software Vulkan 1.4 (lavapipe) ([graphics](#graphics))                                                                                                                               |                                                                                                                                        |

Global packages for each ecosystem can be listed in your settings (`npm`, `uv tool`, `go install`, `gem`,
`cargo install`, `dotnet tool`, rustup components). These installs persist on their own: `npm i -g`, `pip`,
`cargo install`, `dotnet tool -g`, `uv tool`, `go install`, `gem install`. Real installers (MSI, winget) need a
[hook](configuration.md#hooks).

Git in the sandbox uses `core.autocrlf=input`: checkouts made inside keep the repo's line endings (LF), and a checkout
from your PC still shows as unchanged.

### MSVC

Microsoft's compiler is installed without its installer, from the same packages Visual Studio uses, each checked
against Microsoft's SHA-256. It takes about two minutes the first time. Its use is governed by the
[Visual Studio licence terms](https://visualstudio.microsoft.com/license-terms/), so it is installed only with
`toolchains.msvc.acceptLicense: true`. `msvcVersion` and `sdkVersion` pin versions (default: the newest).

### Unreal Engine

`toolchains.unreal` sets a sandbox up for Unreal Engine 5. It installs Visual Studio Community 2022 with the "Game
development with C++" workload, MSVC v143, a Windows 11 SDK, the C++ profiling tools, the .NET Framework 4.6.2 and 4.8
targeting packs, Visual Studio's Unreal support, the Epic Games Launcher, and the June 2010 DirectX End-User Runtime.

```json
{ "toolchains": { "unreal": { "enabled": true, "acceptLicense": true } }, "sandbox": { "vGpu": true } }
```

- The DirectX runtime and the Epic Games Launcher install every boot, in the background once the agent has started (the
  launcher's Start menu entry appears a minute or so later); with a VPN or `network.allowOnly` they install first.
- Unreal's build tool finds Visual Studio through its installer's Setup API, so the portable MSVC is not enough. With
  `unreal` on, the portable MSVC is left out and Rust builds with Visual Studio's MSVC.
- Visual Studio is installed **once**, then kept on the data disk like your project files (`tools\visualstudio\persist`,
  about 6.5 GB for Community with the Windows SDK). Every later boot puts it back in a few seconds: no download, no
  install, nothing big on the sandbox's disk. See [what persists](#cc-and-visual-studio-what-persists).
- The first install runs in the background: the agent starts first, and Visual Studio (with Unreal, and Rust when it
  builds with the MSVC host) finishes some minutes later, at a lower priority, then is saved. A project that needs it in
  the meantime is told that it is still installing. With a VPN or `network.allowOnly` it installs before the agent
  starts, because their firewall would cut its downloads. That first install needs 20 GB free on the sandbox's disk
  (about 40 GB, shared with the paging file and every build) and 8 GB on the data disk to be saved; the installer runs
  only when Microsoft's signature on it checks out.
- `visualStudio` picks what is installed: `"full"` (default) is Visual Studio Community with the IDE, its debugger and
  Unreal integration; `"buildtools"` is only the Visual Studio Build Tools (MSVC, the Windows SDK and the .NET Framework
  parts UnrealBuildTool needs), for builds without the IDE.
- `acceptLicense: true` is required: Visual Studio Community and the DirectX runtime come under Microsoft's licence
  terms. `components` adds more Visual Studio workload or component IDs.
- The engine itself is not installed. Sign in to the Epic Games Launcher (Start menu) and install it there, or build it
  from Epic's source on GitHub. For the GPU, turn on `sandbox.vGpu`.
- Your Epic Games Launcher sign-in can be kept between sandboxes: turn on `accounts.epic.share` and sign in once (or
  take your PC's with `sandbox account import epic`). See [accounts](accounts.md).
- `persistEngines` and `derivedDataCache` are for engines the launcher installs and Unreal's shader cache (by default
  this PC's own, shared; or kept in `tools\unreal`); engines on your PC can be mapped read-only with `pcInstalls.unrealEngines`
  ([game engines](game-engines.md)).
- Visual Studio is shared with the other toolchains that need it (Unity's `windows-il2cpp` module gets its Build
  Tools, under `toolchains.msvc.acceptLicense`): one install serves both.
- The VC++ runtime comes from the newest of the kept installer and the engines' own redistributable. The kept installer
  is refreshed after 60 days, and `vctip.exe` (Microsoft's telemetry helper) is removed from the kept Visual Studio.
- GPU: Vulkan through Dozen already prefers the discrete GPU, and the boot summary names it. OpenGL stays software
  (Mesa llvmpipe). CUDA, NVAPI and DirectX Raytracing are not available in the sandbox.

#### C/C++ and Visual Studio: what persists

| What                         | Kept between sandboxes                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| MinGW                        | kept                                                                                |
| MSVC portable                | kept                                                                                |
| VS install (and Windows SDK) | kept on the data disk (`tools\visualstudio\persist`), put back in seconds each boot |

- The first boot that needs Visual Studio installs it and saves it once (about 6.5 GB on the data disk for Community:
  Visual Studio 4 GB, the Windows SDK 1.9 GB, the .NET Framework reference assemblies 0.4 GB, its installer). Later
  boots copy back only the small parts programs look for at fixed paths (vswhere and the installer, the Setup API, the
  instance record, the reference assemblies: a few seconds) and register the rest where it is, so `vswhere`, `vcvars64`,
  MSBuild and UnrealBuildTool find Visual Studio and the Windows SDK on the data disk.
- A saved copy is used when it holds every component asked for (Community also serves a Build Tools request). Asking
  for more (`components`, or `"full"` after `"buildtools"`) installs once more and saves the new install over it.
- The Visual C++ runtime is installed with it (programs you build need it, and a saved copy does not bring it).

### Game and modding toolchains

Each is `"auto"` by default, and the licensed ones (Unity, the FiveM server) install only once you set their
`acceptLicense`. A project file can never accept a licence for you.

|                            | What it sets up                                                | Found from                                                |
| -------------------------- | -------------------------------------------------------------- | --------------------------------------------------------- |
| Unity ([unity](unity.md))  | the editor version the project asks for, modules, the Unity CLI with its MCP server and skills (Unity Hub when asked) | `ProjectSettings/ProjectVersion.txt`                      |
| Godot ([engines](game-engines.md)) | Godot (and its .NET build), export templates           | `project.godot`                                           |
| Steam ([steam](steam.md))  | SteamCMD and `sbx-steam`, the Steam client when asked          | `steam_appid.txt`, `steam_api64.dll`, `steam_api.dll`     |
| FiveM / RedM ([fivem](fivem.md)) | the FXServer with txAdmin and `sbx-fivem`                | `fxmanifest.lua`, `__resource.lua`                        |
| Dart                       | the Dart SDK (`toolchains.dart`: `stable`, `beta` or a version), `PUB_CACHE` on the data disk | a `pubspec.yaml` that is not a Flutter one |
| Kotlin                     | `kotlinc` (`toolchains.java.kotlin`, off by default)           | `*.kt` turns Java on                                      |

Sign-ins these tools use (Steam, Unity, a FiveM server key) are in [accounts](accounts.md). `pcInstalls` maps games, engines and editors
installed on your PC read-only into sandboxes ([configuration](configuration.md#installs-on-this-pc)).

### Rust builds

- **`rust.host`:** `auto` (default) uses `x86_64-pc-windows-msvc` when MSVC (or Unreal) is on, and `-gnu` (MinGW)
  otherwise.
- **`rust.crates`:** cargo binaries to install. They are downloaded prebuilt (cargo-binstall) when the crate publishes a
  Windows build, else compiled once.
- **`rust.targetDir`:** keeps the sandbox's builds apart from your PC's. `"auto"` (default) always builds on the
  sandbox's own disk (`C:\nvm\cargo-target`, one folder per checkout: fast, and it spares the share and your PC's disk).
  `"separate"` builds into `target\sandbox` of each checkout, so each agent's git worktree gets its own; `"shared"` uses
  cargo's normal `target`; `"local"` is the same as `"auto"`. A `CARGO_TARGET_DIR` you set always wins.
- **`rust.linker`, `rust.linkSlots`:** `"lld"` (default) links with Rust's own lld: on the GNU host it uses far less
  memory than GNU ld, and on the MSVC host it replaces `link.exe`, which writes executables into mapped folders (the
  workspace) as all zeros ([os error 1392](troubleshooting.md#a-program-a-build-just-made-will-not-run-the-file-or-directory-is-corrupted-and-unreadable-os-error-1392)).
  `"gnu"` keeps GNU ld / `link.exe`. `linkSlots` (GNU host) is how many programs may link at once in the whole sandbox
  (`"auto"` = no limit with `linker: "lld"`, which links with little memory; with `"gnu"` one per 6 GB of the
  sandbox's memory, 1 to 4).
- sccache keeps its cache in `C:\AgentData\cache\sccache` unless the project sets `SCCACHE_DIR`.

The first time, for the GNU host `C:\AgentData\tools\rust\cargo\config.toml` gets `debug = "line-tables-only"` (full debug
info made test programs bigger than the 2 GB Windows allows); it is never overwritten, so edit it freely. Cargo uses
every processor and builds incrementally, as on your PC. A config.toml that still has an old `[build] jobs = <n>` or
`incremental = false` (an earlier sandbox or an agent put them there) loses those two lines once at boot: the
original is kept as `config.toml.before-parity` and a note says so. Environment variables such as `CARGO_BUILD_JOBS`
still override.

### Visual Studio's MSBuild and SDK-style projects

Visual Studio 2022's own `MSBuild.exe` has no .NET SDK resolver, so it stops with MSB4276 on an SDK-style project (a net48 exe, for example), and the newest .NET SDK needs MSBuild 18 where Visual Studio 2022 has 17.14. When Visual Studio and the .NET toolchain are both on, the sandbox (1) installs the SDK band `9.0.3xx` once, in the background (~250 MB, next to the other SDKs; `dotnet build` still uses the newest unless a `global.json` says otherwise) and (2) gives Visual Studio's MSBuild a resolver of its own, `tools\shims\msbuild-sdk-resolver\SandboxSdkResolver.dll`, loaded through a new folder under `MSBuild\Current\Bin\SdkResolvers` (no Visual Studio file is changed, no environment variable is set). It uses an installed SDK that works with that MSBuild, follows `global.json` (`version`, `rollForward`, `allowPrerelease`), and fails with a clear message when none fits, for example "SDK 10.0.401 needs MSBuild 18.0 and this is MSBuild 17.14: use dotnet build, or pin an SDK that works". Without a .NET SDK the resolver folder is removed again.

### Build folders on the sandbox disk

Build output is many small files, which are slow through the mapped folders and can stall the share. So Rust's target
folders (`C:\nvm\cargo-target`) and MSBuild's `obj\` folders (`C:\nvm\msbuild\<project>-<hash>\obj`; `bin\` stays in
the project) are on the sandbox's own disk. The .NET step sets `DirectoryBuildPropsPath` to
`tools\msbuild\Sandbox.Directory.Build.props`, which imports the project's own `Directory.Build.props` first and moves obj only
when the project does not set `BaseIntermediateOutputPath` itself and lives under `C:\Projects`, `C:\Workspace`,
`C:\PcInstalls`, `C:\Mirror` or `F:\`. Set `AGENT_MSBUILD_LOCAL_OBJ=0` in a session to keep obj in the project, or set your
own `DirectoryBuildPropsPath`. Unreal's `Intermediate` and `Binaries` cannot move (no setting; links are refused on mapped folders)
and stay on the share.

C: is small and cannot grow. Every 5 minutes the daemon checks it; when less than 8 GB is free it deletes whole build
folders under `C:\nvm\cargo-target` and `C:\nvm\msbuild`, oldest first, until 12 GB is free. A folder with anything changed in
the last 30 minutes is never deleted; the next build makes a deleted one again. Unreal's derived data cache in `"pc"` mode (the
PC's own cache) is no longer trimmed by the sandbox: the PC's editor owns it.

### Graphics

|                      |                                                                                                           |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| `sandbox.vGpu: true` | your PC's GPU through Direct3D 12 (`WGPU_BACKEND=dx12`)                                                   |
| `mesa.enabled`       | OpenGL 4.5 on the CPU: copy `opengl32.dll` and `libgallium_wgl.dll` from `%MESA_DIR%` next to the program |
| `mesa.vulkan`        | Vulkan 1.4 on the CPU, for every program (`WGPU_BACKEND=vulkan`); `vulkaninfo` is on PATH                 |

### Mapped folders

The workspace and `C:\AgentData` are folders shared from your PC, and Windows Sandbox allows no symlinks or junctions
in them. So the sandbox sets pnpm to a flat `node_modules` (`pnpm_config_node_linker`) and writes pnpm's global
settings (`rc` for pnpm 7 to 10, `config.yaml` for 11): copies instead of hard links, and the store in `C:\nvm\pnpm-store`
on the sandbox disk, because pnpm 11 fails with a SQLite disk I/O error when its store is on a mapped folder. yarn
berry's download cache is `C:\AgentData\tools\yarn-berry` (kept between sandboxes), Bun's cache is on local disk and
Gradle's file watching is off. Deno's `node_modules` mode still fails there: use a folder on `C:\` outside them.

npm, pnpm, yarn and bun workspaces and `file:`, `link:` and `portal:` dependencies need links in the root
`node_modules`, so `npm.exe`, `pnpm.exe`, `yarn.exe` and `bun.exe` shims (`tools\shims\node-pm`) look at an install
(`install`, `ci`, `add`, `remove`, `update`, `dedupe`, `link`, a bare `pnpm` or `yarn`, `bun pm migrate`) in a mapped
project. When the project's root is a workspace (`workspaces` in package.json, or `pnpm-workspace.yaml`) or has a
dependency that starts with `file:`, `link:`, `portal:`, `./` or `../`, its `node_modules` is shown from a local
folder through the bind filter before the real tool runs: `C:\nvm\local-binds\<hash>` (lost at the wipe; the next
install refills it from the kept caches; in a new sandbox, run the install before building). With the build disk on the
code uses the disk instead (`p\nm-<hash>`); that path has not been measured. The
root is the nearest folder up from where you run it (at most 6 levels, never above the mapped folder, never past the
repository's root), so each git worktree gets its own. For pnpm and bun each workspace member's own `node_modules` is bound too (members from `pnpm-workspace.yaml` and `workspaces`, at most 500, 3 levels deep). Nothing is written to the share, the share's own
`node_modules` is hidden from the sandbox, not changed, and the PC's `node_modules` stays as it is. A `node_modules`
that git tracks files in is never bound. A plain single-package project installs on the share as before; yarn's PnP
linker needs no bind. Every other command (`run`, `exec`, `-g` installs) passes straight through. `AGENT_NODE_BIND=0`
turns it off.

The same shims make an install verb (`install`, `ci`, `add`, `remove`, `update`, `dedupe`, `link` and their aliases) in a
mapped project wait for a heavy-I/O slot first: the `%TEMP%\wsbx-heavy-1.lock` and `-2.lock` folders `npm test` and the
agents use by hand, with an `owner.json` (pid, start time, folder, command) and the same stale rule (a lock without an
owner is stale after 60 minutes; one with an owner when its process is gone or after 45 minutes). It polls every 2 s,
says what it waits for at once and every minute, and after 10 minutes (`AGENT_HEAVY_WAIT_MS`) runs without a slot.
A slot whose owner is still running is taken over after 45 minutes (the rule `npm test` uses too), so an install that runs
longer can lose its slot; its release then leaves the new holder's slot alone. A takeover is an atomic rename, so
only one of several waiters wins. A shim started from a shell that holds a slot by hand (its pid is an ancestor, at most
16 levels up) does not wait. Ctrl+C while waiting exits 130 without starting the tool. Everything the install starts (lifecycle scripts, a nested
npm) runs with `WSBX_HEAVY_SLOT` set and never waits; `run`, `exec`, `x`, `test` and `start` never wait, and neither does
an install outside the mapped folders.

Bun cannot write its lockfile in a mapped folder (`EINVAL ... NtSetInformationFile`), so
`bun` in front of it is a small shim (`tools\shims\bun`): `bun install`, `add`, `remove` and `update` resolve the
lockfile with `--lockfile-only` in a copy of the project's manifests under `C:\nvm\bun-mirror` (package.json, `bun.lock`,
`bunfig.toml`, `.npmrc`, `patches\` and the package.json of every workspace member, found up to 3 levels deep), copy
the lockfile and changed package.json files back, then run `bun install --frozen-lockfile` in place. A `file:`,
`link:` or relative dependency that is not a workspace member cannot be resolved there: the shim then runs the command
with `--no-save` and says the lockfile was not updated. `AGENT_BUN_SHIM=0` turns the shim off. A Bun workspace's
member links work through the bound `node_modules` above.

### PATH

One planner sets the machine PATH: in order, without duplicates or missing folders, and with no fixed Node version
(`nvm use` moves the `C:\nvm\nodejs` link instead). Every new PowerShell, cmd or Git Bash starts with the current
machine and user PATH, whatever started it. Agent sessions and `sandbox exec` also get folders added to the machine PATH
since the sandbox started.

Python and Rust that are already installed in `C:\AgentData\tools` (`python\python-<version>`, `rust\cargo`) are on
PATH for every project and terminal in the sandbox, even one whose own files did not turn them on (they go last, so a
project's own toolchains still win). Nothing is installed or changed for that: a project that wants a version, or a
toolchain that is not installed yet, still gets it from its own settings and detection. A `python` or `python.cmd`
file you put in `C:\AgentData\tools\bin` as a workaround is no longer needed and can be deleted.

Claude Code and other Windows programs start Git Bash through a small launcher (`C:\nvm\git-bash`, source in
`sandbox/bash-launcher`). Git Bash hangs on very long command lines, so a line over 8,000 characters is handed to it in
a private file, which Windows deletes when the command ends. Shorter lines are passed on untouched.

Git Bash in the sandbox runs with a repaired build of its runtime (`msys-2.0.dll`; `sandbox/git-runtime`, `NOTICE.md`
there): a long line that reaches Git Bash past the launcher is no longer handed on in full to every process it forks. Each
boot puts it into the new copy on the sandbox's own disk (`C:\nvm\tools\git`), checks it, and starts bash with it once.
If that fails, Git's own runtime goes back into the copy. The kept Git and your PC's Git are never changed.

- Only Git 2.56.1 (both releases) has a repaired build. Another version runs with its own, and the boot log says so.
- When Git has to run from the kept folder (its copy failed; the boot summary says why), it runs with its own runtime.
- The first start of a program from inside Git Bash still gets its whole command line, as before.
- `uname -r` ends in other characters than with Git's own runtime.

Git's `usr\bin` (coreutils) is last on PATH, after MSVC's folder, and its `link.exe` is renamed to
`link-coreutils.exe` in the sandbox's copies of Git. Otherwise `link` was the coreutils program, which made MSVC Rust
builds fail with os error 1392.

## Databases

Each database starts only when the project needs it. That is found from compose images, dependencies in every ecosystem
(pg, psycopg, Npgsql, mongoose, ioredis, the AWS DynamoDB SDKs ...), Prisma and ORM config, CloudFormation / SAM /
Terraform tables, connection strings and `.env` templates. A project with only an ORM gets the database your PC has
installed. The launch output says what was found and why. Data is kept, and servers listen on localhost only.

Start one yourself with `--database postgres` at launch, `sbx-db start redis` inside, or `sandbox db start redis` from
your PC. `sbx-db` or `sandbox db` alone lists what runs; `stop <name>` stops one.

|                     | Connect with                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------- |
| **PostgreSQL**      | `postgres://postgres@localhost:5432/postgres`, no password; psql and pg_dump on PATH                        |
| **MySQL** (MariaDB) | `mysql://root@127.0.0.1:3306`, no password                                                                  |
| **MongoDB**         | `mongodb://127.0.0.1:27017`, mongosh on PATH                                                                |
| **Redis**           | `redis://127.0.0.1:6379`                                                                                    |
| **DynamoDB Local**  | `http://localhost:8000`; web UI (dynamodb-admin) at <http://localhost:8001>; AWS SDKs connect by themselves |

Not possible in Windows Sandbox: **SQL Server** (LocalDB cannot start there) and **Docker** (no nested
virtualization). Compose projects use the databases above.

## Agents

|                                                                                              |                                                                    |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **Claude Code** ✅                                                                           | copied from your PC, or installed                                  |
| Codex, Gemini                                                                                | supported                                                          |
| opencode, Qwen Code, Crush, GitHub Copilot CLI, Kilo Code, Amp, Cline, Continue, Kimi, Aider | untested, each from its official package                           |
| Reasonix, CodeWhale (`deepseek`)                                                             | untested; community agents for DeepSeek, which has no official CLI |

Every configured agent is a command in every terminal tab (`claude`, `codex` ...). Installed ones start; the others
install on first use (`sbx-agent list` shows which). They update to their latest release when the sandbox starts, and
`claude update` / `sbx-agent update <agent>` updates one in a running sandbox
([agent settings](configuration.md#agent-settings)). Add your own under `harnesses` in your settings
([agent settings](configuration.md#agent-settings)).

### Several accounts per agent

`agent-account add claude personal` saves a second login and `claude-personal` starts Claude with it; `agent-account add codex work`
and `codex-work` do the same for Codex, at the same time as the main login and in any tab. Ten agents can have accounts:
see [agent-accounts.md](agent-accounts.md).

## Apps and tools

Optional desktop apps and command-line tools. Pick them in the menu (**Apps**: by category, searchable, with sizes) or
list them in `apps.install`:

| Category             | Apps                                                                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Agent add-ons        | rtk, Headroom, ccusage, Playwright MCP, Context7 MCP, claude-mem, REA, MCP for Unity ([details](#agent-add-ons)); Perplexity MCP, Perplexity Computer MCP, Comet MCP, Chrome DevTools MCP, Browser Use MCP, Perplexity desktop app ([agents-web.md](agents-web.md)) |
| Editors              | Notepad++, Sublime Text, Neovim ([VS Code](#vs-code) is its own setting)                                                                                                                                     |
| Database clients     | DBeaver, pgAdmin 4, HeidiSQL, DB Browser for SQLite, MongoDB Compass, Redis Insight, DbGate, Beekeeper Studio, dynamodb-admin                                                                                |
| API clients          | Bruno, Insomnia                                                                                                                                                                                              |
| Git                  | SourceGit, lazygit, GitHub Desktop and Jujutsu `jj` (these two need git access `full`: they push past the sandbox's git guard)                                                                               |
| Utilities            | 7-Zip, WinMerge, Everything, Sysinternals Suite, ImHex (Windows Terminal is on by default)                                                                                                                   |
| Browsers             | Chrome for Testing, Firefox, Comet (Perplexity's agentic browser, [agents-web.md](agents-web.md))                                                                                                           |
| Game development     | Godot, Blender, LÖVE, Defold, Pixelorama, Tiled, openupm-cli for Unity packages (Mesa is added for OpenGL without a GPU)                                                                                                                     |
| Reverse engineering  | Ghidra, x64dbg, ILSpy, dnSpyEx, Detect It Easy, PE-bear, Cutter, radare2, JADX, System Informer (for programs you are allowed to analyse)                                                                    |
| Cloud and Kubernetes | kubectl, Helm, k9s, Terraform, Azure CLI, Google Cloud CLI, AWS CLI                                                                                                                                          |
| Diagrams and docs    | draw.io, Pandoc                                                                                                                                                                                              |
| Network and HTTP     | mitmproxy, xh, grpcurl, k6                                                                                                                                                                                   |
| Command-line tools   | jq, yq, ripgrep, fd, bat, fzf, delta, just, hyperfine, watchexec, protoc, Ninja, FFmpeg, SQLite tools, ShellCheck, Gitleaks, ast-grep, rust-analyzer (add the `rust-src` component for the standard library) |

Each is downloaded once into `C:\AgentData\tools\apps` and kept. Nothing runs an installer: archives are unpacked,
installers are opened with 7-Zip and MSIs are extracted, so everything survives the sandbox closing. Programs get a
desktop and **Start > Sandbox apps** shortcut; command-line tools go on PATH. Downloads are checked against the checksum
the publisher gives (GitHub releases and most vendors).

**Your own programs** (`apps.custom`, or **c** in the Apps screen): a GitHub repository and a pattern for the release
file, or an https link, plus the program to start (and whether it is a command-line tool). They install the same way.

```jsonc
"apps": {
  "install": ["dbeaver", "bruno", "jq", "ripgrep"],
  "custom": { "mytool": { "name": "My Tool", "github": "me/mytool", "asset": "windows-x64\\.zip$", "exe": "mytool.exe", "cli": true } }
}
```

### Agent add-ons

Things that plug into the agents, in the **Agent add-ons** category of Apps. All are off by default except claude-mem.
rtk, Headroom, ccusage and the two MCP servers can be turned on only in your own settings, never by a project's
`.sandbox-config.json`.

- **rtk** ([rtk-ai/rtk](https://github.com/rtk-ai/rtk), `"rtk"`) shortens what shell commands print (git, tests,
  builds, `ls`, `grep` ...) before the agent reads it, so a session uses fewer tokens. A pinned release (rtk 1.0.1, the
  Apache-2.0 `rtk-oss` Windows build, SHA-256 checked) goes on PATH. For Claude Code it adds rtk's hook to the
  sandbox's managed settings (`C:\Program Files\ClaudeCode\managed-settings.json`, rewritten every boot); your own
  Claude settings are not changed. Other agents are told in their sandbox guide to put `rtk` in front of shell commands.
  Claude's own Read, Grep and Glob tools do not go through it.
- **Headroom** ([headroomlabs-ai/headroom](https://github.com/headroomlabs-ai/headroom), Apache-2.0, `"headroom"`)
  compresses what Claude Code sends to the model (tool definitions, tool output, logs, files). It is a proxy that **sits
  in Claude Code's API path**, so it sees your prompts and Claude Code's login or API key. The sandbox runs it
  lossless (`--lossless`): no rows or lines are cut from tool output, only repeats, formatting and annotations in tool
  definitions (such as titles and examples), and answers stream as without the proxy. It saves little: even with lossy
  compression, measured sessions saved only about 1 % of input tokens. And the sandbox keeps it tight:
  - It runs only inside the sandbox on `127.0.0.1:8787`, and forwards only to `https://api.anthropic.com`.
  - It runs offline (`HEADROOM_OFFLINE=1`, telemetry off): no telemetry, update checks or model downloads. Its
    environment has none of the agents' keys, and its log (`C:\AgentData\logs\headroom.log`) hides keys and tokens. The
    log stays under 20 MB (checked every minute; the two older copies are `headroom.log.1` and `.2`). Kompress, the
    compressor that needs a model download, is left out, so it no longer warns about it on every boot.
  - Claude Code is pointed at it (`ANTHROPIC_BASE_URL` in the managed settings) only once the proxy answers at boot. If
    your agent environment sets `ANTHROPIC_BASE_URL` itself, Headroom is left out. If the proxy stops during a session,
    Claude Code cannot reach the API until the next sandbox or until you turn Headroom off.
  - It installs pinned: headroom-ai 0.41.0 with its `proxy` extra, with uv into a Python 3.13 venv in
    `C:\AgentData\tools\apps\headroom`. `sandbox\addons\headroom\requirements.txt` lists every package (95) at one
    version with its SHA-256, and uv installs with `--require-hashes`, wheels only (about 150 MB the first time). It
    works with Claude Code only.
- **ccusage** ([ryoppippi/ccusage](https://github.com/ryoppippi/ccusage), MIT, `"ccusage"`) reports token use and cost
  by day, month or session from the agents' logs: `ccusage daily`. It fetches current prices unless you add
  `--offline`.
- **Playwright MCP** ([microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp), Apache-2.0,
  `"playwright-mcp"`) lets Claude Code drive Microsoft Edge as the MCP server `sbx-playwright`.
- **Context7 MCP** ([upstash/context7](https://github.com/upstash/context7), MIT, `"context7"`) gives Claude Code
  current library docs as the MCP server `sbx-context7`. Library names and questions go to Upstash's context7.com.
- **claude-mem** is the `claudeProfile.syncClaudeMem` setting (on by default): it brings the database of the claude-mem
  plugin on your PC into the sandbox. The switch in Apps changes that setting.
- **REA** (Reverse Engineer Anything) installs from npm. Run `rea setup` once to add its MCP server to Claude Code and
  Codex.
- **MCP for Unity** ([CoplayDev/unity-mcp](https://github.com/CoplayDev/unity-mcp), MIT, `"unity-mcp"`) lets Claude Code
  and Codex work in an open Unity editor, as the MCP server `sbx-unity-mcp`. Its project needs the Coplay editor bridge,
  which is added only when you ask. Only your own settings can turn it on
  ([Unity](unity.md#mcp-for-unity-and-openupm-cli)).
- **Perplexity, Comet and browser-driving MCP servers** (Perplexity MCP, Perplexity Computer MCP, Comet MCP, Chrome
  DevTools MCP, Browser Use MCP) are in [agents-web.md](agents-web.md). They go into Codex's `config.toml` too.

ccusage 20.0.36, Playwright MCP 0.0.83, Context7 MCP 4.4.2 and the npm servers in [agents-web.md](agents-web.md)
install with `npm ci --ignore-scripts` from the
`package-lock.json` in `sandbox\addons\<id>`, which checks every package against its sha512. The MCP servers are added
to the sandbox's own Claude Code (user scope, names starting `sbx-`) every boot while on, and removed when off. Your own
MCP servers are left alone.

**Updating a pinned add-on** (for contributors): change its version in `src/shared/apps/catalogue.ts` and renew its lock
file. For npm: the version in `package.json`, then `npm install --package-lock-only --ignore-scripts`. For Headroom: the
version in `requirements.in`, then the `uv pip compile` command at the top of `requirements.txt`.

### VS Code

VS Code (`toolchains.vscode.enabled: "auto"`: on when VS Code is installed on this PC) is set up for the sandbox:

- It points at the sandbox's own JDK (with the right Java version), Python, Go, C/C++ compiler (MSVC or MinGW), CMake,
  .NET, PHP, Ruby, Deno and Git, and has PowerShell 7 and Git Bash terminals.
- It installs the extensions for the languages and databases the project uses (Java, Python, Go, rust-analyzer, C/C++,
  C#, ESLint, Prettier, SQLTools ...), the ones in the project's `.vscode/extensions.json`, and any in
  `toolchains.vscode.extensions`. Only missing ones are downloaded, in the background (`logs\vscode-extensions.log`).
- Your own VS Code settings are kept. `toolchains.vscode.setup: false` turns this off.

## Build disk

With `storage.buildDisk.enabled`, build outputs of Unreal projects (and any folders listed in
`storage.buildDisk.folders`) live on a local disk image mounted at `C:\BuildDisk` and shown at their usual paths: see
[game-engines.md](game-engines.md#the-build-disk-unreal-build-outputs). Rust targets follow in a later change.

## Also in the sandbox

- Windows Terminal (new tabs open in the project folder) and your desktop look (theme, accent, taskbar, wallpaper,
  regional settings)
- Agent sessions in Microsoft's current pseudo console (downloaded once; `provisioning.conpty`), so the screen stays
  clean when you resize and the mouse wheel scrolls back
- Git for Windows with Git Bash, with only your name and email
  (the MSYS runtime must be 3.6 or newer, or Git Bash's `rm`, `mv`, `rmdir` and `sed -i` fail on mapped folders; a Git with an older runtime is replaced at boot, never while sessions run, by this PC's copy if that is new enough, else a fixed PortableGit 2.x release from GitHub (`src/shared/git/portable.ts`, checksummed; a Git that cannot report its runtime is kept, and the answer is remembered per Git build), kept in `C:\AgentData\tools\git`; a failed replacement keeps the old Git and warns).
  Git and its Unix tools run from the sandbox's own disk: each boot copies Git's own folders to `C:\nvm\tools\git`
  (about 360 MB, some 8 seconds beside the other steps) and compares every file's size and time with the kept Git.
  When that fails or the disk is short, Git runs from `C:\AgentData\tools\git` and the boot summary says why.
  `git config --system` writes to the kept Git and lasts; other files put into Git's folders (Git Bash's `/`,
  `/etc`, `/usr/bin`) go with the sandbox, so put programs in `C:\AgentData\tools\bin`
- Your Claude settings, CLAUDE.md, commands, agents, skills, plugins and MCP servers, with credentials stripped
- Conversation history and claude-mem, synced both ways ([what comes back](security.md#coming-back))
- For games: Mesa, or `sandbox.vGpu: true` for the GPU; audio; game data from a mapped folder; Unreal Engine tools
