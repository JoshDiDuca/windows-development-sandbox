# Boot speed: where a sandbox's start-up time goes (2026-12)

Status: research. Nothing in this document is built yet. Base: master 882b6c5 (1.37.0) plus the round that becomes 1.38.0.
Source of the numbers: the logs this sandbox keeps in `C:\AgentData\logs`.
- The newest boot: `guest-2026-12-20T13-29-53-943Z.log` (1.37.0, project gta\Broadside-RT, Unreal, 20 of 32 cores).
- Its daemon log, the bootstrap transcript, `logon-hit.txt` and `headroom.log`.
- Seven older boots (2026-12-14 to 12-16, versions before the parallel boot work), for comparison.

The boot graph is in `src/guest/boot/graph.ts` and the runner in `src/guest/boot/runner.ts`.

## 1. What a boot costs today

| Moment (2026-12-20) | Time | Since logon |
| --- | --- | --- |
| `logon.cmd` runs (`logon-hit.txt`) | 13:29:47.3 | 0.0 s |
| `bootstrap.ps1` transcript starts | 13:29:52 | ~4.7 s |
| Guest `main.js` first line | 13:29:53.96 | 6.7 s |
| "Ready in 43.1s" (boot window) | 13:30:37.11 | 49.8 s |
| Daemon started | 13:30:37.22 | 49.9 s |
| **First agent session started** (daemon log) | 13:30:45.05 | **57.8 s** |

The window says "Ready in 43.1s", but the agent only starts **8 s later**. The owner waits about **58 s from logon**. The
time from the PC's `sandbox claude` to logon (the Windows Sandbox VM boot) is not in any guest log: see 4.1.

Older boots took 1m42s to 2m01s to reach Ready. Developer tools took 1m07s to 1m19s and Private-network blocking 21 s to 35 s.
The parallel boot work already took most of that out. This document is about the 43 s that are left, and the 15 s
around them.

## 2. The critical path of the 2026-12-20 boot

Task order from graph.ts. Durations are measured from the log.

```
network (Private-network blocking) 13:29:54.19 -> :56.34   2.1 s
  hooksPreProvision                 :56.34 -> :56.36        0.0 s
  toolchains (Developer tools)      :56.36 -> 30:17.19     20.8 s
    headroomReady (needs toolchains + headroomSpawn)
                                    30:17.21 -> :36.89     19.7 s   <- the gate
      managedSettings               :36.89 -> :36.90
      guide                         :36.90 -> :37.08
      hooksPreAgent, session        :37.08 -> :37.11
daemon: Ready -> first session      :37.22 -> :45.05        7.8 s   <- after "Ready"
```

Running in parallel and not on the path: Agent install, 11.7 s (it downloaded Claude Code 2.1.353; done at :31.5),
Claude settings 8.3 s, Agent logins 7.5 s, Personalisation 8.1 s.

### 2.1 Headroom is the gate (19.7 s after Developer tools ended)

`headroom.log`:
- spawned 13:30:02.07 ("Headroom start", task `headroomSpawn`);
- first log line 13:30:10.2 (8 s of Python start: the venv is on the share, `C:\AgentData\tools\apps\headroom\venv`);
- "Proxy started" 13:30:20.3 (10 s more);
- "Pre-loading compressors and parsers" from 13:30:20.3 to 13:30:36.4 (16 s);
- `/livez` answers 13:30:36.89. So Headroom takes **~35 s from spawn to ready**.

`headroomSpawn` depends only on `network`, which ended at 13:29:56.3. It still started 5.7 s late, at 30:02.1: the
event loop was blocked by synchronous programs in Developer tools (2.3). In the older boots, Headroom was ready 0.4 s
after Developer tools, because Developer tools took over a minute. Headroom became the gate when the rest got faster.

### 2.2 After "Ready": 7.8 s before the agent runs

Daemon log:
- started 13:30:37.22;
- "Service sign-ins kept" 37.26;
- **"claude already cached in persistent storage" 42.54** (5.3 s later);
- "claude is up to date (2.1.353)" 43.04;
- session started 45.05.

The boot's Agent install had already updated and checked Claude 6 s earlier, and the daemon checks again before the
first session.

### 2.3 Developer tools, 20.8 s: event-loop stalls and slot queues

The boot's stall detector (boot.ts:295) logged **10.4 s of "Blocked every task"** inside this one step. Every
parallel task stopped during those stalls:

| Stall | Seconds | Labelled with |
| --- | --- | --- |
| 13:29:59.9 | 3.0 | `cmake.exe --version` |
| 13:30:02.0 | 1.7 | `powershell.exe -NoLogo` |
| 13:30:08.5 | 1.8 | `new-shortcuts.ps1` (VS Code step) |
| 13:30:08.8 | 0.3 | `gh.exe --version` |
| 13:30:12.4 | 0.4 | `rustc.exe --version` |
| 13:30:12.8 | 0.7 | unnamed |
| 13:30:15.6 | 2.5 | `new-shortcuts.ps1` (Apps: `src/guest/apps/shortcuts.ts:33`, sync `runScriptWithJson`, in `BLOCKING_DEBT`) |

