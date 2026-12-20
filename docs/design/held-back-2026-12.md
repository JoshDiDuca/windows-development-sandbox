# Held back: every place the sandbox limited agents, and what closes it (plan, 2026-12-20)

Planner: Opus, master d375d82 (1.36.0). No product code here. Inputs: `wsbx-wt\notes-scratch\held-back-2026-12\`
(`FINDINGS.md` F1-F15, `LOG-FORENSICS.md` I1-I20 / N1-N10, `candidates-summary.md`), the raw Haiku entries, and the
in-flight plans: native-parity (Plan A, packages A-D), agent-hygiene (Plan B, H1-H3), clipboard-fix, test-speed,
agent-accounts, web-users, qol, perf, `.worktrees\notes\review-1.36.0.md`, `fix/agent-defaults`, `fix/perplexity-app`,
and the build-disk plan being written (a VHDX mounted in the guest for build outputs; `build-disk-2026-12.md` did not
exist yet). Those are not re-planned here.

Everything marked **measured** was run in this sandbox on 2026-12-20.

---

## 1. Measurements that change the picture

### 1.1 Git Bash cannot delete, rename or edit in place on mapped folders: an old MSYS runtime, not the share

The tool copies Git for Windows from the PC (`tools/git.ts:142`) once and keeps it: here that is **Git 2.43.0, MSYS
runtime 3.4.9** (`uname -r`, `msys-2.0.dll` 3.4.9). In a folder under `C:\Projects\AgentProjects` (measured):

| Operation | Git Bash 2.43 (MSYS 3.4.9) | PowerShell / cmd / Node | Git Bash **2.56.1** (MSYS **3.6.12**, PortableGit from GitHub, run from scratch) |
| --- | --- | --- | --- |
| `sed -i` | `cannot rename ./sedXXXX: Invalid argument`, leaves `sedXXXX` | n/a | works |
| `mv a b`, `mv -f a b` (over) , `mv dir dir2` | `cannot move 'a' to a subdirectory of itself` | `Rename-Item`, `Move-Item`, `move /y`, `fs.renameSync` over a file: all work | works |
| `rm file` | `Invalid argument` | `Remove-Item`: works | works |
| `rm -rf dir` | **exit 0, nothing deleted** (the "silent" failure) | `Remove-Item -Recurse`, `fs.rmSync`: work | works |
| `rmdir empty` | `Invalid argument` (the "Permission denied on an empty folder") | works | works |
| `ln -s` | makes a copy (expected: no symlinks on the share) | | |

The mapped folder reports `FILE_SUPPORTS_POSIX_UNLINK_RENAME` (volume flags `0x02C72EFF`), so MSYS 3.4 uses POSIX
unlink/rename, which the share then rejects; MSYS 3.6 handles it. So FINDINGS F2's `sed -i` strays, silent `rm -rf`,
`mv` failures and "cannot delete an empty folder" (and repo CLAUDE.md's gotchas) have **one root cause with a one-step
fix: ship a current Git for Windows** (package S1). The PC's own Git is old too; the tool never refreshes its copy.

### 1.2 git status on a big project: the share's per-file cost, not a setting

`zombie-survival-game` (78,847 tracked files, 3,071 modified, 8,072 status lines), measured:

| Run | Time |
| --- | --- |
| `git status --short` (today's config: `core.fscache=true` from Git's system config) | **45.6 s** |
| `-uno` (no untracked scan) | 34.4 s |
| `core.fsmonitor=true` + `core.untrackedCache=true`, daemon warm | 26-28 s |
| `-uno` with `checkStat=minimal`, `trustctime=false` | 29.5 s (no gain) |
| `core.autocrlf=true` instead of the sandbox's `input` | 30 s, same 3,071 files (they are real changes, not line-ending noise) |
| this repo (1,253 files) | 0.3 s |
| `git update-index --test-untracked-cache` on the share | OK (directory mtimes work) |

What is left is stat + re-hash of 3,071 uncommitted files over vSMB. `core.untrackedCache=true` works on the share (the
mtime test passes) and is set in S1; it was **not timed on its own** (that run would add an extension to the owner's
zombie index), so S1's acceptance measures it, and S1 drops it if it saves less than 10 %. Unlike `feature.manyFiles`
it does not change the index format (the extension is optional and Git on the PC reads it). **fsmonitor is rejected**: it saves ~40 % but its watcher runs in the guest, and edits the owner makes on
the PC through the same folder are not guaranteed to raise change notifications in the guest, so `git status` could miss
real changes; it also leaves one daemon per repository. The rest is the build-disk plan's job (a project on the VHDX is
local NTFS) and the guide's advice (`git status -uno`, `GIT_OPTIONAL_LOCKS=0` for read-only polling, narrow pathspecs).

### 1.3 Other measurements

- **VC++ runtime**: installed 14.44.35211 (the kept `C:\AgentData\tools\vcredist\vc_redist.x64.exe`, downloaded
  2026-10-13 and never refreshed); UE 5.8 ships 14.50.35719 in `Engine\Extras\Redist\en-us`. `setupVcRuntime` only runs
  when the DLLs are missing (`vcruntime.ts:35`), so UE's "VC++ redist outdated" stays forever (F12).
- **vctip.exe**: removed from the portable MSVC (`msvc/environment.ts:88` `removeTelemetry`) but still present in the
  persisted Visual Studio (`C:\AgentData\tools\visualstudio\persist\Community\VC\Tools\MSVC\14.44.35207\bin\Host*\*\vctip.exe`),
  the one Unreal/UBT uses: the gta builds hung on a lingering VCTIP.EXE holding the output pipe (F4, 17 Dec).
- **GPU**: three adapters here: NVIDIA RTX 4080 SUPER, **AMD Radeon(TM) Graphics (the CPU's iGPU)**, Microsoft Remote
  Display. `mesa.ts` registers Dozen whenever any real adapter exists and never says which one programs get. A D3D12
  or Dozen program that takes adapter 0 may run on the iGPU: a candidate for "GPU timings vary" (F9). To be measured in S2a.
- **Credential prompts**: `credential.helper=manager` comes from Git's system config; `GCM_INTERACTIVE` and
  `GIT_TERMINAL_PROMPT` are unset in agent shells. A git call for a private or deleted https repo opens GCM's sign-in
  (or a terminal prompt) that a non-interactive agent never answers (F15).
- **WER**: `HKLM\...\Windows Error Reporting\LocalDumps` does not exist, so app crashes leave no dump that survives the
  wipe (F10, F11). Measured: with LocalDumps pointed at a mapped folder (`C:\AgentData\cache\wer-test`, DumpType 1), a
  `[Environment]::FailFast` crash of powershell.exe wrote a valid 2.4 MB minidump (`MDMP` header; `cdb -z` loads it and
  shows the exception). WER writes dumps whole on the share (unlike link.exe). Key and folder removed afterwards.
- Already fine now: execution policy `Bypass` (F12 "unsigned scripts blocked" is gone), `UE_ROOT` set and on PATH
  (since 14a3b08, 2026-11-04), OpenCode's SQLite on local disk (43c60ba, 2026-11-27), pnpm hoisted, lld for Rust links.

### 1.4 The contradiction: C: at ~6 GB free on 17 Dec, after the 1.32.0 headroom fix

The 17 Dec gta/Broadside-RT agents ran in **boot #11, started 2026-12-16 01:15 UTC** (`guest-2026-12-16T01-15-42`:
"Agent sandbox · Broadside-RT"), and that sandbox ran until 12-18 03:16. 1.32.0 was committed at **02:32 UTC on 12-16**,
after that boot. The boot's memory log shows the old sizing: commit limit 72,703 MB = a 29.7 GB paging file on the 40 GB
C:, and its guest log has the pre-1.32 warning "Rust builds write through the mapped workspace ... C: has less than
25 GB free". So the agents saw the **old** pagefile, not a failure of the fix. The first boot with 1.32 is 12-20
(limit 56,319 MB, 13.3 GB paging file, warning gone). The fix does have a real weakness, which Plan A already handles:
C: free still falls during a session (26.9 -> 22.0 GB in 75 min on 12-20), below Rust's 25 GB boot check (Plan A C:
Rust always local + `BuildTrim`; A: paging file starts at 8 GB and grows; Plan B H2: disk watchdog and safe cleanup).

---

## 2. Coverage

Status: **FIXED** (in master), **COVERED** (an in-flight plan), **NOT COVERED** -> a package here, **OUT** (outside this
tool, or a deliberate limit). "Owner" = needs the owner's OK or an action on the PC.

| # | Finding (FINDINGS / LOG-FORENSICS) | Status |
| --- | --- | --- |
| F1a | Crash: C: filled by a 29-31 GB paging file | FIXED 1.32.0 (26 GB kept free); COVERED Plan A A (grows on demand from 8 GB) |
| F1b | Crash: share stalls under heavy I/O | COVERED perf P1-P3 (merged in 1.36.0), Plan A C (outputs local, no DDC walk), build-disk plan |
| F1c | Crash: parallel Rust links with C: at 8 GB | COVERED Plan A A+C (commit headroom, Rust always local + trimmer) |
| F1d | Crash: a test exe that allocates on purpose | COVERED Plan A A (backstop: the job gets 1455, the guest survives) |
| F1e | "big heredoc killed the sandbox" | OUT for now: a coordinator's correlation, no evidence. Plan A D (event tail, ending reasons) will confirm or clear it |
| F1f / I1 / N1 / N9 | 11 of 11 endings unexplained, one at 50 h | COVERED Plan A D (closed / PC restart / hung / crash told apart; evidence copied to `<data>\logs\crashes`) |
| F1g | Lost C:\vmbuild, C:\cargo-targets, BUILD.lock left behind | COVERED build-disk plan (outputs on a kept VHDX); BUILD.lock is project tooling (OUT) |
| F2a | link.exe / lib.exe / cvtres / blake3 write zero-filled files on the share; CMake cannot detect the compiler there | FIXED for Rust (lld, 1.4.3); COVERED Plan A C (MSBuild obj local) + build-disk (Unreal and others); **NOT COVERED** for hand-made CMake/ninja/MSBuild build folders on the share -> S2b item 3 (guide: build folders off the share) |
| F2b | `sed -i` strays, `rm -rf` silently does nothing, `mv` fails, empty folder "Permission denied" | **NOT COVERED** -> **S1** (current Git for Windows; measured 1.1) |
| F2c | git worktree / junctions / symlinks refused | OUT (vSMB has no reparse points); COVERED build-disk (real NTFS volume where links work) |
| F2d | pnpm SQLite store, OpenCode SQLite I/O error, SQLite WAL | FIXED (hoisted pnpm 1.0.1; OpenCode data local 43c60ba) |
| F2e | Python Errno 28 with free space | COVERED Plan B H2/H3 (C: full, TEMP is on C:; disk truth told to agents) |
| F2f | cargo "failed to rename lockfile ... Access is denied" | NOT COVERED, unreproduced: rename-over works on the share (Node, `move /y`: measured). S1 acceptance re-tries it with two concurrent `cargo fetch`; no change planned without a repro |
| F2g | rustc reading the toolchain from C:\AgentData: os error 1455 | COVERED Plan A A (1455 = commit exhausted, not a share fault) |
| F3a | Small C: (40 GB) fills; ENOSPC, empty command output | COVERED Plan A A/C, Plan B H2; build-disk adds room |
| F3b / N4 | Agents read drive-letter numbers (C:'s) for mapped folders | COVERED Plan B H3 (boot + SessionStart disk lines, per-folder advice) |
| F3c | Agents' own free-space floors locked them out | COVERED Plan B H3 (true numbers); the floors themselves are project text (Owner: drop them) |
| F4a / I2 / N3 | Stray processes for days, 71 orphans, reaper outside the tool | COVERED Plan B H1/H2 |
| F4b | Orphaned VCTIP.EXE / mspdbsrv holding a build's pipe | **NOT COVERED** for the persisted VS (portable MSVC FIXED 80277bb, 2026-10-11) -> **S2a item 2**; mspdbsrv: COVERED H1 (session job ends it) |
| F4c | Unkillable orphaned UnrealEditor, locked DLLs | COVERED H1/H2 (session job; an editor with a window is spared by H2 on purpose) |
| F4d | Kills refused by the permission classifier | OUT (Claude Code); proposal **S3** (Owner) |
| F5 | One-at-a-time build slots, jobs=2, play-gate pauses | COVERED Plan A A/B/C (no CPU cap, no cargo jobs cap, edge-only governor). The project queues (zs engine queue, cargoq, BUILD.lock, `ZS_BUILD_SLOTS`) are project tooling: Owner retires them after Plan A ships |
| F6a | 4 GB boots, auto RAM 13-39 GB, 32 GB cap on 64 GB | COVERED Plan A B (12.5 % reserve, 131072 max); earlier snapshot sizing FIXED (89f7d97, 2026-10-16, and audit 1.3 in 1.32.0) |
| F6b | "paging file too small" / 1455 | COVERED Plan A A |
| F6c | Sandbox shares the PC's RAM with the owner's game | OUT (by design: one PC); `cpuLimit` is the owner's knob (Plan A section 6.7) |
| F7 | Clipboard and Ctrl+C | COVERED clipboard-fix (bridge + keys) |
| F8a | git status 40 s, git cherry unusable, .git size timeouts | partly **NOT COVERED** -> **S1** (`core.untrackedCache`, kept only if it measurably helps) + S2b item 3 (guide patterns; measured 1.2); the rest COVERED build-disk (project on the VHDX) |
| F8b | ripgrep 20 s, validators 600 s, builds on the share 5m35 | COVERED Plan A C + build-disk; OUT for read-heavy scans (share cost, measured, no setting changes it) |
| F8c | 0-byte `.git/index.lock` left on the share | **NOT COVERED** -> **S2b item 3** guide line (when and how to remove it); the cause is a killed git (COVERED Plan A D/H1) |
| F9a | No GPU in some boots, `-nullrhi` cannot render | OUT: `sandbox.vGpu` is the owner's choice per launch; guide already says the editor needs vGPU |
| F9b | Which adapter programs use; timings vary; what works per API | **NOT COVERED** -> **S2a item 3** (pick the discrete GPU for Dozen/Mesa d3d12, one summary line: adapter, D3D12, Vulkan, OpenGL, no CUDA) |
| F9c | UE needs `r.RayTracing=False`; DXR reports zero AS size | **NOT COVERED** (guide) -> **S2b item 4**; DXR itself OUT (GPU-PV limit) |
| F9d | TDR / device removed, no CUDA / NVIDIA driver / HDR, dx12 device 15-52 s | OUT (Windows Sandbox GPU-PV limits) |
| F9e | Mesa DLLs missing -> crash | FIXED (guide: copy them from `%MESA_DIR%`) |
| F10a | %LOCALAPPDATA% logs/saves not visible | OUT as a default (the guest is hostile); `sandbox.folders` with `readOnly: true` already maps any folder: **S3** documents it (Owner opts in per folder) |
| F10b | Game installs "not mapped" after restart | FIXED (`pcInstalls.steamGames` / `epicGames`, 730eb9c 2026-11-02, plus live folders); install-gated checks: Owner turns them on |
| F10c | LAN block (mock LAN responder) | OUT (security by design; perf plan's LAN-block trigger item) |
| F10d | Defender/MpCmdRun missing in the guest | OUT (Windows Sandbox has no Defender) |
| F10e | WER crash dumps lost on close | **NOT COVERED** -> **S2b item 1** (LocalDumps to `C:\AgentData\logs\dumps`) |
| F11 | Reset wipes cargo-targets, vmbuild, scratch, sccache | COVERED build-disk (kept build volume); scratch: OUT (guide already says only project and C:\AgentData persist) |
| F12a | Foreground installs, failed copy counted as installed, Unity Hub 404 | FIXED 1.33-1.35 |
| F12b / I6 / N7 | Perplexity desktop app missing every boot | COVERED `fix/perplexity-app` (fetches the Store package from Microsoft) |
| F12c | UE: VC++ redist outdated -> commandlets exit 1 | **NOT COVERED** -> **S2a item 1** (measured 14.44 vs 14.50) |
| F12d | Missing VS SDK integration on first editor build (Nov 6) | FIXED (VS installed once and kept, bd24ddb 2026-11-04; UBT finds it; not seen since) |
| F12e | Engine Python lacks PyYAML | OUT (project dependency; the engine folder is the PC's: `pip install --target` into the project) |
| F12f | New sandbox did not set the engine path variable (Nov 18) | FIXED (`UE_ROOT` since 14a3b08; set in this boot) |
| F12g | Execution policy blocked unsigned scripts | FIXED (Bypass, measured) |
| F12h | MinGW cannot link MSVC-only libs | OUT (use MSVC; the full VS is there) |
| F12i | Flutter dropped | OUT (owner removed the stubs, 1.36.0) |
| F12j | gh not logged in -> 60 API calls/h | OUT by design: `github.usePcLogin` is off by default because the agent can read the token, and it needs git access "full". The guide already says how. **Owner** turns it on |
| F13 | Permission classifier refuses merges, worktree removal, cleanup | OUT (Claude Code); proposal **S3** (Owner: it is a permission change) |
| F14 | Builds slow the owner's game | OUT (one PC); `cpuLimit` knob (Plan A 6.7) |
| F15a | GCM sign-in prompts hang non-interactive agents | **NOT COVERED** -> **S2b item 2** (agents only) |
| F15b | `-log` console window blocked the game 20 min | OUT (Unreal's console window; guide: use `-log` only with `-unattended` builds, or `-stdout`) — folded into S2b item 4's guide text |
| F15c | "git wrapper refuses piped / -C commands" | OUT, source not found (the raw entry names no file; a grep of the gta notes timed out). This tool's GitShim exists only for git access readonly/none, inherits stdio and `decision.ts` allows `-C`; this boot runs access "full", so no shim is installed at all |
| F15d | `bay` parallel checkout impossible | COVERED build-disk (worktrees on real NTFS); OUT on the share |
| F15e | Background command 5 s tool timeout lost output | OUT (Claude Code's tool) |
| Codex | read-only sandbox mode, runner hang, approvals unavailable; Git LFS manual install | OUT (Codex's own modes); Git LFS ships with PortableGit 2.56 (S1 makes it present) |
| I3 / N6 | 38 Unreal crashes (project bugs) | OUT (project); pointer COVERED Plan A D item 6 |
| I5 / N10 | Unity Hub 404 on old installs | FIXED 1.35.0 (Owner: update the PC install) |
| I7 | Boot slow | FIXED 1.33-1.35 |
| I8 | LAN block without internet | COVERED perf plan s3 item 3 |
| I9 | Unreal: 55 GB free < 60 GB | COVERED build-disk + Plan B H3 (true numbers) |
| I10 | Share write latency | FIXED 1.32 (measured); stalls COVERED perf P1-P3 |
| I11 / N5 | Heartbeat 0 %, stale pressure.json | COVERED Plan A A |
| I12 / I14 / N8 | Headroom: Kompress offline warnings; headroom.log 175 MB | OUT for this plan: not a limit on agents (compression still works through content_router; rotation exists at proxy start, `headroom.ts:63`). A mid-life rotation needs the proxy restarted: a QoL item for the lead |
| I13 | 429 rate limits | OUT (account) |
| I15 | No daemon restart supervisor | COVERED perf plan s3 item 1 (proposal) |
| I16 | ptyhost log written per line on the share | COVERED perf plan proposal 11 |
| I17 / I18 / I20 | CPU cap 65 %, commit limit shrank, UBT unbounded | COVERED Plan A A/B |
| I19 | Nov crashes at 98 % commit | FIXED 1.32.0 (memory part); unexplained ones COVERED Plan A D |
| I4 | C: below 25 GB at boot -> Rust targets on the share | FIXED 1.32.0 (11 of 12 boots before, 0 after); the in-session fall below 25 GB COVERED Plan A C (always local + trimmer) |
| N2 | Paging file vs Rust targets compete for the 40 GB C: | COVERED Plan A A (start 8 GB, grow in 4 GB steps keeping 10 GB free) + build-disk (build outputs off C:) |

**Counts** (73 rows; a row that is partly fixed and partly not counts as NOT COVERED): FIXED 13 · COVERED 27 · NOT
COVERED 11 (all go to S1, S2a, S2b; F2f is unreproduced) · OUT 22 (S3 proposes help for F4d, F10a, F12j, F13).

---

## 3. Packages

Conventions for all: CLAUDE.md in full (async boot code, `SYSTEM.*` / absolute paths, no PowerShell or C# in TS
strings, zod for disk reads, C# 5). Worktree `C:\Projects\AgentProjects\windows-sandbox\.worktrees\<slug>`, removed after
merge (check the folder is gone). Done = `npm run build`, `npm run lint`, `npm run format:check`, `npm test` prints
`ALL TESTS PASSED` (rerun a flaky live suite once). Commit on the branch, no push, no merge, no version bump or
CHANGELOG (the lead does those). Tests only where listed. Report: files, what changed, measurements, what was dropped.

**Ownership** was checked on 2026-12-20 against every plan doc (native-parity A-D, agent-hygiene H1-H3, build-disk,
clipboard-fix, test-speed, agent-accounts, web-users, qol, perf, review-1.36.0) and every worktree's diff
(`parity-a..d`, `perplexity`, `agent-accounts`, `claude-md`, `integrate` = release/next6, `review-fix-1/2`,
`test-runner`, `fix/agent-defaults`). S1, S2a, S2b and S3 own disjoint files. Where a file is also in another plan, the
prerequisite says which merge comes first; the package then edits only the hunk named. Docs: S1 owns the Git section
of `docs/toolchains.md`; S2a/S2b put their doc text in their report and the lead places it (build-disk owns
`docs/toolchains.md` and `docs/game-engines.md`; Plans A and B own the troubleshooting sections).

Order: **S1 and S2a can start now** (S1's prerequisites are in release/next6); **S2b** after Plan B H1 + H3, Plan A D
and build-disk's guest package merge; **S3** only after the owner says yes.

### S1 `fix/held-back-gitbash` — a Git Bash that works on mapped folders (about 3 h)

Pure fix: replaces only the sandbox's own copy of Git (`C:\AgentData\tools\git`) and adds one global git setting in
the guest. Nothing on the PC changes.

**Prerequisites:** `fix/agent-defaults` merged (it edits `git-identity.ts` and adds `git-access.test.ts`; both are in
release/next6). For the CLAUDE.md hunk: `docs/claude-md` merged (it rewrites CLAUDE.md), then rebase.

**Files owned:** `src/guest/toolchains/tools/git.ts`, `src/guest/setup/git-identity.ts` (one setting), new
`src/shared/git/msys.ts` + `src/shared/git/index.ts` (barrel), `src/selftest/git-access.test.ts` (one new section),
`docs/toolchains.md` (the Git paragraph only), repo `CLAUDE.md` (the share gotcha lines only).

1. **Minimum MSYS runtime** (`shared/git/msys.ts`, pure): `export const MIN_MSYS_RUNTIME = [3, 6] as const;` with the
   comment "3.4.9 (Git 2.43) cannot unlink or rename on mapped folders (they claim POSIX semantics); 3.6.12 (Git 2.56.1)
   can: measured 2026-12-20." `export function msysRuntimeOk(unameRelease: string): boolean`: parse
   `^(\d+)\.(\d+)\.(\d+)` from `uname -r` output (`3.4.9-be826601df87.x86_64`); unparsable -> false; compare major,
   minor to the minimum.
2. **git.ts `setupGit`**:
   - At the start (boot only): remove any `git.old-*` folder in `toolsDir` (`safeRemove`; a failure is ignored with a
     comment: retried next boot).
   - After the existing install block, before `pointAtOwnCertificates`:
     `const release = await execOutputAsync(path.join(root, 'usr', 'bin', 'uname.exe'), ['-r']).catch(() => '')`.
   - If `!msysRuntimeOk(release)` and `!duringSession()` and not `dryRun`: replace it. Source: the PC's copy only when
     `msysRuntimeOk(<hostGit\usr\bin\uname.exe -r>)`, else `installPortableGit` (GitHub's latest asset, checksummed by
     `downloader.file`). Log: `Git for Windows <version> has an old MSYS runtime (<release>) that cannot delete, rename
     or edit files in place on mapped folders: replacing it with <PortableGit-x.y.z | this PC's copy>.`
   - Replace safely (`moveIntoPlace` deletes first, which can leave no Git if a file is in use): install into
     `stagingFolder(root)`, check `bin\bash.exe`, then `fs.renameSync(root, root + '.old-' + Date.now())`, then
     `fs.renameSync(work, root)`; if the second rename fails, rename the old one back. Then `safeRemove(<old>,
     toolsDir)`; a failure there is a `warn` (the next boot removes it). Any failure keeps the old Git and `warn`s once:
     `Git for Windows could not be updated (<reason>); Git Bash rm, mv and sed -i fail on mapped folders until it is.`
   - During a session (a project added later): only that `warn`; never replace a Git that sessions use.
