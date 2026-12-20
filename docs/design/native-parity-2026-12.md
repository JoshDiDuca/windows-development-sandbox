# Native parity: parallel builds as on the PC (plan, 2026-12-20)

Planned on master 145d75c (1.35.0), with release/next5 and the in-flight plans read: perf-plan-2026-12 (P1-P4),
qol-plan-2026-12 (Q1-Q4), web-users-plan-2026-12 (W1), agent-accounts-2026-12, clipboard-fix-2026-12. Line numbers
are from 145d75c. Find the spot by the quoted code if a line moved.

**The owner's bar.** On the PC, many agents run parallel Rust, C# and Unreal builds together. Windows shares the CPU
through its scheduler and moves extra memory to the paging file. Nothing pauses or refuses work. The sandbox must
behave the same way. Fix the root causes and remove the caps. No agent is throttled to protect another beyond what
Windows itself would do.

Evidence used: the code; this sandbox measured live on 2026-12-20; `C:\AgentData\logs` (memory, guest and daemon
logs of 12 boots); CRASH_REPORT_2026-11-11.md; AUDIT_2026-11-18.md 1.3, 1.4 and 3; the memory notes on the vmwp
crash; `wsbx-wt\notes-scratch\held-back-2026-12\LOG-FORENSICS.md` (items I1-I13, N1-N10). FINDINGS.md did not exist
when this plan was finished. Its items go to the lead as an addendum (section 7).

---

## 1. Where the sandbox differs from the PC (findings)

Measured in this sandbox, 2026-12-20: AMD Ryzen 9 9950X, 32 logical processors; the owner's PC has 64 GB of RAM
and vGPU is on.

| # | Area | PC | Sandbox today | Evidence | Cost |
| --- | --- | --- | --- | --- | --- |
| D1 | **CPU** | all 32 processors | **20 of 32.** Affinity mask 0xFFFFF plus a hard CPU-rate cap of 65 % | `session.json` cpuLimitPercent 65. Default `cpuLimit: 80` (`core/config/defaults.ts:15`); with vGPU on, the gentle profile takes 15 points off (`shared/memory/policy.ts:91-99` `gentleCpuLimit`/`effectiveCpuLimit`). Applied by `SandboxTools/CpuCap.cs` | -37 % throughput on every parallel build |
| D2 | **Cargo jobs** | cargo uses every core | **`jobs = 2`, `incremental = false`** in the kept `C:\AgentData\tools\rust\cargo\config.toml`, written by hand by an agent on 2026-10-13 (MOHAA lane). Also `CARGO_BUILD_JOBS` = `cargoJobs()` (at most 8, cpus/4, split between sessions; `policy.ts:122-127`) and the same value for `CMAKE_BUILD_PARALLEL_LEVEL` (`guest/daemon/sessions.ts:96-99`). `cargoDefaults()` writes `jobs = N` into a new config.toml (`toolchains/native/rust-extras.ts:122-140`) | file content; code | Rust builds use about 2 of 32 cores; every rebuild is a full rebuild |
| D3 | **RAM** | 64 GB | **42 GB** (43,007 MB) | `wsb-file.ts:47` `residentCapMb` keeps max(reserveHostMb, **25 %**) + 4 GB vGPU = 20 GB for the PC. The old 32 GB default (audit 1.3) is gone: `maxMemoryMb` is now 65536 | 22 GB less RAM than the PC |
| D4 | **Commit limit / paging file** | RAM + a system-managed paging file that grows on demand | **56.3 GB** (13.3 GB paging file). It was 72.7 GB before 1.32.0 | memory logs: limit 72,703 MB up to 12-16, 56,319 MB on 12-20. `PageFile.cs:17-18` keeps max(26 GB, 65 %) of C: free so that Rust's boot check (`LOCAL_TARGET_MIN_BYTES` 25 GB, `policy.ts:131-147`) passes | Less overflow room than the PC. The paging-file rule and the Rust rule compete for the same 40 GB disk |
| D5 | **Local disk** | one large fast disk | **C: is 40 GB and cannot grow** (16.4 GB used at boot). Everything else is a mapped folder (vSMB) | measured. C: free fell 26.9 to 22.0 GB in 75 minutes (LOG-FORENSICS I4) | Space conflict: paging file vs Rust targets vs caches |
| D6 | **Build outputs on mapped folders** | local NTFS | Only Rust is redirected to local disk (`CargoShim.cs`, `C:\nvm\cargo-target`). dotnet/MSBuild `obj`, Unreal `Intermediate`/`Binaries`, CMake build folders and `node_modules` are written through the share. The guest trims the **PC's own** DDC through the share once a day in "pc" mode (`toolchains/kept-caches.ts:20`) | crash cause 12-16: Rust targets fell back onto the share, plus a 111 GB DDC walk/delete and 3 npm installs, stalled the share and the sandbox died (memory note overnight-2026-12-16). link.exe writes all-zero files into mapped folders (`rust-extras.ts:101-106`) | Slow small-file I/O. A share stall freezes terminals and Explorer, then the sandbox dies |
| D7 | **Governor and memory gate** | none: Windows pages | The dial slows builds from 15 % free RAM or 80 % commit. Step 2 caps compilers at 60 % CPU and takes turns. With vGPU on, step 2 is forced whenever a compiler runs (`governor/decide.ts:286`) and compilers are capped (`:349`). The burst gate holds every new compiler for up to 30 s when the job grows 4 GB in 3 s, which is exactly a normal UBT/MSBuild wave (`policy.ts:174-177`). The level rule holds at 10 % free commit and refuses at 4 % (`:194`). The PC watchdog asks for step 2 when the PC's CPU is above 95 % for 60 s, which is normal for a build (`host/life/watchdog.ts:98`) | code | Pauses and refusals under normal heavy load. The owner turned it all off (`pressureResponse: false`, 12 of 12 daemon logs) |
| D8 | **Blind telemetry** | n/a | With the governor off, memgov does not run (`governor.ts:159`). The heartbeat reports `commitPct: 0` and no top processes (`daemon/heartbeat.ts:31-34`). `run\pressure.json` has been stale since 2026-11-08 | LOG-FORENSICS I11/N5 | The PC cannot tell a memory crash from anything else |
| D9 | **Crash evidence** | event logs and dumps survive | 11 of 11 boots ended with the guest logs simply stopping. The guest's event log and minidumps are wiped. The PC's crash report sits in `<storage>\logs\crashes`, which the guest and agents never see. vmwp dumps need `sandbox vm-dumps on` (admin), and it is off | LOG-FORENSICS I1/N1. `host/life/crash-report.ts:271` | Every crash stays unexplained. Owner-ended sandboxes (End process, PC restart) look the same as crashes |
| D10 | Defender / indexing in the guest | n/a | No Defender provider (`Get-MpComputerStatus` reports "Provider load failure") and no WSearch service in the guest. On the **PC**, Defender and the indexer may scan every file the guest writes into `F:\AgentProjects` through vmwp | measured in the guest; PC side not visible | Possibly the largest share cost. The owner must check it (section 6) |
| D11 | GPU | native | vGPU (GPU-PV). The vmwp access violation in ntdll came about 2 s after about 20 cl.exe processes started, with 42 GB free on the PC. One PC Kernel-Power 41. One guest 0x12B at 98.5 % commit | memory note sandbox-crash-memory-spikes; audit 1.4 | A Windows/driver fault. The dump decides it; caps were only a workaround |
| D12 | Node heap | about 4 GB V8 default on 64-bit | `NODE_OPTIONS=--max-old-space-size=4096` | `defaults.ts:85` | About equal to Node's own default: **no change** |
| D13 | Timer / scheduler | native | same Windows scheduler inside; vCPUs are host threads | n/a | No change needed |