The label is the last program the detector saw. Checked later: this boot ran a runtime older than 1.36.0, when version reads (cmake, rustc, gh) were still synchronous; they are async now. The sync spawns still on the path were the app shortcuts and the GitHub login (fixed on perf/boot-speed). Re-measure over 3 boots.

The step scheduler runs 3 steps at once (`step-scheduler.ts:19`, `PARALLEL = 3`). Steps with nothing to do wait for a
slot behind slow ones. These steps all found their tool already installed:

| Step | Work | Waited for a slot |
| --- | --- | --- |
| Bun | 0.1 s | 10.1 s |
| VS Code | 1.8 s | 10.2 s |
| .NET | 0.1 s | 8.8 s |
| CLI tools | 0.3 s | 8.2 s |
| Python | 5.8 s | 7.3 s |
| Node | 1.7 s | 5.6 s |

The steps that did real work:
- Visual Studio: put back from the data disk, 8.8 s.
- Visual C++ runtime: a real installer every boot, 6.2 s, 3.8 s of it waiting for the installer slot.
- Unity: 8.3 s, in a project with no Unity. It syncs skills for two agents, and its Unity Hub download fails with
  HTTP 404 on every boot.
- Apps: 6.8 s.

### 2.4 Before the guest: 6.7 s from logon to `main.js`

`logon.cmd` → `trust.cmd` → `bootstrap.ps1` → `main.js`. The bootstrap transcript covers only about 1 s (13:29:52 to
:53). That leaves about 4.7 s between logon and the transcript. `logon-hit.txt` shows the CPU cap and the paging-file
change happen in that window. There is no per-step timestamp, so the split is unknown.

### 2.5 After the session starts (not on the path, but it competes with the agent)

- "Visual Studio and what needs it" (DirectX runtime, Epic Games Launcher): 53 s of installers.
- **"Trimming kept caches": 2m00s.** It stops with "Unreal derived data cache: too big to measure in full; it is trimmed
  in parts each boot". That is two minutes of walking the PC's DDC over a share, every boot, while the agent works.

## 3. Ranked fixes

The saving is what comes off the owner's wait (logon to first session, now ~58 s), measured against the 2026-12-20
boot. The fixes overlap: after the first two, the next gates are Agent install (when Claude has an update) and
Developer tools.

