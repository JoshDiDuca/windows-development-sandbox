# Build disk: a persistent local NTFS disk for build outputs (2026-12)

Status: design, not built. Base: master after the current round merges. Owner's rule: "get it working with perfection,
and it must not do anything bad to my host when I enable it".

## 1. Summary

- **What:** one disk image file on the PC (`<storage>\build-disk\build.disk`, a dynamic VHDX without the `.vhdx`
  extension). The sandbox itself creates, attaches and formats it and mounts it at `C:\BuildDisk`. It survives the wipe.
- **How builds get there:** the guest's bind filter (the same Windows component that shows mapped folders) redirects
  each build-output folder of a project, **in place**, to the disk: `C:\Projects\AgentProjects\Game\Intermediate` keeps
  its path but its files live on `C:\BuildDisk`. No links, no second copy of the project, no changed commands.
- **The PC never mounts, opens or parses the image.** It only creates the folder, maps it, looks at the file's size and
  deletes it on request. No elevation on the PC, no driver, no service.
- **Default off.** `storage.buildDisk.enabled`. A repo's `.sandbox-config.json` cannot set it.
- **Measured here** (section 2): small-file work 5x to 50x faster than the share; a real UnrealBuildTool build 10 %
  faster (compiling is CPU-bound); the share carries one file's block I/O instead of thousands of file operations.

The pitch said "links from the project into the disk, or the project lives on the disk". Both were replaced: links
cannot be made on mapped folders (confirmed), and a project that lives in the image would be invisible on the PC unless
the PC mounted a disk a hostile guest wrote. The bind filter gives the same result with neither problem.

## 2. Experiments (this sandbox, 2026-12-20, Windows 10.0.22621, 32 logical cores, 42 GB)

The guest user is an elevated administrator (`whoami /groups`: High Mandatory Level). All files were made under
`C:\AgentData\cache\bd-experiment*` (a mapped folder) and the scratchpad, and removed afterwards.

### 2.1 Creating and mounting an image inside the guest

| Try | Result |
| --- | --- |
| `diskpart /s` with `create vdisk ... type=expandable` | **Fails**: `Virtual Disk Service error: The service failed to initialize.` (exit -2147212287). VDS event: `Unexpected provider failure ... 80004005@02000014`. |
| `New-VHD`, `Mount-VHD` | Not present (no Hyper-V module). |
| `Get-Disk`, `Initialize-Disk -Number 1` | **Fail**: `No MSFT_Disk objects found` (the storage WMI provider sees no disks). `Win32_DiskDrive` does list them. |
| `chkdsk X: /scan` | **Fails**: `Class not registered ... A snapshot error occured`. `chkdsk X:` and `chkdsk X: /f /x` work. |
| virtdisk.dll `CreateVirtualDisk` (V2, dynamic) + `OpenVirtualDisk` + `AttachVirtualDisk(PERMANENT_LIFETIME \| NO_DRIVE_LETTER)` on guest `C:` | **Works**: `attached \\.\PhysicalDrive1`. |
| The same on a mapped folder (`C:\AgentData\cache\bd-experiment\share.vhdx`, 16 GB max) | **Works**: create 28 ms, attach 18 ms, file starts at 4 MB. |
| Partition + format: `IOCTL_DISK_CREATE_DISK` (GPT) + `IOCTL_DISK_SET_DRIVE_LAYOUT_EX` + fmifs `FormatEx` (the code of `native/csharp/StorageHelper/Volumes.cs`, compiled unchanged with csc) | **Works** on both. |
| `mountvol U: <volume>` and `mountvol C:\Build <volume>` (empty folder) | **Works**; NTFS with reparse points. |
| An image named `plain.disk` (no `.vhdx`) | **Works**: create, attach, detach. |
| Fixed-size image (flag 1), 1 GB, on the share | Works, 314 ms, the file is 1 GB at once. Not chosen: a fixed image takes its whole cap from the PC's drive on day one. |

So the guest needs a small C# helper (virtdisk + IOCTL + fmifs); diskpart and the Storage cmdlets are unusable.

### 2.2 While attached, what the share allows on the image file

Second open read-only: allowed (a copy works). Open for write, delete, rename, a second attach: all refused with
`The process cannot access the file because it is being used by another process` (attach `rc=32`). Not tested across two
VMs (only one sandbox can run here); the refusal comes from the PC's file system, so it should hold, but the design does
not rely on it (section 4, step 3).

### 2.3 Links

| Try | Result |
| --- | --- |
| `mklink /J <share>\proj\Intermediate U:\out\Intermediate`, `mklink /D` the same | **Access is denied** (links cannot be made on mapped folders). |
| On the image: `mklink /J`, `/D`, file symlink, `/H`, move-over | All work. |
| Junction and file symlink **from the image to the share** | Work; an edit through the link changes the share file. |

