# Unreal engines and Godot

Unreal: the engines on this PC come into the sandbox, the Epic Games Launcher keeps the engines it installs on the data
disk, and each project builds with the engine its `.uproject` names. Godot is installed by [toolchains.godot](#godot). Visual Studio and
DirectX for Unreal are in [toolchains](toolchains.md#unreal-engine); Visual Studio and its Windows SDK are installed once
and kept on the data disk ([what persists](toolchains.md#cc-and-visual-studio-what-persists)). Sign-ins for the
launcher are in [Accounts](accounts.md). Mixamo characters: [mixamo.md](mixamo.md).

Unity has its own page: [unity.md](unity.md).

## Unreal engines kept between sandboxes

Sign in to the Epic Games Launcher (Start menu) and install an engine there. Engines go to `tools\unreal\engines` on the
data disk (`toolchains.unreal.persistEngines`, on by default), 40-60 GB each, and are registered again every boot. The
launcher's own manifests (`.item` files) and its `LauncherInstalled.dat` entries are saved with them, so the launcher
knows the engines are installed. Installing needs about 60 GB free on the data disk; the page says so, loudly, when an
engine would land on the sandbox's own disk (lost when the sandbox closes).

An install the launcher has not finished is not an engine yet: it is left out until the launcher marks it complete.

## Engines from this PC

`pcInstalls.unrealEngines` (default `"auto"`: whenever the sandbox is set up for Unreal) maps the engines installed on
this PC into the sandbox, read-only, at `C:\PcInstalls\unreal\UE_5.4` (one folder per version). They come from the
launcher's `LauncherInstalled.dat` and the launcher's default folder (`Program Files\Epic Games\UE_*`). Nothing is
copied. A list limits it to some versions, `false` turns it off.

Source builds that Unreal registered on this PC (the `Builds` key in the registry) are not mapped by themselves: building
writes inside the engine folder (logs, intermediate files, the build tool), and a read-only engine would fail every
build. Register the folder to use one.

### Registered engine folders

`pcInstalls.unrealEngineFolders` is a list of engine folders of this PC (each holds `Engine\Build\Build.version`). They
are mapped writable at `C:\PcInstalls\unreal\dir-<name>`, for a source build or a copy of an engine you build plugins
into. Register one from the Unreal page ("Register an engine folder..." in the menu and the web UI), or with
`sandbox unreal add-engine <folder>`; `sandbox unreal forget-engine <folder>` takes it away again (nothing on the PC is
deleted). A folder that is a source build registered on this PC keeps the name this PC gave it, so a project that names
it still finds it. At most 8 folders. The registry is read with `reg.exe`, whose output is in the PC's code page: a
source build whose path has characters outside plain ASCII may not be listed.

## Which engine a project uses

Every project in the sandbox is looked at (its `.uproject`, in its folder or one folder down) and gets an engine:

- `"EngineAssociation": "5.4"` (a version): the installed engine of that version. A writable engine (a registered
  folder, or one the launcher installed in the sandbox) is preferred to a read-only one of this PC; the newest patch
  wins.
- a `{GUID}` or a name (a source build): the engine registered under that name. If this PC's source build is not mapped,
  the newest writable source build in the sandbox is used instead (an engine source next to your projects, or a
  registered folder), and the GUID is registered for it, so the `.uproject` works unchanged.
- no association: the newest engine.

If there is no match, the Unreal page says why and what to do. The same rule decides the engine that is on `PATH`.

## What is registered

So that Unreal's own tools find the engines as on a normal PC, every boot writes:

- the launcher's `LauncherInstalled.dat` (one entry per version, the preferred engine; your other entries are kept),
- `HKLM\SOFTWARE\EpicGames\Unreal Engine\<major.minor>` `InstalledDirectory` for each installed version,
- `HKCU\Software\Epic Games\Unreal Engine\Builds` for source builds (and the GUID of a project that names one),
- the `.uproject` file association (UnrealVersionSelector).

This is all inside the sandbox; nothing is registered on your PC.

## PATH and variables

The folders with `Build.bat`, `RunUAT.bat` and the other batch files of the project's engine come first on `PATH`. The
engine's `Binaries\Win64` (the editor, `UnrealEditor-Cmd.exe`) and the build tool's folder are added at the end, because
they hold many DLLs that other programs would otherwise load. `UE_ROOT` is the engine folder and `UE_ENGINE_DIR` its
`Engine` folder. For Unreal 5.8 and later, the editor's MCP server is added to Claude Code and Codex.

## The derived data cache

`toolchains.unreal.derivedDataCache` chooses where Unreal's local derived data cache (compiled shaders; 10-100 GB) lives:

- `"pc"` (default): this PC's own cache, so the PC's editor and the sandbox share one and clearing it on the PC clears
  both. The folder is `UE-LocalDataCachePath` on this PC (saved user or machine environment) if set, else
  `%LOCALAPPDATA%\UnrealEngine\Common\DerivedDataCache` of the user who launches (created when missing). It is mapped
  writable at `C:\PcInstalls\unreal\DDC` and the sandbox sets `UE-LocalDataCachePath` to it. When the folder cannot be
  used the launch notes say why and the sandbox keeps its own cache (`"persisted"`).
- `"persisted"`: `tools\unreal\ddc` on the data disk, kept between sandboxes.
- `"local"`: Unreal's own place on the sandbox's disk (rebuilt every boot).

`toolchains.unreal.derivedDataCacheMaxGb` (default 20; 0 = never) keeps the `"pc"` or `"persisted"` folder small: each
boot, in the background, the sandbox deletes files not used for 30 days, then the least recently used until the folder
fits (links are never followed). Only the sandbox trims, so a shared `"pc"` folder is trimmed from one side. Unreal
makes the files again, so only build time is lost. `sandbox unreal clear-cache` (also a button on the Unreal page and
menu) empties the cache in use after asking. uv's package cache has the same cap, `toolchains.uv.cacheMaxGb` (default
10), trimmed with `uv cache prune` and then `uv cache clean`.

## The build disk (Unreal build outputs)

With `storage.buildDisk.enabled` the sandbox keeps a disk image (`<storage>\build-disk\build.disk` on the PC) mounted at
`C:\BuildDisk`, and shows these folders of each project from it, at the same paths: `Intermediate`, `Binaries`,
`DerivedDataCache`, `Saved\Cooked`, `Saved\StagedBuilds`, `Saved\ShaderDebugInfo`, and each code plugin's
`Intermediate` (its `Binaries` only when it has a `Source` folder). Thousands of small build files stop going through
the shared project folder; the disk survives the sandbox, so the next build is incremental. A real build is only about
10 % faster (compiling is CPU-bound); listing and deleting many files is 5 to 50 times faster.

- **A folder with git-tracked files is never moved**, and neither are `Source`, `Content`, `Config` or `.git`.
  `storage.buildDisk.folders` adds folders (for example `node_modules`) for any project that has them.
- **The first time**, a folder that already has files on the PC (checked-in DLLs, an earlier build) is copied to the disk
  once, then shown from the disk. Folders that need no copy are shown from the disk before the first session starts.
  A copy runs in the background and the folder stays on the share until it ends. A folder is never moved while a build
  program runs (UnrealBuildTool, cl, link, MSBuild, cargo, rustc ...): it waits until none does. Before the first build
  of a big project wait for `C:\BuildDisk\.builddisk\ready`. With `copyBinaries` off, the files are in
  `C:\BuildDisk\p\<project>-<hash>`.
- **Binaries are copied back.** The PC's editor looks in the project's own `Binaries`, which the disk hides from the
  sandbox. Only after a build ends (15 seconds without a write and no build program running) and at shutdown, changed files of each
  bound `Binaries` folder are copied to the real folder on the PC. A folder is copied whole or not at all: if a DLL in
  it is being written or the PC's editor has it loaded, the folder waits and the `.modules` manifest goes in last. A
  file that is newer on the PC is never overwritten, nothing is ever deleted, and each file goes in under a temporary
  name and is then moved in. One log line per pass. `storage.buildDisk.copyBinaries: false`
  turns it off.
- **After a sandbox that was killed**, the next one removes the build files written in the last minute before the
  disk's last flush (the disk is flushed within 30 seconds of a write, never when idle); they are rebuilt. That check
  walks the whole disk, so it runs in the background and nothing is moved to the disk until it is done (builds before
  `ready` go to the project folder). A disk that
  is slow or offline is never deleted: the sandbox starts without it. Only a disk with a wrong layout or no readable
  file system, or errors chkdsk cannot fix, is made new. If a build then fails oddly, `sandbox build-disk
  reset` on the PC starts the disk from scratch.
- The engine's `Engine\Saved\UnrealBuildTool` cache is not moved yet (not tried with the bind filter).

## Vault assets (Fab and Marketplace)

`pcInstalls.unrealAssets` (default `"auto"`) maps the launcher's vault cache of this PC (the packs you downloaded)
read-only at `C:\PcInstalls\unreal\Vault`, so what you download on your PC is there for the agents at once. The Unreal
page lists the packs.

## Crash debugging

The Windows debuggers (`cdb.exe`) are kept with the Windows SDK on the data disk. The Unreal page shows whether they are
there, and the agent guide tells agents to use `cdb` on crash dumps.

## The Unreal page

Menu: Sandbox, Unreal Engine. It is also a page in the web UI. It shows the engines in use, what each project builds
with and why, the launcher and the room left for engines, Visual Studio as UnrealBuildTool sees it, the derived data
cache, the engines of this PC (with "Register an engine folder..."), and the vault packs. On the command line:
`sandbox unreal` (or `sandbox unreal status`) prints it, `sandbox unreal launcher` opens the Epic Games Launcher in the
running sandbox, and `add-engine` and `forget-engine` are above.

## Godot

`toolchains.godot` (on when the project has a `project.godot`) installs the official Godot build from
godot-builds, checked against the release's `SHA512-SUMS.txt`, into `tools\godot\<version>` on the data disk (kept
between sandboxes; the .NET build goes in `<version>-mono`). `godot` (the console build) is on PATH and `GODOT_BIN`
is the editor exe, so `godot --headless --export-release "Windows Desktop" build\game.exe` works once the export
templates are in. The editor is self-contained (a `_sc_` file beside it): its settings live in `editor_data\` next to
the exe, on the data disk, not in the profile. The Godot app from Apps is not installed when this is on.

| Setting | What it does |
| --- | --- |
| `version` | `"project"` (default) = the version `project.godot` was saved with, else the newest stable; or a version such as `"4.3"` |
| `dotnet` | the .NET (C#) build and the .NET SDK: `true`, `false`, or `"auto"` = when the project has a `.csproj` next to `project.godot` |
| `exportTemplates` | also the export templates for that version (~1.2 GB), needed for `--export-release` |
| `keepVersions` | how many Godot versions to keep; older ones are removed |

With no GPU (vGPU off) the sandbox puts Mesa's software OpenGL next to the exe, so the editor still opens, only slower.

## Game-development apps

[Apps and tools](toolchains.md#apps-and-tools) has Krita (painting), Inkscape (vector graphics), Audacity (sound) and RenderDoc (graphics debugging):
turn them on in Apps and they are installed in the sandbox.

## Looking at assets before import

Turn on F3D (models), nomacs (textures) and ImageMagick (conversion and contact sheets) on the Apps page, or list
`f3d`, `nomacs` and `imagemagick` under `apps` in `.sandbox-config.json`. They are kept on the data disk with the other
apps, so they are downloaded once.

- Double-click a model (FBX, glTF/GLB, OBJ, STL, PLY, 3DS, USD) to open it in F3D, or a texture (TGA, PSD, DDS, EXR)
  to open it in nomacs. The file types are set again on every boot. HDR files are not opened by nomacs: ImageMagick
  converts them to PNG.
- F3D draws with OpenGL. When the sandbox has no GPU (vGPU off) the sandbox puts its software OpenGL (Mesa) next to
  F3D, so it works, only slower.
- An agent that has F3D or ImageMagick is told how to render a still of each model and a contact sheet of the
  textures. Models are drawn Y-up by default; files made in Unreal's space need Z-up.
- Previews go in the package's `previews\` folder (for example `Packages\<slug>\previews\`), next to its `source\`
  files, so you can look at them before anything is imported into the game.