3. **Git config** (`git-identity.ts`, after `core.autocrlf`): `core.untrackedCache true`, comment: "directory mtimes
   work on mapped folders (git update-index --test-untracked-cache passes): git skips rescanning unchanged folders for
   untracked files." **Keep it only if** the acceptance timing shows >= 10 % saved on the zombie project; else drop it
   and report the numbers. Not set, on purpose: `core.fsmonitor` (section 1.2), `feature.manyFiles` (index format),
   `checkStat` / `trustctime` (measured: no gain). Credential settings are in S2b (scoped to agents).
4. **CLAUDE.md** (after `docs/claude-md` merged, wherever its share gotchas now live): replace "Never `sed -i` here"
   and "Git Bash `rm -rf` can fail silently" with: "Git Bash's rm, mv, rmdir and sed -i work on mapped folders with
   MSYS runtime 3.6+ (`uname -r`; the boot replaces an older Git). With an older one, use the Edit tool and
   PowerShell's Remove-Item/Move-Item." Re-test "moving a folder from local disk into a mapped folder fails silently"
   with the new Git (`mv` and `Move-Item`); drop that line only if both now work, and say which.
5. **Docs** (`docs/toolchains.md`, Git paragraph): the minimum runtime, the replacement, where the copy comes from.

**Tests (`git-access.test.ts`, new section, pure):** `msysRuntimeOk`: `3.4.9-be82.x86_64` false,
`3.6.12-d25c02bd.x86_64` true, `3.6.0` true, `4.0.1` true, `3.5.7` false, `''` and `garbage` false.