### 2.4 The bind filter (the chosen mechanism)

`bindfltapi.dll` `BfSetupFilter(NULL, 0, <virtual root>, <target>, NULL, 0)`, already used by `sandbox/csharp/BindMount.cs`.

| Try | Result |
| --- | --- |
| Map `<share>\proj\Intermediate` (exists on the share, holds `old.txt`) onto a local folder | `0x0`. The path now shows only the local folder; new files land locally; `old.txt` is hidden, not deleted. The folder is a plain directory (no reparse attribute); junctions and rename-over work inside it. |
| Map `<share>\proj\Binaries` when the share has no such folder | `0x0`. The folder appears in the parent's listing and works. Nothing is created on the share (checked after unmapping). |
| Target on the mounted image (`C:\BuildDisk\...`) | Works (all Unreal runs below). |
| Map the same root twice | Second call `0x80070057`. |
| Unmap while a file is open | `0x0`; the open handle keeps working; the share's own content shows again. Unmap twice: `0x80070490`. |
| Detach the image while a folder is still bound | Detach succeeds; the bound path then reports "does not exist" until unmapped. So: unbind first, then detach. |

### 2.5 Speed

`bench.js` (Node): 50 000 files of 0.5 to 8 KB in 100 folders (write, stat all, read a third, delete), 4 x 256 MB files
with fsync, and a compile-like load (16 processes x 150 units: read 30 headers, write `.rsp`, `.obj` via temp + rename,
`.d`). A second process wrote and stat-ed one file on the plain share every 100 ms ("share latency").

| Workload | Share directly | Image on the share | Guest C: |
| --- | --- | --- | --- |
| 50k small files: write | 50.7 s (986 files/s) | 10.5 s (4 780/s) | 5.9 s (8 522/s) |
| stat 50k | 27.7 s | 0.5 s | 0.9 s |
| read 16.7k | 17.3 s | 0.36 s | 0.6 s |
| delete 50k | 41.9 s | 1.6 s | 3.6 s |
| 1 GB big files: write / read | 939 / 2 716 MB/s | 752 / 9 062 MB/s | 208 / 864 MB/s |
| compile-like, 2 400 units | 14.5 s (166 units/s) | 1.9 s (1 264/s) | 2.1 s (1 167/s) |
| share latency p99 / max in the compile-like run | 69 / 105 ms | 1.9 / 1.9 ms | 233 / 233 ms |

The image is as fast as (or faster than) the sandbox's own disk, and it does not use the 40 GB `C:`.

Real UnrealBuildTool (UE 5.8.4, `BdProbeEditor Win64 Development`, a throwaway project: 400 actor classes + one plugin,
`-DisableUnity`, 415 actions, 2 507 files / 2.8 GB of `Intermediate`):

| Run | Seconds | Share latency p99 / max | Notes |
| --- | --- | --- | --- |
| Project on the share, nothing redirected | 157 and 161 (two runs) | 9.6 / 82 ms and 11.4 / 975 ms | |
| `Intermediate` + `Binaries` (project and plugin) bound to the image | 145 | 7.1 / 1007 ms | Nothing written to the share's project folder except `Saved`. |
| Same, default (unity) build, no change | 4.0 | 4.6 / 4.6 ms | "Target is up to date". |
| Same, one `.cpp` edited | 30 | 19.5 / 44 ms | 4 actions. |

What this shows, and what it does not:

- A real build is about 10 % faster. Compiling is CPU-bound and the share is fast for large files.
- **The share-latency probe shows no difference for a real build** (one spike near 1 s in both the bound run and one
  plain run; the cause was not found, and source files and the engine are read through shares in both cases). The
  synthetic runs above do show it (p99 69 ms -> 1.9 ms).
- So the stall benefit for Unreal is an inference, not a measurement: every `.obj`, `.rsp`, `.d`, `.dep.json`, PCH and
  `.pdb` (2 507 files here, far more in a real game) stops being a separate create/write/close on the PC, where the
  PC's scanner sees each one. Nothing here reproduces a share stall, so nothing here proves they end.
- Do not promise a build-time multiple for Unreal. Promise that project build outputs leave the share.