**Already done (do not redo):** the UnrealBuildTool `MaxParallelActions` cap was removed in 1d3dfc7 (1.28.x). Nothing in
the source writes `BuildConfiguration.xml` any more; only the stale `dist/shared/memory/unreal-build.js` is left, and
the next build drops it. The zombie-survival-game project still tells its own agents `ZS_BUILD_SLOTS=1` and
`-MaxParallelActions=8` (CRASH_REPORT 2026-11-11 "Mitigation"). That is project text, an owner action (section 6).

### Root causes

1. **Memory: two crashes at 98-99 % commit** (11 and 18 Nov, at limits of 39.9 and 43 GB). The limit was small,
   because RAM was sized from a snapshot and the paging file was fixed at 16 GB. Today RAM is capped at 75 % of the PC
   (D3) and the paging file is squeezed by the disk rule (D4). The fix is more commit, not caps: RAM 87.5 % of the PC,
   and a paging file that grows the way Windows grows its own (packages A and B).
2. **Share stalls** (12-16 and later): bulk build output and cache walks through vSMB. The fix: build outputs never go
   to mapped folders (package C), and the guest never trims a cache that lives on the share (C).
3. **vmwp access violation with vGPU**: a fault in Windows. Diagnose it with a dump (package D, owner action).
   Throttling compiles never proved to prevent it.
4. **Unexplained endings**: no evidence survives, and manual endings look like crashes (D9, package D).
5. **Caps that outlived their reasons** (D1, D2, D7). These are the "limits" the owner sees.

---

## 2. Limits: removed or neutralised (old -> new)