**Acceptance (a sandbox launched from the branch, the owner's real data folder):** the boot log shows the replacement
line once and the next boot does not; `uname -r` >= 3.6; in a folder under `C:\Projects\AgentProjects`: `sed -i`, `mv`,
`mv -f` over a file, `rm`, `rm -rf dir` (folder gone), `rmdir` all work (section 1.1 table); `git lfs version`
answers; Claude Code's Bash tool still starts (`CLAUDE_CODE_GIT_BASH_PATH`); with `provisioning.git.access readonly`
the guard still refuses `git commit`; `git -C C:\Projects\AgentProjects\zombie-survival-game status --short` timed three
times without and with `core.untrackedCache` (report all six); two concurrent `cargo fetch` in one crate (F2f): report.

**Pitfalls:** the GitHub API rate limit (`githubAsset` already falls back to the release page). PortableGit is ~70 MB
once. Running Claude sessions' shell snapshots point at `tools\git\usr\bin`: replacement is boot-only for that reason.
`hideCoreutilsLink` must still rename the new copy's `link.exe` (it runs after: check). Staging and `root` are both on
the mapped data folder: Node's rename works there (measured).

### S2a `fix/held-back-native` — current VC++ runtime, no vctip, the right GPU (about 4 h)

Pure fixes inside the guest (its registry and System32, the persisted VS on the data disk). No PC change. Can start
now: no in-flight plan owns these files.

**Files owned:** `src/guest/toolchains/native/vcruntime.ts`, new `sandbox/scripts/get-file-version.ps1`,
`src/guest/toolchains/native/visual-studio.ts` (one call after the persisted VS is in place),
`src/guest/toolchains/native/msvc/environment.ts` (`removeTelemetry` generalised), `src/guest/toolchains/native/mesa.ts`,
`sandbox/scripts/get-gpu-names.ps1`, tests in `src/selftest/engines.test.ts` (Plan A C owns `toolchains.test.ts`).

1. **VC++ runtime at least as new as the newest installer available** (`vcruntime.ts`), at most one install per boot:
   - Installed version: `SYSTEM.reg()` `query HKLM\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64 /v Version`
     (`v14.44.35211.00`) with `execOutputAsync`; a missing key = not installed.
   - Candidates: the kept installer and every `C:\PcInstalls\unreal\*\Engine\Extras\Redist\en-us\vc_redist.x64.exe`
     (`PC_INSTALLS_GUEST`; one readdir of that folder). Version through `get-file-version.ps1 -Path <file>` (prints
     `ProductVersion`; run by path with `scriptArgs`).
   - Pure `export function newestRuntime(installed: string | null, candidates: readonly { path: string; version: string
     }[]): string | null`: the path of the newest candidate whose version is greater than the installed one (four
     numbers; unparsable ignored); with nothing installed, the newest candidate.
   - Run only that one installer (a fresh boot installs the newest candidate directly, never the kept one first),
     after `signedByAsync(<file>, SIGNERS.microsoft)`, with the existing exit codes and the installer pool. Summary:
     `vc++ runtime: 14.50.35719 (from UE_5.8)`.
   - `fetchVcRuntime`: re-download the kept installer when its mtime is older than 60 days (sandboxes without Unreal
     move forward too). Never write into the PC's engine folders (read only).
2. **No vctip.exe in the persisted Visual Studio**: `removeTelemetry(root)` deletes `vctip.exe` from every
   `VC\Tools\MSVC\<version>\bin\Host*\*\` under `root` (three readdirs, no deeper recursion). Called for the portable
   MSVC (today) and from `visual-studio.ts` once the persisted VS is in place. Keep the comment's reason; log the count.
3. **GPU** (`mesa.ts`, `get-gpu-names.ps1`):
   - The script prints `Name<TAB>AdapterRAM<TAB>PNPDeviceID` per adapter (still quick: 30 s timeout). Pure
     `export function pickAdapter(adapters): string | null`: drop Microsoft Remote Display / Basic Render / Basic
     Display; prefer a non-integrated adapter (integrated: `/Radeon\(TM\) Graphics$|UHD|Iris|Intel\(R\) Graphics/`),
     NVIDIA first, then the largest AdapterRAM; else the integrated one; else null. `hasGpu` = `pickAdapter(...) !== null`.
   - **Measure first** and report: `vulkaninfo --summary` (which device Dozen lists first) with and without
     `MESA_D3D12_DEFAULT_ADAPTER_NAME=<picked name>`, and the same for Mesa's OpenGL-on-D3D12 if it is shipped. If
     Dozen / Mesa honour the variable, set it in `env.vars` when there is more than one real adapter. If not, set
     nothing and say so.
   - Summary line (it reaches the guide's Tools line): `gpu: NVIDIA GeForce RTX 4080 SUPER (vGPU: Direct3D 12; Vulkan
     through Dozen; OpenGL only through Mesa's software driver; no CUDA, NVAPI or DXR acceleration structures)`, or
     `gpu: none (sandbox.vGpu off): software Vulkan (lavapipe) and OpenGL (Mesa) only`.

**Tests (`engines` suite):** `newestRuntime` (14.44 installed, kept 14.44, UE 14.50 -> the UE path; equal -> null;
nothing installed -> newest; unparsable ignored); `pickAdapter` on the three adapters measured here -> the NVIDIA
name; only `AMD Radeon(TM) Graphics` + Remote Display -> the AMD name; only Microsoft adapters -> null.

**Acceptance:** in a launch with Unreal: registry Version 14.50.x, one vc_redist run in the boot log, a UE commandlet no
longer reports the redist; no `vctip.exe` under the persisted VS; the GPU summary names the RTX; item 3's measurement
in the report.

### S2b `fix/held-back-agent-env` — kept crash dumps, no credential prompts for agents, guide lines (about 3 h)

Pure fixes inside the guest, scoped so the owner's own terminals are unchanged.

**Prerequisites:** Plan B H1 merged (owns the agent shims and `launchPtyHost`'s env), H3 merged (owns guide text this
edits), Plan A D and build-disk's guest package merged (both add a task in `graph.ts`/`boot.ts` and lines in
`guide.ts`; this package adds one task and a few lines after them).

**Files owned:** new `src/guest/setup/crash-dumps.ts`, `src/guest/boot/graph.ts` + `src/guest/boot/boot.ts` (one task
each), `src/guest/agents/agent-files.ts` (two `set` lines in the agent shim), `src/guest/daemon/sessions.ts` (two
variables in `launchPtyHost`'s agent env only), `src/guest/boot/guide.ts` (items 1-3), `src/shared/unreal/guide.ts`
(item 4), tests: string expectations in `src/selftest/agent-paths.test.ts` only.

1. **Crash dumps kept** (`setup/crash-dumps.ts`, soft boot task `crashDumps`, after `session`, background, no
   writes/reads): `set-registry-values.ps1` sets `HKLM\SOFTWARE\Microsoft\Windows\Windows Error Reporting\LocalDumps`
   `DumpFolder` (REG_EXPAND_SZ) `C:\AgentData\logs\dumps`, `DumpType` 1 (mini: registers, stacks and some memory, no
   full heap), `DumpCount` 10. Measured: WER writes a valid minidump on the mapped folder (section 1.3).
   - **No secrets kept** (CLAUDE.md rule): agent programs hold API keys and logins, and a minidump carries stack
     memory. Per-program subkeys `LocalDumps\<exe>` with `DumpFolder` `C:\nvm\dumps` (local disk, wiped on close) for
     the agent and helper programs: `claude.exe`, `node.exe`, `codex.exe`, `opencode.exe`, `gemini.exe`, `bun.exe`,
     `python.exe`, `pythonw.exe`, `uv.exe`, `headroom.exe`, and the fixed exe names of the compiled helpers that carry
     agent environments (ptyhost, jobrun: read `runtime/csc.ts` for their output names; a per-session exe name cannot
     be listed, so if ptyhost is copied per session, say so and the lead decides). Builds, games, editors and engine
     tools land in the kept folder.
   - At boot, delete files older than 14 days in the kept folder (top level, `lstat`, no links).
   - Guide line: "- Crash dumps (mini) of build tools, games and editors: `C:\AgentData\logs\dumps` (kept, newest 10;
     agent programs' dumps stay on local disk); debug with `cdb -z <dump> -c "!analyze -v;q"`."
2. **No credential prompts for agents** (F15a): in the agent shim (`shimText`, before the program, both branches) and
   in `launchPtyHost`'s env for agent sessions (not `shell` sessions): `GCM_INTERACTIVE=never` and
   `GIT_TERMINAL_PROMPT=0`. An agent's https git call then fails at once instead of waiting for a window nobody
   answers. The owner's own shells keep GCM's sign-in. Guide line: "- git over https signs in through gh
   (github.usePcLogin, or `gh auth login` once); agents never get a sign-in window, so a repo they cannot reach fails
   at once."
3. **Guide lines** (guide.ts, the mapped-folders line): append "Native build folders (CMake/ninja `-B`, hand-made MSBuild
   or cl output) go on local disk: link.exe, lib.exe and cvtres write zero-filled files into mapped folders. Use
   <H3's local work root>\<project>\build (wiped on close), or the build disk when it is on." And: "A 0-byte
   `.git\index.lock` with no git running (`tasklist | findstr /i git`) is left by a killed git: delete it. For
   read-only polling: `GIT_OPTIONAL_LOCKS=0 git status -uno`."
4. **Unreal guide** (`shared/unreal/guide.ts`, one sentence after "The editor needs a GPU (vGPU)"): "Under vGPU, run the
   editor and game with `-dx12` and ray tracing off (`r.RayTracing=False` in DefaultEngine.ini: there are no
   acceleration structures here); for console output use `-stdout -unattended`, not `-log` (its console window can
   block the game)."

**Tests:** `agent-paths.test.ts`: an agent shim has the two `set` lines; a shim for a non-agent command does not.

**Acceptance:** `C:\AgentData\logs\dumps` gets a `.dmp` from `powershell -c "[Environment]::FailFast('t')"`, and none
from `node -e "process.abort()"` (that one goes to `C:\nvm\dumps`); in an agent session `git ls-remote
https://github.com/<a repo you cannot see>.git` fails within 10 s with no window; a plain Windows Terminal shell still
gets GCM's sign-in; the rendered CLAUDE.md shows the new lines.

### S3 `fix/held-back-permissions` — needs the owner's OK (nothing built until approved) (about 2 h)

Each item changes what agents may do or what the sandbox can read from the PC.

1. **Auto mode told it is in a disposable sandbox** (F4d, F13). Rationale: local merges, worktree removal, deleting
   extracted or build folders inside the project and ending processes the agent started are reversible or disposable
   here, yet the classifier stopped them and the owner had to type the command. Keys (Claude Code docs, auto-mode-config
   and permission-modes pages, checked 2026-12-20): managed settings may set `autoMode.environment` and `autoMode.allow`
   (arrays of prose strings; each list must start with `"$defaults"` or the built-in rules are lost; users can add but
   not remove managed entries; project files cannot set them). Proposal, in `claudeManagedSettings`
   (`src/shared/apps/agent-addons.ts`, after H3 and `fix/agent-defaults`):
   - `environment`: `"$defaults"`, "This machine is a disposable Windows Sandbox that is wiped when it closes. Only the
     project folders under C:\\Projects and C:\\Workspace and C:\\AgentData persist; they are the owner's PC folders."
   - `allow`: `"$defaults"`, "Local git housekeeping in a project folder (merge, rebase of an unpushed branch, worktree
     add/remove, branch delete) is allowed; pushing is not covered by this.", "Deleting files and folders the agent
     created inside a project folder or under %TEMP% or C:\\nvm is allowed.", "Ending a process the agent itself started
     in this session, by its process id, is allowed."
   - No `permissions.allow` shell rules: in bypassPermissions they have no effect, in auto mode they skip the
     classifier entirely (too wide), and Bash rules match text, not programs (the docs say they are not a boundary).
   - With `provisioning.git.access` readonly/none the git sentence is left out (`gitDenyRules` still wins: deny rules
     apply in every mode).
   - Acceptance: `claude auto-mode config` in a sandbox shows the entries; a `git merge` of a local branch and a
     `git worktree remove` in auto mode run without a prompt; `git push --force` still goes to the classifier.