Also seen: UnrealBuildTool keeps a cache of small files in the engine folder
(`<engine>\Engine\Saved\UnrealBuildTool\Cache`, 54 485 files on this PC's engine; these runs added 1 264). That is
through a share too, on every build. Package B binds it as well (below). Those 1 264 files were left in place: they
are ordinary cache entries and deleting from the owner's engine folder was not mine to do.

With `-DisableUnity` every run here recompiled all 415 actions ("no existing makefile"), bound or not. It was not
checked twice on the plain share, so treat it as a UBT flag effect to confirm, not as a finding.

### 2.6 Killed sandbox

The VM cannot be killed from inside; two stand-ins, both during 16 parallel writers:

- **Copy of the image file taken mid-write** (what the PC's file holds if the VM dies): attaches in 424 ms, the volume
  mounts, `fsutil dirty query`: NOT dirty, `chkdsk`: no problems, 15 386 of the files present.
- **`DetachVirtualDisk` under load** (1.7 s; writers get I/O errors, event 51): re-attach, NOT dirty, `chkdsk`: no
  problems, 21 912 files.

- **File contents** (`integrity.js`: 8 writers, each file's SHA-256 prefix is in its name, written as temp + rename;
  volume flushed at 20 s (the flush took 2.4 s), copy taken 6 s later): of 40 549 files in the copy, **0 had wrong
  contents**; 8 unfinished `.tmp` files. One trial: it shows the usual case, it does not prove a torn file is impossible.

NTFS's journal and the VHDX log recover the structure on the next attach. NTFS does not journal file data, so a file
written in the last seconds before a kill could exist with the right size and wrong bytes, and a build tool that
trusts timestamps would call it up to date. Ending without a clean detach is the normal case here (the owner closes
the window or ends the process; `IdleShutdown` only acts for headless sandboxes), so the design does not rely on a
clean detach: see "Unclean end" in section 4.

### 2.7 Other facts

- A dynamic image never shrinks: after deleting everything the file stayed at its largest size (9.0 GB with 6 GB in use).
- The share reports the PC drive's free space to the guest (`dir` on the share: 400 GB), so the guest can check it.
- Recursive deletes do not follow a junction into its target (`rm -rf`, `Remove-Item -Recurse`, `rd /s /q`,
  `fs.rmSync`, `git clean -fdx` all left the target intact); `robocopy /MIR` does. Not relevant to the bind design
  (a bound folder is not a link), recorded because it killed the "linked view" variant.
- A linked view on the image (junctions to `Source`/`Content`/`Config`, a symlinked `.uproject`, real `Intermediate`/
  `Binaries`) also builds (139 s) and stays incremental, but the project gets a second path, new top-level folders land
  only on the image, and mirror tools can empty the owner's `Source` through it. Rejected.

## 3. Decision

| Question | Decision | Why |
| --- | --- | --- |
| Where do outputs go | In-place bind of chosen output folders to `C:\BuildDisk\p\<project>\<relative path>` | Paths do not change (UBT, PDBs, agents, docs all keep working); works on mapped folders; nothing of the owner's is reachable through it. |
| Does the project live on the image | No. Source, Content, Config, `.git` stay on the share | The PC keeps seeing and editing the project; the PC never has to mount a guest-written disk. |
| How many images | One, for all projects | One cap, one file to delete, one attach. Only one Windows Sandbox runs at a time. |
| Where on the PC | `<storage root>\build-disk\build.disk`, the folder mapped read-write at `C:\AgentBuildDisk` | Own folder that holds nothing else; outside the data folder (so it is not inside a `storage.contained` image, not in `data clean` walks). |
| Who creates and mounts it | The guest, with `sandbox/csharp/BuildDisk.cs` | No elevation, driver or mount on the PC. |
| Image type | Dynamic VHDX, virtual size `maxGb`, one GPT partition, NTFS, label `BuildDisk`, file name without `.vhdx` | Takes only what is used; double-clicking it on the PC does nothing. |
| HCS attached disk (the roadmap item in native-parity) | Not needed for this | The HCS engine is alpha and disabled; this works on Windows Sandbox today. |

### What is bound

For each project of the sandbox (every `ProjectSpec`, at boot and when one joins), at each of its guest paths:

- Unreal (a `*.uproject` in the project root): `Intermediate`, `Binaries`, `DerivedDataCache`, `Saved\Cooked`,
  `Saved\StagedBuilds`, `Saved\ShaderDebugInfo`; and for every folder under `Plugins` (at most 4 levels down) that holds
  a `*.uplugin`: its `Intermediate`, and its `Binaries` **only when it also has a `Source` folder** (a Fab code plugin
  that ships only binaries keeps them).
- Anything else: nothing, unless the owner lists relative folder names in `storage.buildDisk.folders` (for example
  `node_modules`, `obj`, `build`). Each is bound in every project where it exists in the project root.
- **DEFERRED (lead's decision, not built):** the engine's build-tool cache, `<UE_ROOT>\Engine\Saved\UnrealBuildTool`, when an Unreal engine is set up
  (untested with the bind: acceptance check in package B; drop it if UnrealBuildTool misbehaves).
- **Never a folder with files tracked by git:** `git ls-files -- <folder>` (real git, 20 s limit, first line only)
  must print nothing, otherwise the folder stays on the share and a note says so. Edits to tracked files must reach
  the PC.
- Rust: `AGENT_CARGO_LOCAL_BASE` becomes `C:\BuildDisk\cargo-target`, so Rust targets survive the wipe (package C).

Left on the share on purpose: `Saved\Logs`, `Saved\Crashes`, `Saved\Config`, `Saved\Autosaves`, `Saved\Collections`
(small, and the owner or the agents read them from the PC).

**First time a folder is bound** (its folder on the disk does not exist yet): if the share's folder exists and is not
empty, it is copied to the disk once (robocopy, `/E /XJ`, heavy pool), then bound. That keeps checked-in DLLs in
`Binaries` and makes the first build incremental (same paths). Until the copy ends the folder is not bound.

### What the owner sees on the PC

- The project's `Intermediate`/`Binaries` on the PC stop changing: sandbox builds are no longer in them. The PC's own
  editor builds there as before, and no longer fights the sandbox over locked DLLs.
- **Open decision for the owner:** the PC editor will not find binaries built in the sandbox. If the PC has Visual
  Studio it compiles its own; if not, it asks to rebuild and fails. A "copy `Binaries` back to the share after a build"
  step is cheap (a few large files) but is new behaviour: not in these packages.
- Packaged builds go where `-archivedirectory` says, as today.

## 4. Lifecycle

1. **Launch (PC):** if enabled, `prepareBuildDisk` (package A) makes the folder, runs the checks of section 5 and
   adds the mapping. Any failed check: no mapping, one launch note, the sandbox starts as today.
2. **Boot (guest):** soft task `buildDisk` (stage 1, `after: []`). Compile `BuildDisk.exe`, then
   `BuildDisk attach C:\AgentBuildDisk\build.disk C:\BuildDisk <maxGb> <minFreeGb>`: create if missing (refused when the
   share reports less than `minFreeGb` free), attach, partition and format only an image this call created, mount.
   Then per project: copy-once and bind. Typical time: under 2 s when nothing has to be copied.
3. **Attach problems** (decided by what failed, never by one generic "failed"):
   - The file cannot be opened or attached because it is in use or access is denied (`rc=32`, `rc=5`; a scanner on
     the PC, a second VM): retry 5 times, 2 s apart, then boot **without** the disk and leave the file alone.
     Outputs go to the share as today. Note: "The build disk is in use on this PC; this sandbox runs without it."
   - Attached, but no volume in 15 s, or not exactly one NTFS volume, or `chkdsk C:\BuildDisk /f /x` (5 minute limit)
     ends with errors it could not fix: this is proven damage. Detach, delete the image, make a new one, and say
     "The build disk was damaged and was made new; the next builds start from scratch."
   - Any other error: boot without the disk, leave the file alone, show the error text.
4. **Unclean end** (the usual end). On the disk's root the guest keeps `.builddisk\state.json`:
   `{ "clean": boolean, "flushedAt": <ms> }`.
   - After attach it writes `clean: false`. Every 30 s, and when a session ends, the daemon flushes the volume
     (`BuildDisk flush`: `FlushFileBuffers` on the volume handle; measured 2.4 s under heavy load, so it runs in the
     background, never two at once) and then writes `flushedAt` (the time the flush **started**).
   - A clean detach writes `clean: true` before unmounting.
   - On attach, when `clean` is false: every file under `C:\BuildDisk` whose last-write, creation or change time is
     later than `flushedAt - 60 s` is deleted (a missing output is rebuilt; a wrong one would be trusted). One note:
     "The last sandbox ended without closing the build disk; N recent build files were removed and will be rebuilt."
     A missing or unreadable `state.json` on an existing image counts as `flushedAt = 0`: everything is removed.
   - The walk is bounded by the disk (50 000 stats took 0.5 s here) and runs before any folder is bound.
   - Left over: a file opened before the last flush and still being written at the kill keeps an old timestamp.
     Linkers do this. Unreal re-links when any `.obj` is newer than the output, which covers the usual case; the docs
     tell the owner that `sandbox build-disk reset` is the answer to a build that fails oddly after a crash.
5. **Running:** the daemon re-scans for new plugin folders when a session starts and when a project joins.
6. **Shutdown:** `IdleShutdown.shutDown()` unbinds every folder, then `BuildDisk detach` (10 s limit).
7. **Reset (PC):** `sandbox build-disk reset` deletes the file when no sandbox is running. Also the way to shrink
   it or to apply a changed `maxGb`.

Two sandboxes: Windows Sandbox runs one at a time, and the tool already knows whether one runs
(`sandboxState()` in `src/host/sandbox/platform.ts`). If an engine ever runs two, the second gets "in use" from the
PC's file system (2.2, not verified across VMs) and boots without the disk, by the rule above. A PC-side editor never
touches the image.

## 5. Host safety

The image and everything in its folder are written by a hostile guest.

| Threat | Mitigation |
| --- | --- |
| The PC parses a crafted VHDX or NTFS volume | **The PC never attaches, mounts or reads the image.** Host code only calls `lstat`, `readdir` on the folder and `safeRemove`. No VHDX header parsing on the PC (so nothing to get wrong, and a pending log after a kill is not a problem). A self-test fails if `src/host/storage/build-disk` imports `node:child_process` or names `build.disk` in a call other than `lstat`, `statfs` and `safeRemove`. |
| The owner double-clicks the file | Named `build.disk`: Explorer has no handler. The docs say never to attach it by hand in Disk Management. |
| A differencing image whose parent points at a PC file | Only matters to whoever attaches it: the guest. On the PC it is bytes. |
| The image path is swapped for a link | Links cannot be made on mapped folders. The host still runs `assertNoLinks(storageRoot, folder)` before mapping and before reset, requires the folder to be a real directory, and treats any entry that is not the regular file `build.disk` as a reason not to map (note: "unexpected files in the build disk folder; run sandbox build-disk reset"). Reset removes the entries without following links. |
| Filling the PC's drive | Honest growth is capped: the volume is `maxGb` (default 128) and a dynamic VHDX cannot grow past its virtual size plus about 0.1 % metadata. The guest refuses to create or attach when the PC drive has under `minFreeGb` (default 30). The PC refuses to map when the file is larger than `maxGb` x 1.01 + 1 GiB or the drive has under `minFreeGb` free. **Limit, stated plainly:** a hostile guest can write any file into a read-write mapped folder until the drive is full; that is already true of the project and data folders today. This feature adds one more such folder and no new capability. |
| More rights on the PC | None: no elevation, no service, no scheduled task, no driver, no ACL change beyond creating one folder under the storage root (which inherits the root's permissions). |
| An untrusted repo turns it on or points it elsewhere | `storage` is not in `LocalOverridesSchema` (a strict object): `.sandbox-config.json` with `storage.buildDisk` is refused. Test added. The path is not a setting at all. |
| Secrets | The image, the folder and `run\build-disk.json` hold no secret. `session.json` gets only `maxGb`, `minFreeGb`, `folders`. |
| Guest status text shown on the PC | `run\build-disk.json` is read with zod and printed through `safeText`. |
| Two VMs write one image | One Windows Sandbox at a time. Otherwise the PC's file system refuses the second writer (2.2); that refusal means "boot without the disk", never "delete". Not verified across VMs: acceptance check. |
| A good image deleted by mistake | The guest deletes the image only on proven damage (section 4, step 3). The PC deletes it only on `sandbox build-disk reset`, which asks first and refuses while a sandbox runs (`sandboxRunningOrFail()`). |
| Owner's project files | Bound folders are outputs only; the share's copies are hidden, never deleted. The one copy step reads from the share and writes to the disk. `.git`, `Source`, `Content`, `Config` and the project root can never be bound (refused in `plan.ts`). |
| Backup or sync tools on the PC | A large, constantly changing file: the docs say to keep the storage root out of OneDrive and similar. |

## 6. Settings

```jsonc
"storage": {
  "buildDisk": {
    "enabled": false,   // Yours only: a project file cannot set it.
    "maxGb": 128,       // 16-2048. Size of the disk; the file on this PC grows up to this. Changing it needs a reset.
    "minFreeGb": 30,    // 5-500. Not created or used when this PC's drive has less free space than this.
    "folders": []       // Extra folder names (relative, in the project root) to keep on the disk, e.g. "node_modules".
  }
}
```

Descriptions for the schema (plain English):

- `enabled`: "Keep build outputs (Unreal Intermediate and Binaries, Rust targets) on a disk image the sandbox mounts as
  a local drive, instead of writing them through the shared project folder. Faster, and it survives the sandbox. The
  outputs are then not in the project folder on this PC. Yours only: a project file (.sandbox-config.json) cannot set it."
- `folders`: each entry matches `^[A-Za-z0-9._-]+(\\[A-Za-z0-9._-]+){0,3}$`, is not `.git`, `Source`, `Content`,
  `Config`, and has no `.` or `..` part.

## 7. Packages

Worktrees only under `C:\Projects\AgentProjects\windows-sandbox\.worktrees\`. Order: A, then B (needs A's mapping and
session fields), then C. Each ends with build, `ALL TESTS PASSED`, lint, format check, docs, version bump.

### Package A: `feat/build-disk-host` (PC side)

Owns: `src/core/schema/config.ts` (storage block), `src/core/config/defaults.ts`, `config.example.json`, `schemas/*`,
new `src/host/storage/build-disk/{layout.ts,prepare.ts,index.ts}`, `src/host/launch/mappings.ts` (one entry),
`src/shared/paths/guest-paths.ts` (two constants), `src/shared/channel/` (status schema + `RunDir` reader), `src/host/launch/session-file.ts` and the session type in `src/core/types.ts`, `src/app/features/storage/storage.def.ts` + `storage.run.ts`, the `sandbox status` view in
`src/app/features/sandbox/sandbox.def.ts`, `src/selftest/build-disk.test.ts`, `docs/configuration.md`,
`docs/security.md`, `docs/commands.md`, `docs/troubleshooting.md`.

1. Schema: `storage.buildDisk` as in section 6; `DEFAULTS` and `config.example.json` equal.
2. `guest-paths.ts`: `GUEST.buildDiskImages = 'C:\\AgentBuildDisk'`, `GUEST.buildDisk = 'C:\\BuildDisk'`. Image file
   name constant `BUILD_DISK_FILE = 'build.disk'` in `src/shared/paths`.
3. `layout.ts`: `buildDiskPaths(storageRoot)` -> `{ folder: <root>\build-disk, image: <folder>\build.disk }`.
4. `prepare.ts`: `prepareBuildDisk(config, storageRoot, probes): BuildDiskPlan`, where
   `BuildDiskPlan = { mapping: ResolvedMapping | null; note: string | null }`. Steps, in order; each failure returns
   `mapping: null` and a short note with a fix:
   - not enabled -> `{ null, null }`;
   - `mkdir` the folder (not recursive past the storage root); `assertNoLinks(storageRoot, folder)`; `lstat` says
     directory;
   - `readdir`: every entry must be named `build.disk` and `lstat` must say a regular file (not a link, not a folder);
   - image size (if present) <= `maxGb * 1.01 GiB + 1 GiB`;
   - free space of the folder's drive (`fs.statfs`, Node 22.0 has it) >= `minFreeGb`.
   `probes` carries `freeBytes` so tests need no real drive.
5. No lease file: one sandbox runs at a time (section 4).
6. `mappings.ts`: after the data mappings, push the plan's mapping (`readOnly: false`); add its guest path to `taken`.
   Notes go to the launch notes (`notes` parameter of `collectMappings`). `session.json` (written by
   `src/host/launch/session-file.ts`): `buildDisk: { maxGb, minFreeGb, folders } | null`.
7. Status: guest file `run\build-disk.json`, zod
   `{ state: 'ready' | 'preparing' | 'off' | 'failed', message: string (max 200), sizeGb, usedGb, bound: number }`.
8. Operations (shared core, all surfaces): `storage.buildDiskStatus` (rows: setting, file on this PC and its size,
   limit, used inside, last message) and `storage.buildDiskReset` (CLI `sandbox build-disk` and
   `sandbox build-disk reset`; asks first; refuses with `fail` when `sandboxRunningOrFail()` says one runs; removes every
   entry of the folder with `safeRemove` after `assertNoLinks`). One row "Build disk" in the `status` view.
9. Tests (critical): `.sandbox-config.json` containing `storage.buildDisk` is refused; `prepareBuildDisk` returns no
   mapping for: a junction as the folder (test makes it in a temp folder on local disk), an extra entry, a folder named
   `build.disk`, an oversized file (sparse temp file via `truncate`), low free space; reset refuses while a sandbox
   runs (inject the check) and deletes otherwise; the source scan of section 5.

Acceptance: with the setting off, the `.wsb` text is byte-identical to before. With it on, the `.wsb` has one more
`MappedFolder` (`<storage>\build-disk` -> `C:\AgentBuildDisk`, not read-only).

Pitfalls: `assertNoLinks` fails when the target is outside the root: pass the storage root, not the data path. Under
an all-users install do not call `Set-Acl` on the new folder (CLAUDE.md gotcha): inheritance is enough.

### Package B: `feat/build-disk-guest` (sandbox side)

Owns: new `sandbox/csharp/BuildDisk.cs`, `src/guest/runtime/csc.ts` (one `SOURCES` entry), new
`src/guest/builddisk/{plan.ts,recover.ts,build-disk.ts,status.ts}`, `src/guest/boot/graph.ts` (the task and a new
`BootStateKey` `'buildDisk'`), `src/guest/boot/boot.ts` (the task's function, in the map that holds `ptyhost: async
() =>`), `src/guest/daemon/idle-shutdown.ts`, `src/guest/daemon/project-provisioner.ts` (`ProjectProvisioner`: bind a
joined project), `src/guest/daemon/sessions.ts` (`SessionManager.start`: re-scan; session end: flush),
`src/shared/system.ts` (add `chkdsk: () => system32('chkdsk.exe')`; `robocopy` and `shutdown` are there),
`src/guest/boot/guide.ts`, `src/selftest/build-disk-guest.test.ts`, `docs/game-engines.md`, `docs/toolchains.md`.
Add `builddisk/plan` to the importable guest files in CLAUDE.md and the `layout` suite if a host test imports it.

1. `BuildDisk.cs` (C# 5, Allman, `NativeMethods`, `Win32Exception`, handles closed in `finally`). Take the virtdisk
   declarations from `native/csharp/StorageHelper/VirtualDisk.cs` and the partition/format/mount code from
   `Volumes.cs` (copy; the sandbox folder cannot reference `native/`). Verbs and exit codes (0 done, 1 failed,
   2 refused, 5 dirty, 6 no room, 7 in use or access denied (virtdisk `rc` 32 or 5), 8 attached but no usable NTFS
   volume):
   - `attach <image> <mountDir> <maxGb> <minFreeGb>`: refuse unless `<image>` is exactly
     `C:\AgentBuildDisk\build.disk` and `<mountDir>` is `C:\BuildDisk`, empty and not a reparse point. If the image is
     missing: `GetDiskFreeSpaceEx` on its folder, exit 6 under `minFreeGb`; `CreateVirtualDisk` (VHDX, dynamic,
     `maxGb`); attach (`PERMANENT_LIFETIME | NO_DRIVE_LETTER`), `Partition`, `WaitFor` volume 15 s, `Format` label
     `BuildDisk`. If it exists: open with **`OPEN_VIRTUAL_DISK_FLAG_NO_PARENTS`**, attach, wait for the volume, require
     NTFS and exactly one partition; never format an existing image. Then `SetVolumeMountPoint`, then
     `FSCTL_IS_VOLUME_DIRTY` -> exit 5 when set. Print one line of JSON: `{ "sizeBytes":, "freeBytes": }`.
   - `flush <mountDir>`: `FlushFileBuffers` on the volume handle.
   - `detach <image> <mountDir>`: `DeleteVolumeMountPoint`, `FlushFileBuffers` on the volume, `DetachVirtualDisk`.
   - `bind <virtualRoot> <target>`: refuse unless `<target>` starts with `C:\BuildDisk\p\` and has no `..`;
     `BfSetupFilter(NULL, 0, ...)`; `0x80070057` (already mapped) counts as done.
   - `unbind <virtualRoot>`: `BfRemoveMapping`; `0x80070490` counts as done.
2. `plan.ts` (pure, tested): `outputFolders(project, list, extra): string[]` implements "What is bound" with a `list`
   callback (bounded: at most 2 000 directory reads, 4 levels under `Plugins`); `diskFolder(projectGuestPath, rel)` ->
   `C:\BuildDisk\p\<leaf>-<fnv1a of the lower-cased guest path, 8 hex>\<rel>` (same hash as `CargoShim.TargetOf`);
   `isAllowed(rel)` refuses empty, absolute, `..`, `.git`, `Source`, `Content`, `Config`.
   `recover.ts` (pure, tested): `suspects(files, state)` implements the "Unclean end" rule over a list of
   `{ path, mtimeMs, birthtimeMs, ctimeMs }`; `attachOutcome(exitCode)` -> `'ready' | 'retry' | 'withoutDisk' |
   'remake'` implements step 3 (7 -> retry then withoutDisk; 8 -> remake; 5 -> chkdsk, then remake only if it fails;
   anything else -> withoutDisk).
3. `build-disk.ts`: class `BuildDisk` with `attach()`, `bindProject(spec)`, `rescan()`, `release()`. All through
   `execAsync` on the compiled helper by absolute path. `attach()` implements lifecycle steps 2 to 4 (`SYSTEM.chkdsk()`, 5 minute
   limit; remake at most once per boot). A 30 s timer (`unref`) calls `flush`. `bindProject`: skip a folder with git-tracked files
   (the real git from `AGENT_REAL_GIT`, `ls-files -- <rel>`, 20 s limit). For each remaining folder, when the disk folder
   is missing and the share folder has entries, `robocopyAsync` (`src/guest/runtime/process.ts`) with `/E /XJ /R:1 /W:1` inside the
   heavy pool into `<disk folder>.copying`, rename to the final name, then `bind`; when missing and nothing to copy,
   `mkdir` then `bind`. A leftover `.copying` folder is deleted first. Skip a copy (and the bind, with a warning) when
   the share folder is larger than the disk's free space minus 10 GB. Keeps the list of bound roots for `release()`.
4. Boot task: `{ id: 'buildDisk', stage: 1, title: 'Build disk', after: [], critical: false, writes: ['buildDisk'],
   reads: [] }`. It awaits only `attach()`; the per-project copy-and-bind runs as a `background` task
   (`buildDiskBind`) so a 50 GB first copy never delays the boot. `status.ts` writes `run\build-disk.json`
   (`preparing` until the binds are done).
5. `IdleShutdown.shutDown()`: before the `spawnSync(SYSTEM.shutdown(), ...)` line,
   `await Promise.race([buildDisk.release(), 10 s])`. The signal handler in `daemon/heartbeat.ts` cannot wait: leave
   it; the "Unclean end" rule covers that path.
6. Guide (`sandboxGuide`), one line when ready: "Build disk: the Intermediate and Binaries folders of Unreal projects
   are on a local disk (`C:\BuildDisk`, kept between sandboxes): same paths, fast, but not in the project folder on
   the PC. Put files the owner must get somewhere else in the project."
7. Tests: `plan.ts` (Unreal project with nested plugins; binary-only plugin keeps `Binaries`; forbidden names; extra
   folders; stable `diskFolder`; a folder with tracked files is skipped). `recover.ts` (clean state removes nothing;
   unclean removes exactly the files newer than `flushedAt - 60 s`; missing state removes all; exit 7 never leads to
   `remake`). Live test, Windows only, inside a sandbox: build the helper, `attach` a 1 GB image in
   a temp folder **on local disk** with test-only path arguments behind an `AGENT_BUILD_DISK_TEST=1` environment
   switch, write a file, `detach`, `attach` again, file is there; `bind`/`unbind` a temp folder.

Acceptance (in a new sandbox, setting on, the zombie project or the probe project of 2.5):
- `sandbox build-disk` on the PC shows "ready"; `C:\BuildDisk` exists; `<project>\Intermediate` lists the copied files.
- `Build.bat <Project>Editor Win64 Development -Project=... -WaitMutex -NoHotReload` succeeds; during it the PC's
  `<project>\Intermediate` and `Binaries` get no new or changed file (compare a listing before and after on the PC).
- Close the sandbox, start a new one, run the same build: "Target is up to date".
- Benchmark before/after with the setting off and on: the 50k small-file run of 2.5 inside `<project>\Intermediate`
  (expect about 5x on writes, over 20x on stat/delete) and the full build time (expect about 10 %).
- Kill the sandbox from Task Manager during a build; the next sandbox boots, says how many recent files it removed,
  and the build completes and the editor module loads:
  `UnrealEditor-Cmd.exe <uproject> -ExecCmds="Quit" -unattended -nullrhi -nosplash -nop4 -log` exits 0.
- That same `UnrealEditor-Cmd` run after a normal build: the project DLL loads from the bound `Binaries`.
- While the sandbox runs, on the PC: copying `build.disk` works, deleting it is refused. Open the file in a hex viewer
  on the PC during a boot: the boot still gets the disk or boots without it; the file is never deleted.
- (Deferred with the engine cache bind.) With the engine's `Engine\Saved\UnrealBuildTool` bound: build twice; the second is "up to date".

Pitfalls: fmifs takes the volume name without the trailing backslash. `mountvol`/`SetVolumeMountPoint` need an empty
folder. Unbind before detach. Never delete through `C:\AgentBuildDisk` anything but `build.disk`. `diskpart`,
`Get-Disk`, `chkdsk /scan` do not work in the sandbox. Bind every guest path of a project. Whether a project also shows under `C:\Mirror\<L>`
(the `F:` subst) was not settled here (`F:\AgentProjects\windows-sandbox` did not exist in this sandbox): check it,
and bind that path too when it exists. The task must not hold a pool while it waits for another.

### Package C: `feat/build-disk-rust-extras`

Owns: `src/guest/toolchains/native/rust-extras.ts`, `sandbox/csharp/CargoShim.cs` only if needed, docs.

1. When the boot state says the build disk is ready, `localTargets` is `C:\BuildDisk\cargo-target` and
   `chooseTargetDir` treats `auto` as `local` without the 25 GB check on `C:` (the check uses the disk's free space
   instead). The summary line says "kept between sandboxes". `toolchains` gets `after: ['buildDisk']`.
2. If native-parity package C (MSBuild `obj`) has merged, its base folder follows the same rule
   (`C:\BuildDisk\msbuild`).
3. Test: `rustCaches()` with and without the disk. Acceptance: `cargo build`, close, new sandbox, `cargo build` is a
   no-op.

## 8. The owner must do on the PC

1. Turn on `storage.buildDisk.enabled` (Settings, or `sandbox config set storage.buildDisk.enabled true`).
2. Start a new sandbox. Nothing else: no prompt, no install.
   The file is `<storage root>\build-disk\build.disk` and may grow to `maxGb` (128 GB). The storage root defaults
   to a folder under `%ProgramData%`, which is the Windows drive: check there is room, or move the storage root
   first (Maintenance > Storage), or lower `maxGb`.
3. Decide (section 3): should binaries built in the sandbox be copied back to the project folder for the PC's editor?

To undo: turn it off; `sandbox build-disk reset` deletes the file. The project's own `Intermediate`/`Binaries` on the
PC were never touched.