| Limit | Old | New | Why |
| --- | --- | --- | --- |
| `sandbox.cpuLimit` default | 80 (gentle profile: 65) | **"none"** | On the PC, builds use every core. The guest's vCPUs are host threads that Windows schedules fairly. Owners who want headroom can still set a number |
| Gentle profile CPU (`gentleCpuLimit`) | cap 15 points lower with vGPU | **removed**: the cap is the setting, whatever vGPU is | no evidence that a CPU cap prevents the vGPU fault |
| `NUMBER_OF_PROCESSORS` override | always set to the usable processors | set only when a CPU cap is active | with no cap it equals the real count |
| `CARGO_BUILD_JOBS`, `CMAKE_BUILD_PARALLEL_LEVEL` | cargoJobs: at most 8, split between sessions | **not set** (tool defaults = every core) | parity; memory protection now comes from commit (A) |
| cargo `config.toml` `jobs` / `incremental = false` | written by the tool (jobs) and by hand (2 / false) | the tool never writes `jobs`; boot removes `[build] jobs` and `incremental = false` once, with a backup | both are caps that predate the larger commit |
| `rust.linkSlots` "auto" (GNU host) | 1-4 links at once | "auto" = no gate when `linker` is "lld"; the gate stays for `linker: "gnu"` and for a number | lld links use little memory |
| `rust.targetDir` "auto" | local only when C: has 25 GB free at boot, else the **share** | **always local** (C:\nvm\cargo-target); space is handled by the local build trimmer (C) | the fallback onto the share was a crash cause |
| `run\budget.json` | buildJobs, cargoJobsPerSession, linkSlots, "slows builds in steps" note | processors, memoryMb, commitLimitMb, cpuLimitPercent; note: "use every processor; memory overflows to a paging file that grows" | agents planned with numbers that were too small |
| Dial RAM triggers (15/10/6/4 % available) | slow builds | **removed** | low free RAM with commit to spare just means paging, as on a PC |
| Dial steps 1-4 (priority, CPU 60/35/15 %, turns, trimming) | from 80 % commit | **one edge rule** (below): priority hint at >= 92 % commit; hold at < 3 % free commit | nothing fires under normal heavy load |
| Gentle profile governor (forced step 2 with any compiler, `maxCompilers`, below-normal rest) | with vGPU | **removed**: one profile | it throttled every build with vGPU on |
| Burst gate (4 GB / 3 s, hold up to 30 s) | on | **removed** (memgov stops creating the notification limit) | it fired on every normal compile wave; the crashes it targeted were commit exhaustion, now fixed by more commit |
| Level rule | hold < 10 % free commit, refuse < 4 % | grow the paging file at < 12 % free; hold the biggest growing build program at **< 3 %** (until > 6 %); never "refuse the job" | Windows grows its paging file first; a hold happens only once the disk has no room left |
| Backstop (job memory limit) | commit limit − outside − max(1536 MB, 3 %) | commit limit − outside − **max(1024 MB, 2 %)** | last resort: a build gets error 1455 instead of the guest blue-screening. That is what a PC does at 100 % commit |
| PC watchdog CPU trigger | CPU > 95 % for 60 s asks for step 2 | **removed** | a busy PC is normal |
| PC watchdog disk trigger | asks for step 4 (15 % CPU) | asks only for the priority hint (below-normal CPU, low I/O) | no pause; the PC's disk still gets relief |
| PC watchdog "PC nearly out of memory" | step 4 | asks for the hold | protects the PC itself; rare |
| `sandbox.pressureResponse` meaning | on: governor + gate run; off: nothing runs, telemetry blind | memgov **always samples** (heartbeat, pressure.json, memory log). The setting only switches the edge actions (priority hint, hold) and paging-file growth | fixes D8. Default stays `true` |
| `sandbox.maxMemoryPercent` | 80 | **90** | parity (D3) |
| Resident cap (`residentCapMb`) | RAM − max(reserveHostMb, 25 %) (+4 GB vGPU) | RAM − max(reserveHostMb, **12.5 %**) (+4 GB vGPU) | 64 GB PC: 44 -> 52 GB (51 GB with RAM reported as 63.x GB) |
| `sandbox.maxMemoryMb` | 65536 | **131072** | so a 128 GB PC is not capped at 64 |
| Paging file "auto" | fixed: min(RAM, free − max(26 GB, 65 % of C:)) | **start** at min(8 GB, C: room above a 12 GB floor); **grow** in 4 GB steps when free commit < 12 %, while C: keeps >= 10 GB free, up to the RAM size | grows on demand like a system-managed file, so disk goes to builds until memory needs it |
| Unreal DDC trim in "pc" mode | the guest trims the PC's own cache to 20 GB through the share, daily | **not trimmed by the guest** ("pc": the PC's editor owns its cache); still trimmed in "persisted" | removes a bulk share walk/delete |

New settings: **none.** Changed defaults: `cpuLimit`, `maxMemoryPercent`, `maxMemoryMb` (`DEFAULTS` + `config.example.json`
+ schema descriptions + docs). The other changes are behaviour behind settings that already exist.

**The edge rule (exact triggers, package A).** memgov samples every 2 s. f = free commit % of the commit limit.
1. f < 12 and the paging file can grow (C: free after growth >= 10 GB, size < RAM): grow by 4 GB (at most once per
   20 s). One memory-log line.
2. f < 8 for 3 samples in a row: priority hint. Build programs (`canLower`) get below-normal CPU priority and low
   memory priority. It is undone when f > 12 for 3 samples. Never suspends anything.
3. f < 3 (growth exhausted): hold the biggest growing build program (`pickGrowing`), one at a time, as long as
   f < 6. Release one at a time every 2 s once f >= 6. No 30 s cap: it is released when memory allows, never killed.
   One line to the agent's terminal (existing notice file).
4. The backstop job limit, re-applied every few seconds (audit fix A, existing): the job cannot grow past
   commit limit − outside − max(1 GB, 2 %).

Under normal heavy load, with 51 GB of RAM, a paging file of 8-24 GB, and peak commit of 12-22 % in every 12-20 log,
none of steps 2-4 fire.

---

## 3. Sequencing and conventions (all packages)

- **Base:** `release/next5` with perf P1-P4, qol Q1-Q4, W1, agent-accounts and clipboard-fix merged. These packages
  start only after the lead has merged them. P1 owns `MemGov.cs`, `governor.ts`, `heartbeat.ts`, `daemon.ts`; P2
  owns `sessions.ts`; P4 owns `PtyHost.cs`; Q4 owns `core/schema/**`, `defaults.ts`, `config.example.json`,
  `schemas/`, migrate. This plan edits them only after those merges. Line numbers here are from 145d75c: find the
  spot by the quoted code.
- **Worktrees go under `C:\Projects\AgentProjects\windows-sandbox\.worktrees\<branch-leaf>`** (for example
  `.worktrees\parity-governor`), never under `wsbx-wt`. Remove your worktree when your branch is merged (`git worktree
  remove`, then check the folder is gone: node_modules on a share can fail silently).
- **Owned files are exclusive.** A–D never touch the same file. If you need another file, put the change in your
  report.
- CLAUDE.md applies in full: async in boot and daemon, `SYSTEM.*` paths, no PowerShell or C# in TS strings, C# 5,
  zod for disk reads, `fail(message, fix)`.
- Tests: only the critical decision logic listed per package, in the suites named. No new suites. While working, run
  only your suites (`npm test -- <suite>`); run the full `npm test` once at the end. Never run `npm install` while
  another agent does.
- Done = `npm run build`, `npm run lint`, `npm run format:check`, and `npm test` prints `ALL TESTS PASSED`. Commit on
  your branch, without pushing or merging. No version bump or CHANGELOG: the release agent does those. A–C each write
  a docs paragraph. Report: files, what changed, tests, anything not done, anything that needs the PC.