2. **PC state read-only** (F10a): no new setting: `sandbox.folders` already maps any PC folder with `readOnly: true`.
   `docs/configuration.md` gains an example for one game's logs and saves (`%LOCALAPPDATA%\<Game>\Saved\Logs` ->
   `C:\PcState\<Game>\Logs`) and the warning: map single log or save folders only, never all of `%LOCALAPPDATA%` or
   `%APPDATA%` (browser profiles, tokens and launcher logins live there, and the sandbox is treated as hostile: whatever
   is mapped, it can read and send out).
3. **gh signed in** (F12j): the owner turns on `github.usePcLogin` for projects with git access "full" (the agent can
   then read that token). No code.

---

## 4. Owner, on the PC

1. After S1 ships, the gta and zombie projects' rules that ban `sed -i` / `rm -rf` and the heredoc ban can be reviewed
   (the heredoc ban only after Plan A D shows what ended those sandboxes). Retire project queues (`cargoq`, BUILD.lock,
   `ZS_BUILD_SLOTS`) after Plan A's benchmark passes (Plan A 6.5).
2. Decide S3 items 1-3.
3. Optional: update the PC's own Git for Windows (2.43 is from 2023); S1 does not need it.
4. Lead: `fix/agent-defaults` commits a stray `docs/sedtxFviC` (562 lines, a `sed -i` leftover from the old Git Bash):
   drop it before merging.

## 5. Open

- F2f (cargo lockfile rename) and F1e (heredoc) have no repro; S1's acceptance and Plan A D's evidence decide them.
- Whether Dozen/Mesa honour the adapter variable: S2a item 3 measures it before setting anything.