| # | Fix | Where | Expected saving | Risk |
| --- | --- | --- | --- | --- |
| 1 | **Don't gate the first session on Headroom.** Change `managedSettings` to depend on `headroomSpawn`, not `headroomReady`. If `/livez` doesn't answer within 2 s, write the managed settings without `ANTHROPIC_BASE_URL`, so that first session goes straight to the API. When Headroom becomes ready, rewrite the managed settings so later sessions use it. Tell the owner in one line. | `graph.ts` (`managedSettings.after`), `boot.ts` headroom tasks, `managed-policy.ts` | **~19 s** without a Claude update; ~5.5 s on this boot unless fix 6 is in too (see the note row) | Low: the first session's requests aren't compressed. |
| 2 | **No second agent check before the first session.** The boot writes `run\agent-checked.json` (version, time). `SessionManager` skips `ensure`/`isUpToDate` when that file is under 10 min old and the version matches. | `daemon/sessions.ts`, `agents/agent-installer.ts` | **~5-6 s** (of the 7.8 s after Ready) | Low. |
| 3 | **Make the synchronous spawns in toolchain steps asynchronous.** Start with `apps/shortcuts.ts` (remove it from `BLOCKING_DEBT`), then find the source of the cmake/powershell/gh/rustc stalls (the detector names them). Every stall freezes every task, Headroom's spawn included. | `apps/shortcuts.ts`, the cpp, msvc, rust and cli steps, `eslint.config.mjs` | **6-10 s** off Developer tools; Headroom spawns ~6 s earlier | Low. |
| 4 | **Steps with nothing to do don't take a slot.** Each step gets a cheap `ready()` check (its marker plus `exists`); a ready step runs outside the 3 slots. Or raise `PARALLEL` to 4-6 for steps that only check versions. Bun, .NET and CLI tools waited 8-10 s for 0.1-0.3 s of work. | `toolchains/step-scheduler.ts`, `plan.ts` | **3-6 s** off Developer tools | Medium: the order of PATH writes must stay deterministic (it already is: the scheduler merges in plan order). |
| 5 | **Headroom starts faster.** (a) Spawn it in stage 1: it only needs `network`, which is already so; fix 3 removes the stalls that delayed it. (b) Copy or keep its venv on the local disk (`C:\nvm`-style, rebuilt from the kept wheel cache) instead of importing thousands of files from `C:\AgentData` over the share. (c) Ask Headroom for a lazy preload (16 s of "Pre-loading compressors"), or set the option that defers it if there is one. Research item. | `guest/apps` headroom launcher | 5-20 s off Headroom's 35 s. After fix 1 it matters only for when compression starts. | Medium: needs measuring. |
| — | *Note on 1 and 6:* `hooksPreAgent` also waits for `agentProvision` (Agent install, done at :31.5 on this boot). Fix 1 alone moves Ready from :37.1 to ~:31.6 (**~5.5 s**). Fixes 1 and 6 together move it to ~:18 (**~19 s**). On a boot without a Claude update (Agent install ~3 s, as in the older boots), fix 1 alone saves ~19 s. | | | |
| 6 | **Agent update off the path.** Agent install took 11.7 s to download Claude 2.1.353. Start the current cached version, and let the daemon download the new one in the background into `versions\` for the next session or boot. Keep `provisioning.updateAgents` as the switch. | `agents/agent-installer.ts`, boot `agentProvision` | **~11 s** on boots with a new Claude release (often daily). It becomes the gate after fix 1. | Low. The owner still gets the update, one session later. |
| 7 | **Unity only when it is used.** Skip the Unity step unless a Unity project is open or an editor is installed. Cache the skills sync by version (skip when unchanged). Stop retrying the Unity Hub download after a 404 until the next release of this tool, or fix the URL. | `toolchains/engines/unity*`, `plan.ts` | 8.3 s of a slot; **~2-4 s** of Developer tools' tail | Low. |
| 8 | **Visual Studio in the background when the project doesn't build at boot.** Its 8.8 s put-back holds a slot, and the agent rarely builds in its first seconds. Move it to `toolchainsLater` (already a background task) and have `Build.bat`/UBT wait on a ready marker. | `toolchains/native/visual-studio.ts`, `plan.ts` | **~3-5 s** of Developer tools (the slot it frees) | Medium: an agent that builds at once must wait correctly. |
| 9 | **Time the pre-guest steps**, then fix the slowest. Print a timestamp per step in `logon.cmd`/`trust.cmd`/`bootstrap.ps1` to `logon-hit.txt`. The paging-file change and the CPU cap are the suspects. | `sandbox/boot/*` | 0-4 s (unknown until measured) | None. |
| 10 | **Cache trimming once a day, at low priority**, not 2 min every boot. Keep a marker with the last full pass; trim the DDC in parts at most once per 24 h. | `toolchains/kept-caches.ts` | 0 s off the boot; **2 min less share I/O at the start of every session** | Low. |
| 11 | **Fewer PowerShell starts.** A PowerShell 5.1 start is ~0.3-1 s of CPU (estimated). Its uses at boot include version reads, shortcuts and the GPU names. Fold them into a long-lived helper, or into Node (`reg.exe`, the file version through a cached map). This overlaps with the 1.38.0 review items P-V1/P-V2. | `sandbox/scripts/*`, callers | 1-3 s of CPU (parallel) | Low. |

Doing 1-4 and 6 together: Ready at about 13:30:12 instead of :37, and the first session at about :14 instead of :45.
That is **~30 s of the 58 s**. Without fix 6, a boot that downloads a Claude update is still held until Agent install
ends (:31.5 here).

## 4. Gaps and how to measure them

1. **PC side: `sandbox claude` to logon.** Not logged in the guest. `LifeRecord` (host) should record launch start,
   the `.wsb` start, the first heartbeat and the first session. `sandbox status` can then show "last start: 52 s (VM
   14 s, boot 36 s, agent 2 s)".
2. **Headroom's start split** (imports, setup, preload): start it once with `python -X importtime` into a scratch log.
3. **Boot without Unreal:** this boot had Visual Studio, Unreal and the engines. A Node or Rust project skips them,
   so Developer tools there is mostly fixes 3 and 4.
4. Only one boot of the current code is in the logs. Re-measure after each fix over 3 boots, and keep the "Ready in"
   and "session started" lines.

## 5. Only after other merges

- **Build disk** (feat/build-disk-*): its `buildDisk` task is in `hooksPreAgent`'s list. The attach is quick (~0.1-0.5 s),
  but recovery and chkdsk inside it are not. The build-disk review (finding P1) moves them off the path; check it with
  fix 1's new order. Its Rust package (`toolchains` after `buildDisk`) adds that attach in front of Developer tools:
  make sure the attach doesn't wait for the 30 s flush helper's first compile.
- **Plan B H1** (session jobs): assigning each process to a job happens at every process start. Measure a session's
  first `npm`/`cargo` start before and after. Boot itself should not change; check the daemon's session-start time
  (2.2) doesn't grow.
- **1.38.0 Git swap:** a one-off boot cost (download and unpack) on machines with an old Git. Its `uname -r` check
  adds one spawn per boot until cached (1.38.0 review, P-G1).