- **A and B can run in parallel. C can run in parallel with them. D is independent.** A owns `policy.ts`. B and C must
  not edit it. They stop *calling* `cargoJobs`, `buildJobs`, `linkSlotsFor`, `chooseTargetDir`, `gentleCpuLimit`,
  `effectiveCpuLimit` in their own files. After A, B and C are merged, the lead (or A, rebased) deletes the exports
  that no longer have a caller.

---

## Package A — `perf/parity-governor`: memory protection only at the edge; paging file like Windows; telemetry always on

Size: about 1 day (Sonnet).

**Files owned:** `src/shared/memory/policy.ts`, `src/guest/governor/decide.ts`, `src/guest/governor/core.ts`,
`src/guest/governor/governor.ts`, `sandbox/csharp/MemGov.cs`, `sandbox/csharp/SandboxTools/PageFile.cs`,
`sandbox/csharp/SandboxTools/Program.cs`, `sandbox/boot/logon.cmd`, `src/guest/daemon/heartbeat.ts`,
`src/host/life/watchdog.ts`, `src/selftest/heavy-load.test.ts`, docs `docs/troubleshooting.md` (the protections
table only).

1. `policy.ts`
   - Delete `LoadProfile`'s use for thresholds: `DIAL_STEPS`, `DIAL_CPU_RATE`, `compilersAllowed`, `BURST_GATE`,
     `maxCompilers`, and the gentle `HOST_THRESHOLDS` entry. Keep `LoadProfile` exported only if a caller outside A
     still needs it (`host/launch/risk-notes.ts`); otherwise leave a one-line type and let the lead delete it.
   - New `export const EDGE = { growBelow: 12, growStepMb: 4096, growEveryMs: 20000, keepDiskFreeMb: 10240,
     hintBelow: 8, hintClearAbove: 12, hintSamples: 3, holdBelow: 3, holdUntil: 6, releaseMs: 2000 } as const;`
   - `export type EdgeLevel = 'ok' | 'hint' | 'hold';` and `export function edgeLevel(freePercent: number, previous:
     EdgeLevel, lowSamples: number): EdgeLevel`. Hold when f < holdBelow, or when previous was hold and f < holdUntil.
     Hint when lowSamples >= hintSamples with f < hintBelow, or when previous was not ok and f <= hintClearAbove.
     Otherwise ok. This replaces `COMMIT_LEVELS`/`commitLevel` (delete both, and update the callers in decide.ts and
     MemGov.cs).
   - `export function pageFileGrowth(input: { freeCommitPercent; pageFileMb; ramMb; diskFreeMb; lastGrowAt; now }):
     number | null`. Returns the new size in MB, or null. Grow when f < growBelow, now − lastGrowAt >= growEveryMs and
     diskFreeMb − growStepMb >= keepDiskFreeMb. New size = min(pageFileMb + growStepMb, ramMb), rounded down to
     1024. Null when that is not larger than now.
   - `BACKSTOP_MIN_HEADROOM_MB` 1536 -> 1024; `BACKSTOP_HEADROOM_PERCENT` 3 -> 2. `backstopLimitMb`: drop the
     `level === 'refuse'` branch.
   - `effectiveCpuLimit(cpuLimit, _profile)`: return `cpuLimit === 'none' ? null : cpuLimit` (signature kept for B's
     rebase). `gentleCpuLimit`: delete, once nothing calls it.
   - `HOST_THRESHOLDS.normal`: delete `cpuPercent`/`cpuSeconds` (and the interface fields).
   - `MEMORY_PROTECTION_OFF` text: "Memory protection is off (sandbox.pressureResponse): memory is still measured,
     but builds are never held and the paging file does not grow".
2. `decide.ts`: rewrite `decide()` around `edgeLevel`. Remove the dial (`stepFor`, calm samples, CPU rate, turns,
   rotate, trimming, the gentle forced step, `maxCompilers`). The actions that stay: `priority` (below) and `memory`
   (low) for `canLower` programs at hint or hold, restored at ok; `io` low at hint or hold; `hold` of `pickGrowing`
   at the hold level (the suspend action exists: keep its port). Keep the exported names `canLower`, `canPause`,
   `isHeavyCompiler`, `linkerSlots` (C still calls `linkerSlots`). `Level` becomes `'ok' | 'hint' | 'hold'`. Host
   requests (`hostUntil`/`hostStep`) map to: disk -> hint, PC nearly out -> hold.
3. `core.ts`, `governor.ts`
   - memgov **always starts**. The new memgov argument `--observe` is passed when `session.pressureResponse ===
     false`: it samples and reports, takes no action, and creates no gate. `describe()`: "on: builds run at full
     speed; at the very edge of memory the paging file grows, then the biggest growing build waits" or "observing
     only (sandbox.pressureResponse)".
   - Every sample writes `run.pressureFile` (through P1's coalescing writer) and feeds the heartbeat snapshot.
     Delete a `pressure.json` older than this boot at start.
   - Paging-file growth: on each sample, compute `pageFileGrowth`. When it returns a size, run
     `SandboxTools.exe page-file-grow <mb>` with `execAsync` (`SYSTEM`-style absolute path of the compiled tool, as
     logon.cmd uses it). One growth at a time, then log `memory: paging file grown to N MB (free commit X %)`.
     Disk free comes from `fs.statfs` (async) on C:.
4. `MemGov.cs`: remove the burst gate (the job notification limit and `JOB_OBJECT_MSG_NOTIFICATION_LIMIT` handling,
   `MaxSuspendMs` holds of new processes, and the `gate:` events). Mirror `EDGE.holdBelow` and `holdUntil` (comment:
   keep equal to policy.ts). Remove refuse. Add `--observe`: sampling and stdout only. Keep the P1 output queue.
   Keep sample fields; `gateHeld` is always 0 (keep it in the schema for old readers).
5. `PageFile.cs` / `Program.cs` / `logon.cmd`
   - `AutoSizeMb`: start size = min(8192, guestRamMb, (free + existing)/MB − 12288), with 0 when that is below
     1024. Remove `KeepFreeMinimumMb`/`KeepFreePercent`.
   - New `page-file-grow <mb>`: `Set(min(mb, guestRam))` only if larger than the existing size and C: keeps >= 10 GB
     free afterwards; prints the new size; exit 0, or 1 with the reason. Windows resizes an existing paging file in
     place with `NtCreatePagingFile` (the existing comment at PageFile.cs:12).
   - A fixed `sandbox.pageFileMb` number: no growth (governor.ts checks `session.pageFileMb === 'auto'`).
6. `heartbeat.ts`: `commitPct` and `topProcesses` come from the always-on sample. When no sample is younger than
   10 s, send the last one with its age (existing field, or `sampleAgeS` if the schema has one; otherwise leave as
   is and report it).
7. `watchdog.ts`: drop the CPU trigger. Disk high/severe -> request "hint". PC nearly out -> request "hold".
   Remove the gentle thresholds.

**Tests (`heavy-load` suite only):** replace the dial and gate tests with:
- `edgeLevel`: 50 % -> ok; 7 % for 2 samples -> ok, 3 samples -> hint; 11 % after hint -> hint, 13 % -> ok;
  2.9 % -> hold; 5 % after hold -> hold; 6 % -> hint.
- `pageFileGrowth`: grows 8192 -> 12288 at f=11, disk 30 GB; null at f=13; null when the disk would fall below 10 GB;
  capped at RAM; null within 20 s of the last growth.
- `decide`: with 60 compilers and commit at 85 %, there are no hold, priority or CPU actions (the "normal heavy
  load" guarantee); at f=2 exactly one hold, of the biggest growing pid.
- `backstopLimitMb` with the new headroom.
- Delete the test that tied the paging file's 26 GB to Rust's 25 GB.

**Acceptance:** with `pressureResponse` false, `heartbeat.json` shows a non-zero `commitPct` and top processes, and
`pressure.json` is fresh. `npm test -- heavy-load` passes. Docs table updated.

**Pitfalls:** NtCreatePagingFile needs SeCreatePagefilePrivilege. SandboxTools already enables it for `page-file`:
reuse that. Never grow during the boot's own `page-file` step (growth starts with the daemon). Holding cargo's rustc
also holds cargo's job tokens. That is acceptable only at the < 3 % edge.

---

## Package B — `perf/parity-cpu-jobs`: every processor, more RAM, honest budget, benchmark

Size: about 6 hours (Sonnet).

**Files owned:** `src/core/config/defaults.ts`, `config.example.json`, `src/core/schema/sandbox.ts`,
`schemas/*.json` (generated), `src/host/launch/wsb-file.ts`, `src/host/launch/session-file.ts`,
`src/host/launch/risk-notes.ts`, `src/guest/daemon/sessions.ts` (only `memoryEnv`/`writeBudget`),
`src/cli/commands/launch/summary.ts`, `src/cli/commands/repair/checks/sandbox.ts`, new `scripts/bench/parity-bench.ps1`,
new `docs/benchmark.md`, docs `docs/configuration.md` (sandbox section), README (the one line on limits if there is
one), tests in `src/selftest/generate.test.ts` (wsb sizing) and the `config` suite (the defaults equality is automatic).

1. Defaults: `cpuLimit` 80 -> `'none'`, `maxMemoryPercent` 80 -> 90, `maxMemoryMb` 65536 -> 131072. Update the
   descriptions in `schema/sandbox.ts` (cpuLimit: '"none" (default): every processor, like this PC; a number keeps
   that share free for you'; memoryMb: "leaves the larger of reserveHostMb and 12.5 % of RAM"). Run `npm run build`
   for the schemas and update `config.example.json`.
2. `wsb-file.ts:47`: `Math.floor(totalMb / 4)` -> `Math.floor(totalMb / 8)`. Update the doc comments. The commit-limit
   candidate and the launch-safety minimum stay.
3. `session-file.ts:103`: `cpuLimitPercent: config.sandbox.cpuLimit === 'none' ? null : config.sandbox.cpuLimit` (no
   profile). `risk-notes.ts`: drop any sentence that says vGPU lowers the CPU; keep the vGPU security note.
4. `sessions.ts` `memoryEnv`: keep `PTYHOST_BACKSTOP_MB`. Set `NUMBER_OF_PROCESSORS` only when
   `session.cpuLimitPercent` is a number below 100. Stop setting `CARGO_BUILD_JOBS` and `CMAKE_BUILD_PARALLEL_LEVEL`.
   `writeBudget`: `{ processors, memoryMb, commitLimitMb (os: read from the last pressure sample if present, else
   omit), cpuLimitPercent, governor: run.pressureFile, note }`, with the note "Builds may use every processor, as on
   this PC. When memory runs short, the paging file grows; only at the very edge does the biggest growing build wait
   for a moment." Remove the `buildJobs`, `cargoJobs`, `linkSlotsFor` imports.
5. `summary.ts`: the CPU line reads "all processors" for "none" (it already does: check).
6. **Benchmark** `scripts/bench/parity-bench.ps1` (PowerShell 5.1, `param()`, CRLF, run by the owner **inside a
   sandbox** from the repo; it refuses to run when `C:\AgentLaunch` is missing):
   - `-Parallel N` (default 6), `-Location local|share|both` (default both: local = `$env:TEMP\parity-bench`, share =
     `$env:AGENT_WORKSPACE\.parity-bench`, deleted at the end), `-Kinds rust,dotnet,cpp` (default all).
   - It generates synthetic projects offline: Rust, a crate with 200 modules of generated functions and no
     dependencies; dotnet, `dotnet new classlib` plus 300 generated .cs files; C++, 400 generated .cpp files with a
     CMakeLists, built with ninja and cl from the VS dev environment (`vcvars64.bat` from the persisted VS), falling
     back to MinGW g++ when cl is missing.
   - Starts N builds of each kind at once (cold, then one incremental after touching 5 files). Records per build: wall
     time and exit code. Samples every second during the run: commit used/limit, RAM available, paging-file size
     (`Win32_PageFileUsage`), processor time, the number of compilers. Reads `run\pressure.json` for holds and
     `governor:` lines in the memory log for pauses, and times a 4 KB write to the share every 5 s.
   - Writes `C:\AgentData\logs\parity-bench-<time>.json` and prints a table: kind, location, N, median/max wall,
     failures, peak commit %, holds, max share latency, and "sandbox survived" (the script finished).
   - `docs/benchmark.md`: how to run it, before/after protocol (run on the old installed version, update, run
     again), and what to send the lead.
   - No self-test runs it. The self-test-safe part is the pure logic in A, B and C.

**Tests:** `generate` suite: on a 64 GB (65536 MB) PC with reserve 8192 and vGPU on, auto gives 53248 MB (64 − 8 −
4 = 52 GB); 32 GB PC without vGPU gives 24 GB (32 − 8). `session-file`: vGPU on with cpuLimit 80 gives
cpuLimitPercent 80, not 65.

**Acceptance:** in a sandbox launched with the new build, the affinity mask covers every processor, `CARGO_BUILD_JOBS`
is unset in a new session, budget.json has the new shape, and the launch line shows about 51 GB on the owner's PC.

**Pitfalls:** `config.example.json` must equal `DEFAULTS` (the self-test checks it). Existing users' `config.json`
values are theirs: no migration, but section 6 tells the owner what to check.

---

## Package C — `perf/parity-outputs`: build outputs never on a mapped folder

Size: about 1 day (Sonnet).

**Files owned:** `src/guest/toolchains/native/rust-extras.ts`, `src/guest/toolchains/native/dotnet.ts`,
`src/guest/toolchains/kept-caches.ts`, new `sandbox/msbuild/Sandbox.Directory.Build.props`, new
`src/guest/daemon/build-trim.ts` (+ one start line in `src/guest/daemon/daemon.ts`: the only line C adds there),
`src/core/schema/toolchains.ts` (descriptions of `targetDir` and `linkSlots` only), `docs/toolchains.md`, tests in
the `toolchains` suite.

1. **Rust always local.** `resolveTargetDir`: "auto" -> "local", with no disk check and no `chooseTargetDir` call.
   `linkGate`: with `rust.linkSlots === 'auto'` and `rust.linker === 'lld'`, do not install the gate (set
   `CARGO_TARGET_..._GNU_LINKER` to gcc directly, keeping `AGENT_LLD_DIR` through the same gcc-ld path). This needs
   LinkGate's lld handling without the gate: if that is not separable, set `AGENT_LINK_SLOTS` to the processor
   count. `cargoDefaults`: no `[build] jobs` line (keep the GNU `debug = "line-tables-only"`).
2. **Cargo config migration** (`rust-extras.ts`, new exported pure `stripBuildCaps(text: string): string | null`,
   which returns null when nothing changes). In the `[build]` table only, remove the `jobs = <n>` and
   `incremental = false` lines and the comment lines directly above each of them. Add one comment:
   `# jobs / incremental removed by windows-development-sandbox: builds use every processor, as on your PC (backup:
   config.toml.before-parity)`. The boot step writes the backup once (never overwrites an existing backup), then the
   new text (remove, then rename: this is a mapped folder). One log line plus one summary line. It runs once: the
   result has no cap left. Environment variables still override, as cargo documents.
3. **MSBuild obj off the share.** `sandbox/msbuild/Sandbox.Directory.Build.props` (copied by `dotnet.ts` to
   `tools\msbuild\`); `dotnet.ts` sets `DirectoryBuildPropsPath` to it in the tool env:
   ```xml
   <Project>
     <!-- The project's own Directory.Build.props, as MSBuild would import it. -->
     <PropertyGroup>
       <_SbxRealProps>$([MSBuild]::GetDirectoryNameOfFileAbove($(MSBuildProjectDirectory), 'Directory.Build.props'))</_SbxRealProps>
     </PropertyGroup>
     <Import Project="$(_SbxRealProps)\Directory.Build.props" Condition="'$(_SbxRealProps)' != ''" />
     <PropertyGroup Condition="'$(BaseIntermediateOutputPath)' == '' and '$(AGENT_MSBUILD_LOCAL_OBJ)' != '0' and
         ($(MSBuildProjectDirectory.StartsWith('C:\Projects\', StringComparison.OrdinalIgnoreCase)) or
          $(MSBuildProjectDirectory.StartsWith('C:\Workspace\', StringComparison.OrdinalIgnoreCase)) or
          $(MSBuildProjectDirectory.StartsWith('C:\PcInstalls\', StringComparison.OrdinalIgnoreCase)) or
          $(MSBuildProjectDirectory.StartsWith('C:\Mirror\', StringComparison.OrdinalIgnoreCase)) or
          $(MSBuildProjectDirectory.StartsWith('F:\', StringComparison.OrdinalIgnoreCase)))">
       <BaseIntermediateOutputPath>C:\nvm\msbuild\$(MSBuildProjectName)-$([MSBuild]::StableStringHash($(MSBuildProjectDirectory)))\obj\</BaseIntermediateOutputPath>
     </PropertyGroup>
   </Project>
   ```
   Only `obj` moves; `bin` stays where agents expect it. **Verify before keeping it:** in the sandbox,
   `dotnet new console` in the workspace, add a `Directory.Build.props` that sets a property, run `dotnet build` and
   `dotnet msbuild -pp:pp.xml`. Check that obj is under `C:\nvm\msbuild`, the project's props are imported, and
   `dotnet test` on an xunit template works. If MSBuild ignores the variable, or anything breaks, drop item 3 and say
   so in your report. Do not patch around it. Pitfalls: the props must be valid XML for MSBuild 17 (VS) and the
   dotnet 10 SDK, and the property-function syntax must parse (test with both `dotnet build` and VS's
   `MSBuild.exe`). The local path is the same for every checkout path, so worktrees do not collide.
4. **DDC "pc" mode not trimmed by the guest:** `kept-caches.ts:20`:
   `ddc: ddc.mode === 'local' || ddc.mode === 'pc' ? null : ddc.dir`. Comment: "pc: the PC's editor owns that cache;
   walking it over the share stalled the sandbox".
5. **Local build trimmer** `daemon/build-trim.ts` (class `BuildTrim`, async only, started by the daemon). Every 5
   minutes, `fs.promises.statfs('C:\\')`. When C: free < 8 GB, delete whole folders under `C:\nvm\cargo-target` and
   `C:\nvm\msbuild`, oldest first by the newest mtime of the folder and its first level, skipping any folder touched
   in the last 30 minutes, until free >= 12 GB. Use `safeRemove`, never following links (`lstat`). One memory-log
   line per folder. With nothing left to delete, log once per hour "C: is nearly full and no build folder can be
   removed". Pure helper `pickTrim(entries, now, needBytes)` for the test. Coordinate with Plan B: B reports disk
   truth to agents; C only frees rebuildable build folders.
6. Docs: toolchains.md (Rust "auto" always local; obj on local disk; the trimmer; the config.toml migration).
   Schema descriptions of `targetDir` and `linkSlots`.

**Tests (`toolchains` suite):** `stripBuildCaps` on the exact text of the owner's file (section 1 D2) gives no `jobs`
or `incremental` line, keeps `[profile.*]`, and returns null on its own output. `pickTrim` skips folders under 30
min old and picks the oldest first until the bytes are covered. `resolveTargetDir("auto")` gives "local" with 1 GB
free.

**Acceptance:** in a new session, `cargo build` in a workspace crate builds into `C:\nvm\cargo-target`. The owner's
config.toml has no `jobs` and a backup exists. `dotnet build` in the workspace writes obj under `C:\nvm\msbuild` (or
the report says why item 3 was dropped). The boot log has no DDC trim line in "pc" mode.

**Unreal note (no code):** UnrealBuildTool has no setting to move `Intermediate`/`Binaries`, and junctions are refused
on mapped folders. They stay on the share. The benchmark's share column and the PC's Defender exclusion (section 6)
are what help them. The real fix is a bigger local disk, which only the HCS engine can give (an attached VHDX).
That is a roadmap item, not this round.

---

## Package D — `perf/parity-evidence`: every ending explained, manual ones told apart

Size: about 1 day (Sonnet). Independent of A-C.

**Files owned:** `src/host/life/stop-events.ts`, `src/host/life/crash-report.ts`, `src/host/life/last-end.ts`,
`src/host/life/life-record.ts`, `src/host/life/crash-evidence.ts`, the PC-side event query script in `native/scripts/`
that `stop-events.ts` runs (find it through its `nativeScript(...)` call), new `src/guest/audit/event-tail.ts`, the
boot-graph entry for it in `src/guest/boot/graph.ts` and `boot.ts` (one task line each; `boot.ts` is agent-accounts'
file, so after it merges), the `status` text in `src/app/features/health/` (its run file only), docs
`docs/troubleshooting.md` (the crash section; A edits only the protections table, so coordinate on merge), tests in
the `life` / `health` suites (whichever holds `explainStop`).

1. **A new stop kind, "closed on this PC", told apart from crashes** (`stop-events.ts` `STOP_KINDS`):
   - `closed`: the sandbox's programs ended with no Hyper-V error, no vmwp crash, and no guest bugcheck (Hyper-V
     18590) within ±2 minutes, while the guest heartbeat was fresh (< 30 s old) at the end. Text: "The sandbox was
     closed on this PC (its window closed or its process ended), not a crash."
   - `pcShutdown`: User32 1074 / EventLog 6006 / Kernel-Power 109 within the window. This already exists as
     `restart`/`updates`: keep it. Also, when the watcher itself did not record an end and this PC booted after the
     sandbox's last heartbeat (the PC's boot time from `os.uptime()` / EventLog 6005), the record is "this PC
     restarted while the sandbox ran".
   - `hung`: the heartbeat stopped more than 60 s before the sandbox's programs ended, with no fault. Text: "The
     sandbox stopped answering N s before it ended (this is how a share stall looks)."
   - `vanished` stays for the rest. The watcher records the sandbox's end time and heartbeat age at the moment it
     sees the processes go (it polls today: add the two fields to the life record).
   - Pure `explainEnd({ events, heartbeatAgeS, pcBootAt, lastBeatAt, endAt })`, tested.
2. **One line in `sandbox status` and on the next launch:** "Last sandbox: ended 12-18 03:16 after 50 h, closed on
   this PC (not a crash)". Or "... crashed: vmwp.exe access violation (dump kept: <path>)". The life record already
   feeds last-end.ts: extend its text.
3. **Evidence the next sandbox can see:** after writing a crash report in `<storage>\logs\crashes`, the PC also
   writes a copy to `<data>\logs\crashes\<time>.txt` (newest 10). Use `assertNoLinks` on the data folder and
   `writeJsonAtomic`-style writes. The text is the PC's own and passes through `safeText` for guest strings. Agents
   and the owner then see why the last sandbox ended.
4. **Guest event tail** (`audit/event-tail.ts`, a soft boot task that then runs every 60 s on a timer, async):
   `SYSTEM.wevtutil qe System /q:"*[System[(EventID=1001 or EventID=41 or EventID=2004 or EventID=153 or EventID=129
   or EventID=55 or EventID=6008)]]" /rd:true /c:20 /f:text` and the same for Application (EventID 1000/1001/1002:
   app crashes and hangs). Use `execAsync` and absolute paths. Append only new records (track the newest
   EventRecordID) to `C:\AgentData\logs\events-<boot>.log`, capped at 2 MB. These survive the wipe. Also log the
   crashing program's name and code for app crashes (cl.exe 0xc0000005 bursts, UbaHost, rustc 1455).
5. **vmwp dumps:** when vGPU is on and `vm-dumps` is off, the launch note says once per launch (not as a prompt):
   "Crash dumps of the sandbox VM are off: run `sandbox vm-dumps on` once (Windows asks for permission) so a vGPU
   crash names its cause." Today this is offered only after a vmwp crash (`crash-evidence.ts` "Offer to keep the
   dump").
6. **Unreal crash pointer** (LOG-FORENSICS N6): the guest event tail also counts new
   `<project>\Saved\Crashes\*` folders of the active projects (an async readdir, first level only) and logs
   "Unreal: N new crash reports in <project>\Saved\Crashes". No other UE change.

**Tests:** `explainEnd`: a fresh heartbeat with no events gives `closed`; a stale heartbeat (90 s) with no events
gives `hung`; a PC boot after the last beat gives restart; vmwp event 1000 gives `hyperv` with its text; 18590 gives
`sandboxCrash`. The event-tail record parser (pure): newest-id tracking, and the cap.

**Acceptance:** close a sandbox window on the PC; the next `sandbox status` shows "closed on this PC (not a crash)".
End `vmmem`/`WindowsSandbox.exe` in Task Manager: same. Restart the PC with a sandbox open: "this PC restarted".
`C:\AgentData\logs\events-*.log` exists and grows only on events.

**Pitfalls:** the PC event query must stay bounded (the script already caps at 100 events). Never run guest strings
as commands (CLAUDE.md "The guest is hostile"). The 50-hour ending (12-18 03:16) is most likely the owner's End
process or PC restart. After this package, the record says which one.

---

## 4. LOG-FORENSICS items and where they go

| Item | Here |
| --- | --- |
| I1/N1, N9 endings unexplained; manual vs crash | D |
| I4 C: free below 25 GB means Rust on the share | C (always local + trimmer); A (paging-file floor 12 GB, not 26 GB) |
| I10 share latency | measured (1.32); stall protections are perf P1-P3; the benchmark measures it (B) |
| I11/N5 heartbeat 0 %, stale pressure.json | A |
| I3/N6 Unreal crashes (project bugs) | D item 6 (pointer only); report to the zombie project |
| I2 strays, N4 disk truth | Plan B |
| I5/N10 Unity Hub 404 | fixed in 1.35.0: the owner updates the PC install |
| I6/N7 Perplexity warns every boot, I8 LAN block, I12/N8 Headroom, I13 429s | not native parity: the lead routes them (N7/N8 to a QoL package) |

## 5. Expected before/after (owner's PC: 32 threads, 64 GB, vGPU on)

| | Before | After |
| --- | --- | --- |
| Processors used | 20 | 32 |
| cargo jobs per build | 2 (config.toml) or 3-8 | 32 (cargo default), incremental on |
| Sandbox RAM | 42 GB | about 51 GB |
| Commit limit at boot | 56 GB | about 59 GB, growing to about 75 GB as C: allows |
| Pauses under normal load | gate + dial (when on); off in the owner's config | none (edge only) |
| Telemetry with protection off | blind | always measured |

The owner runs the benchmark (B) before updating and after. The numbers to send: wall times, peak commit, holds,
share latency, and whether the sandbox survived. Suggested runs: `-Parallel 4`, then 8, then 12.

## 6. Owner must do on the PC

1. Run `sandbox vm-dumps on` once (admin prompt). The next vmwp crash then names the faulting module.
2. In the PC's `config.json`: check `sandbox.memoryMb`, `maxMemoryMb`, `cpuLimit` and `pageFileMb` (an explicit
   value overrides the new defaults). Then set `sandbox.pressureResponse` back to `true`: after package A it acts
   only at the very edge, and it feeds the crash evidence either way.
3. Windows Defender on the PC: exclude the project root's build folders, or make `F:\AgentProjects` a Dev Drive.
   Guest writes reach the PC's disk through vmwp, and real-time scanning of every `.obj` slows the share. A process
   exclusion for vmwp.exe is a bigger security trade-off: not recommended. Also remove `F:\AgentProjects` from
   Windows Search indexing.
4. Check the PC's own paging file is system-managed (or at least 16 GB). The sandbox's "auto" size uses the PC's
   commit limit.
5. Update the zombie-survival-game project's own agent rules: drop `ZS_BUILD_SLOTS=1` and
   `-MaxParallelActions=8`, once A-C are released and the benchmark passes.
6. Run `scripts/bench/parity-bench.ps1` in a sandbox before and after the update, and send the JSON files.
7. If the PC feels sluggish under full sandbox load, `sandbox.cpuLimit 90` is the knob. It is a choice, not a
   default.

## 7. Open

- FINDINGS.md (places where conversations show the sandbox held agents back) was still being written. When it
  arrives, any item not covered by sections 2-4 becomes an addendum to this file. It is not folded into A-D, which
  are complete without it.
- Whether the vmwp access violation is the vGPU driver: only the dump (6.1) can say.
- The Windows Sandbox disk (40 GB) cannot be resized through `.wsb`. A larger local disk needs the HCS engine (an
  attached VHDX for the paging file and the build folders): a roadmap candidate.
