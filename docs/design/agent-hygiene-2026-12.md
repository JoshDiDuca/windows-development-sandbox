# Plan B: agent hygiene (stray processes, disk truth, agents kept off C:)

Planner: Opus, 2026-12-20. Base: `master` at 1.36.0 (release/next5 merged and deleted while this was written); the
lead's next release branch once the prerequisites in section 4 are in. No product code here.
Inputs read: `LOG-FORENSICS.md` (held-back-2026-12). `FINDINGS.md` did not exist yet when this was written: the
lead cross-checks it against section 2 before the packages start.

Package worktrees go under `C:\Projects\AgentProjects\windows-sandbox\.worktrees\<slug>` (NOT `wsbx-wt`), and are
removed (`git worktree remove`, check the folder is gone) once merged.

---

## 1. Evidence (measured in this sandbox, 2026-12-20, 85 min after boot)

### 1.1 Stray processes

| What | Command | Result |
| --- | --- | --- |
| Who writes `C:\AgentData\logs\reaper.log` | grep over the repo, `C:\AgentData\state\claude`, `Get-ScheduledTask` | **Not this repo, not a scheduled task.** It is `C:\Projects\AgentProjects\gta\tools\reaper\Reap-Orphans.ps1`, run by a 4-hourly supervisor loop (a session-only cron) of the gta project's Claude session (gta memory `agent-model-budget.md`). It kills by name list + "parent gone" + age >= 90 min + a command-line protect regex. Last runs: `2026-12-17 03:41 reaper: 71 candidate(s), 70 ended`, then 0s. |
| Process count | `(Get-Process).Count` | 232 at 85 min uptime (forensics: 73 -> 250 in a day). |
| How agents run here | `Win32_Process` tree | 3 Claude sessions: **1** under the daemon's ptyhost (`ptyhost-*.exe -> claude.exe --continue`), **2** started straight from Windows Terminal tabs (`WindowsTerminal -> powershell -> cmd /c C:\nvm\bin\claude.cmd -> claude.exe`). The ptyhost cleanup (`ProcessTree`, PtyHost.cs:962-1402; `--end-tree`) covers only the first. |
| Orphans right now | parent id gone or reused | 25 orphaned `conhost.exe --headless` (pseudo consoles whose creator died: 8 s CPU in total, 164 MB working set), 3 orphaned `bash.exe` from Claude's Bash tool (`bash -c "source .../shell-snapshots/..."`), one `sleep.exe 200`, one `bash heavy.sh`. All descend from the two Windows-Terminal Claude sessions. |
| Are agent processes in a job | `IsProcessInJob(self, NULL)` + `QueryInformationJobObject(NULL, ExtendedLimit)` from this PowerShell (child of a WT-started claude.exe) | In a job whose only limit is `0x10` (`JOB_OBJECT_LIMIT_AFFINITY`): the boot's CPU-cap job (`set-cpu-cap.ps1`), which everything in the sandbox inherits. It has no kill-on-close, so nothing ends a WT-started agent's leftovers; orphans survive simply because nobody ends them. WT-started agents are also **not** in the agents' job (no governor/backstop for them). |
| **Kill-on-close, measured** | scratchpad script: a new job with only `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (0x2000), a `node.exe` assigned to it (so the job is nested inside the CPU-cap job), node spawns (a) `cmd /c ping` with `detached: true` + `unref()`, (b) `powershell -c Start-Process ping`, (c) `powershell -c Invoke-CimMethod Win32_Process Create ping`; node exits; then `CloseHandle(job)` | Before the close all three pings run, node is gone; (a) and (b) report `IsProcessInJob(our job) = True`, (c) `False` (parent `wmiprvse.exe`). **2 s after the close: (a) and (b) are gone, (c) still runs.** Nesting inside an existing job works. |
| Does WMI escape jobs | the same test, (c) | Child of `wmiprvse.exe`, **in no job**, same logon session (1). Usable on purpose for shared servers; also a way out for agents (section 3). |
| claude-mem worker | `Win32_Process` command lines | Not running in this sandbox now; if it runs it is started by a hook of the first Claude session and would end with that session (H1 docs, section 3). |
| Existing agents' job | PtyHost.cs:1914-1967 | `Local\AgentSandboxAgentsJob`, only `JOB_OBJECT_LIMIT_JOB_MEMORY` (no `BREAKAWAY_OK`, no kill-on-close). ptyhost sessions and (since P2) `sandbox exec` via `JobRun.cs` join it. Agents have run inside it for weeks with no breakaway failures. |

### 1.2 Disk reporting (what agents see)

Mapped folders in this boot (`C:\AgentLaunch\agent.wsb`): `C:\Projects\AgentProjects` <- PC `F:\AgentProjects`,
`C:\AgentData` <- PC `F:\AgentSandbox\users\data\default`, `C:\PcInstalls\unreal\DDC` <- PC `C:\Users\...\DerivedDataCache`,
several game folders under `C:\Mirror\F\SteamLibrary\steamapps\common\...` (F: = `subst F: C:\Mirror\F`).

| Query | `C:\` | `C:\Projects\AgentProjects` | `C:\AgentData` | `F:\SteamLibrary` (parent of mapped folders) |
| --- | --- | --- | --- | --- |
| `GetDiskFreeSpaceExW(path)` | 23.4 / 39.9 GB | **377.4 / 3726 GB** | **377.4 / 3726 GB** | 23.4 / 39.9 |
| Node `fs.statfsSync(path)` | 23.4 / 39.9 | **377.4 / 3726** | **377.4 / 3726** | 23.4 / 39.9 |
| Python `shutil.disk_usage(path)` | 23.4 / 39.9 | **377.4 / 3726** | **377.4 / 3726** | - |
| Git Bash `df -h <path>` | 24G avail of 40G | **378G of 3.7T** | **378G of 3.7T** | 24G of 40G |
| cmd `dir <path>` (last line) | - | **405,188,292,608 bytes free** | - | 25,160,548,352 |
| Git Bash bare `df -h` | `C: 40G 24G` | (row `/` = 378G, labelled `C:/AgentData/tools/git`) | | `F:` not listed |
| `Get-PSDrive` | C: 23.4 free | - | - | **F: 23.4 free** |
| `Win32_LogicalDisk` / `Get-Volume` | C: 23.4 / 39.9 | - | - | **F: 23.4 / 39.9** |
| `fsutil volume diskfree` | - | fails ("A local NTFS volume is required") | - | `F:\` = 23.4 / 39.9 |

Conclusion: **per-path queries are right; drive-letter queries are wrong for mapped folders.** A folder reports its
real (PC) drive only at or below the mapped folder itself; its parent (`F:\SteamLibrary`, `C:\Projects`) reports C:.
Every drive-letter tool (`Get-PSDrive`, `Get-Volume`, `Win32_LogicalDisk`, bare `df`, `fsutil volume diskfree X:`,
Explorer) shows C:'s 40 GB disk, F: included. That is what agents read as "the disk is nearly full".

Where C: goes (two `du -sm` samples 30 min apart, while other agents worked): free 23.4 -> 21.7 GB. `C:\pagefile.sys`
13.3 GB (fixed), `Program Files (x86)` 2.5 -> 2.3 GB, **`Program Files` 0.85 -> 1.8 GB** (an app install by the
perplexity-app agent), **`%LOCALAPPDATA%\Packages` 24 -> 330 MB** (a Store package), **`%TEMP%` 109 -> 653 MB**
(`Temp\pplx` 408 MB, `node-compile-cache` 101 MB, `Temp\claude` 134 MB), `C:\nvm` 0.64 GB, `.local` 312 MB. **Nothing
new on the `C:\` root** (top-level folders: the boot's own plus `C:\Steam`, a mapped folder). So the growth seen here is
installers and temp files, not agents "straying" onto random C: paths; forensics: 26.9 -> 22.0 GB in 75 min on 12-20,
cause not recorded. The H2 watchdog records the growing folders from now on, which is the evidence a stricter fence
would need.

### 1.3 The agent account

| Check | Result |
| --- | --- |
| `whoami /groups` | `BUILTIN\Administrators` enabled, "Group owner"; `Mandatory Label\High Mandatory Level` |
| UAC | `EnableLUA = 0`: no filtered token, every process is a full admin |
| Privileges | SeBackup, SeRestore, SeTakeOwnership present (disabled, enable-able by any admin process) |
| Owner of a new file | `BUILTIN\Administrators` (not the user) |
| NTFS quotas | `Quotas are not enabled on volume "C:"` |
| `C:\` DACL | Authenticated Users: Modify on the root, inheritable create; Administrators/SYSTEM full |

Consequences: **NTFS quotas cannot work** (they are charged to the file owner, which is the Administrators group, and
limits are never applied to it). **ACL denies do apply to admins** (a deny ACE is checked before any allow) but an admin
can remove them (`icacls`, `takeown`) or read past them with backup semantics; nothing inside the guest stops an admin
process that sets out to. Running agents as a standard user would be real enforcement but takes away installers,
winget/choco and Visual Studio: it contradicts "NO limitation on what agents can do" and is rejected.

---

## 2. Decisions

### 2.1 Stray processes: one kernel job per session, killed when the session ends

- Every agent or shell session gets its **own job object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`**, nested inside the
  agents' shared job (assign the suspended process to `Local\AgentSandboxAgentsJob` first, then to the empty session job:
  Windows 8+ makes it a child job, so the governor/backstop still see everything). Only the session's owner holds the
  handle. When it closes the handle, or dies in any way (Task Manager, crash, the tab closed), **the kernel ends every
  process in the job**: orphans, detached processes, `start`/`Start-Process`/Node `detached: true` children (measured,
  1.1). No polling, no name lists, no races with id reuse.
- Two owners:
  - **daemon sessions**: ptyhost holds the job for each program run (closed after the program exits, after the existing
    `ProcessTree.EndAll`). `ProcessTree` and `--end-tree` stay as the fallback when the job cannot be made.
  - **Windows Terminal / any console**: the agent shims in `C:\nvm\bin` (`<agent>.cmd`, and a new extensionless
    `<agent>` shell shim, because Git Bash otherwise finds `C:\AgentData\tools\agents\claude\claude.exe` on PATH
    first: measured with `which -a claude`) start the agent through `JobRun --session`, which also puts it in the
    agents' job (WT-started agents get the governor/backstop too), holds the session job and waits. Closing the tab
    sends CTRL_CLOSE to JobRun, it exits, the job closes, everything goes. JobRun ignores Ctrl+C / Ctrl+Break itself (a
    handler that returns TRUE for those two only; handlers are not inherited, so the agent's own Ctrl+C handling is
    unchanged).
  - Important: closing a job ends **everything** in it, including `ProcessTree`'s "Shared" names (postgres, sccache
    ...). ptyhost's spare-list therefore no longer protects anything once the job closes: shared servers must be
    started outside the job (next point), or they end with the session.
- **Dev servers an agent started die with its session** (lead's decision). Documented. Shared servers that other sessions
  use are kept out of session jobs on purpose: `sbx-db` / boot-started databases are started **outside every job**
  through `JobRun --outside` (WMI `Win32_Process.Create`, measured to be in no job). `sccache`'s server, when a session
  autostarts it, ends with that session and the next compile restarts it (sccache does that on its own); documented.
- The session jobs are listed in `C:\ProgramData\AgentSandboxDaemon\jobs\<key>.json` (written by their owner, deleted on
  close; stale ones removed by H2) so the reaper, the hooks and idle shutdown can find them without enumerating kernel
  objects.

### 2.2 Hung / forgotten processes inside a live session: a reaper with two rules

A long-running C# helper `hygiene.exe` (started by the daemon, outside every job) scans every 60 s, **only processes
inside session jobs of kind `agent`** (shell sessions are the user's: they are only ended at session end).

- *Idle* for one interval: CPU (user+kernel) grew by < 0.3 s and I/O transfer (read+write+other bytes) by < 256 KB.
  `idleMinutes` = minutes since the last interval that was not idle (or since first seen).
- *Orphan*: its parent id is not running, or is running with a start time later than its own (id reused).
- *Always spared*: the session's root (the agent), every process with a TCP socket in LISTEN (IPv4 or IPv6:
  `GetExtendedTcpTable`, `TCP_TABLE_OWNER_PID_LISTENER`), every process owning a visible top-level window
  (`EnumWindows` + `IsWindowVisible`: editors, games, headed browsers), the shared-server names
  (`postgres.exe pg_ctl.exe mysqld.exe mariadbd.exe redis-server.exe mongod.exe sccache.exe sbx-netproxy.exe java.exe`
  when its command line has `DynamoDBLocal`), and the hygiene/hook helpers.
- **Rule 1, stray (ends it):** orphan AND `idleMinutes >= strayProcessMinutes` (default **60**) AND age >= the same.
  An orphan cannot receive input from a parent that is gone; a working build is not idle; a server listens. One line
  per kill in `C:\AgentData\logs\hygiene.log`. Ends only that process (its children are judged on their own; they become
  orphans and their idle clock is already running).
- **Console hosts are never ended by rule 1** (`conhost.exe`, `OpenConsole.exe`): ending one ends every program
  attached to that console, and a console whose client writes to a file or pipe is itself idle, so "orphan + idle" on a
  conhost could end a busy build. The 25 orphaned headless conhosts measured in 1.1 belong to Windows-Terminal Claude
  sessions: from H1 on they are in that session's job and end with it. Rule 1 also skips a process when any of its
  descendants (parent chain in the scan's snapshot, each child started after its parent) is not idle: a working
  descendant means the tree is working.
- **Rule 2, forgotten (tells, never kills):** not the root, not a direct child of the root, not started within 120 s of
  the root (MCP servers and their launchers), not spared, `idleMinutes >= idleProcessNoticeMinutes` (default **120**).
  These are listed per session in the status file; the agent is told through its PostToolUse hook (H3), once per
  process, again after 6 h. "Agents do not realise for days" becomes "the agent is told within 2 h and decides". Killing
  a parent-alive process automatically was rejected: an idle `cargo watch`, `gh run watch` or a REPL the agent drives
  look exactly like a hung one.

### 2.3 Disk truth

- **No new command (a deliberate deviation from the lead's brief):** the owner's rule is no `sbx-*` wrapper commands,
  and the tools agents already have answer correctly when asked per folder (`df -h <folder>`, `dir <folder>`, Node
  `statfs`, Python `disk_usage`: measured, 1.2). What was missing is the knowledge, so the fix is what agents are told.
- Boot guide line (static, "at boot"), for C: and every mapped project root and `C:\AgentData`, with the PC drive letter
  and free space, plus which tools lie. Live numbers at every Claude session start through a **SessionStart hook**
  (additionalContext), so a session started 30 h after boot still gets today's numbers.
- When C: runs low, every running Claude session is told through a **PostToolUse hook** (Bash and PowerShell tools)
  with the fastest-growing folders; daemon terminals also show it through the existing terminal notice
  (`PTYHOST_NOTICE_FILE`).

### 2.4 Keeping agents off C: (as bulletproof as an admin account allows)

What the evidence says (1.2, 1.3): agents run as full admins with no filtered token, so nothing inside the guest can
*force* a program to stay out of a folder; and what actually filled C: in the samples was installers, Store packages
and temp files, which are legitimate. So the plan makes the deterministic parts deterministic, makes growth visible
the moment it happens, and frees only what is safe:

1. **Claude's file tools are refused outside allowed places** (deterministic; hooks run in subagents too and managed
   hooks cannot be switched off by user/project settings: Claude Code hooks docs): a PreToolUse hook on
   `Write|Edit|MultiEdit|NotebookEdit` denies a path outside: every project folder (launch workspace,
   `C:\Projects\<root>\*`, `C:\Workspace\*`, and their subst forms on D:-Z:), `C:\AgentData` (except `secrets\`),
   `%TEMP%` (includes Claude's scratchpad), **the sanctioned local work root `C:\nvm\work`** (below),
   `C:\nvm\cargo-target`, `C:\nvm\msbuild` (Plan A package C), `%USERPROFILE%\.claude` and `CLAUDE_CONFIG_DIR`.
2. **One sanctioned local work root: `C:\nvm\work\<project>`** (`localDir` = `C:\nvm`, `src/guest/runtime/paths.ts:12`,
   already the home of the local cargo targets; wiped on close). It replaces today's guide advice "use a folder on C:\
   outside them" (guide.ts:110) for npm workspaces / `file:` deps / deno, which (1) would otherwise refuse. Build
   outputs are Plan A's business (it moves them to `C:\nvm\...` on purpose): the guide says "your project folder, or
   `C:\nvm\work\<project>` for what cannot live on a mapped folder", never "build inside your project folder".
3. **Disk watchdog** (H2): warns (2.3) below `diskWarnGb` (default 8), names the fastest-growing folders, and below
   `diskCleanGb` (default 4) cleans only the known-safe list in H2.5 (old temp files, crash dumps, download caches
   untouched for 1 h). Build folders are Plan A package C's `BuildTrim` (it deletes old `C:\nvm\cargo-target` /
   `C:\nvm\msbuild` folders below 8 GB free); H2 never deletes them and never touches project or mapped folders.
4. Guide text says where to work and why (40 GB, wiped on close), with live numbers.

**Rejected or deferred, with reasons:**
- NTFS quotas: cannot work (new files are owned by the Administrators group, which quotas never limit; 1.3).
- A standard-user or filtered token: real enforcement, but it takes away installers, winget/choco and Visual Studio,
  against "NO limitation on what agents can do".
- **A deny-ACE "fence" on `C:\` (no new top-level folders): proposal only, not built.** No evidence agents create
  folders there (1.2); the daemon runs as the same user and creates top-level folders at runtime (live folders mapped
  at PC paths such as `C:\Steam\...`, `C:\Workspace\<name>` for projects registered later), so a fence would break the
  sandbox's own features or need an exception path for the daemon; and an admin can remove it. Revisit if the H2 log
  ever shows growth on the root.
- ACLs on the user profile (tools create `~/.gitconfig`, `~/.cargo`, `~/.nuget` ... on first use); parsing Bash
  commands (not reliable).

### 2.5 Settings (all "yours only": not in `LocalOverrides`, a project file cannot change them)

| Setting | Default | Meaning |
| --- | --- | --- |
| `sandbox.endSessionProcesses` | `true` | When a session ends or its terminal is closed, everything it started ends too. |
| `sandbox.strayProcessMinutes` | `60` | Rule 1. `5`-`1440`, or `"off"`. |
| `sandbox.idleProcessNoticeMinutes` | `120` | Rule 2. `30`-`10080`, or `"off"`. |
| `sandbox.diskWarnGb` | `8` | Warn agents when C: has less free. `1`-`100`, or `"off"`. |
| `sandbox.diskCleanGb` | `4` | Clean the known-safe list below this. `1`-`100`, or `"off"`; must be <= `diskWarnGb` (zod refine). |
| `sandbox.keepAgentsInProjects` | `true` | The file-tool hook (2.4.1): Claude's Write/Edit tools only write in allowed places. |

---

## 3. What can still escape (documented in docs/troubleshooting.md by H1)

1. Processes created **outside the agent's process tree on its behalf**: WMI (`Win32_Process.Create`,
   `Invoke-CimMethod`), Task Scheduler (`schtasks`, `Register-ScheduledTask`), services (`sc create`, `New-Service`),
   COM/DCOM out-of-process servers, and anything opened through the shell that the running `explorer.exe` starts
   (`start https://...`, `explorer x`, `Invoke-Item`, file associations), new Windows Terminal tabs (`wt`). Not chased:
   catching them needs process-creation tracing and attribution guesses that could end the user's own programs.
2. Programs that ask to break away (`CREATE_BREAKAWAY_FROM_JOB`) **fail to start** instead of escaping (the jobs do not
   allow breakaway; same as the agents' job today). If one ever matters, it shows up as "Access is denied" from
   CreateProcess.
3. Shared servers started with `sbx-db` and at boot: outside on purpose (they serve every session).
4. Processes `sandbox exec` runs: in the agents' job, not a session job; they end on exec's own timeout (P2).
5. Closing a **viewer** of a daemon session (`sandbox attach`, the menu's terminal) does not end the session (by design:
   it can be reopened); the session and its job end when the agent exits or the session is closed.
6. Writes to C: that do not go through Claude's file tools (a shell command, a build, an installer, another agent
   such as Codex) are not refused: they are seen by the watchdog (named in the warning) and cleaned only if they are
   on the safe list. Agents run as full administrators (1.3); nothing inside the guest can force them.
7. Whether a PreToolUse `deny` still applies under `--dangerously-skip-permissions` / bypassPermissions is not
   documented (Claude Code docs say permission *deny rules* do); H3's acceptance verifies it live and, if a deny is
   ignored there, uses exit code 2 + stderr (documented to block) instead.

---

## 4. Work packages

Order: **H1 first** (it carries all settings plumbing), then **H2**, then **H3** (H3 reads H2's status file and both
add a line to `csc.ts`; run H3 in parallel with H2 only if the lead accepts a one-line `csc.ts` rebase and H3 codes
against the status schema in `src/shared/hygiene/status.ts` exactly as written here). One Sonnet agent each. Each package: worktree under `windows-sandbox\.worktrees\`, `npm run build`,
`npm test` printing `ALL TESTS PASSED` (rerun a flaky live suite once), `npm run lint`, `npm run format:check`, bump
the patch `version` in `package.json` as the last commit (the lead settles one release number at merge), remove the
worktree after merge. Tests only for the critical/tricky parts listed (owner's test policy): no tests for text, plumbing
or settings.

Merge prerequisites:
- **All:** `fix/agent-defaults` merged (it edits `src/guest/setup/managed-policy.ts` and `src/shared/apps/agent-addons.ts`
  for the attribution setting; H3 edits both after it).
- **H1:** Plan A package B (`perf/parity-cpu-jobs`) merged: it owns `src/core/schema/sandbox.ts`, `defaults.ts`,
  `config.example.json`, `session-file.ts` and `sessions.ts memoryEnv`; H1 adds to the same files after it. Plan A
  package A merged if it changes `MemGov.cs`'s job handling (H1 does not edit MemGov.cs, but the agents' job must keep
  its name and its memory limit). agent-accounts merged (it owns `src/guest/boot/boot.ts` and `src/selftest/index.ts`;
  H1 edits one place in boot.ts). Then rebase over web-users W1/W2 if they touched the config files (additive hunks).
- **H2:** H1 merged; Plan A package C merged (its `daemon/build-trim.ts` is the build-folder cleaner H2 relies on, and it
  adds one line to `daemon.ts`; H2 adds one line to `entries/daemon.ts`); Plan A package D merged (one task line each
  in `graph.ts`/`boot.ts`; H2 adds none now that the fence is a proposal); clipboard-fix merged (`csc.ts` SOURCES).
- **H3:** H2 merged (status file, `csc.ts`).

### H1 `fix/hygiene-session-jobs` — session jobs, shims, shared servers outside, all settings (about 6 h)

**Files owned:** `sandbox/csharp/PtyHost.cs` (new `SessionJob` class + the call sites below only),
`sandbox/csharp/JobRun.cs`, `src/guest/sessions/pty-host.ts`, `src/guest/daemon/sessions.ts` (only `launchPtyHost`'s
env), `src/guest/agents/agent-files.ts` (`shimText` and `AgentShim`), `src/guest/boot/boot.ts` (only the shim writer
near :144), new `src/guest/hygiene/outside.ts`, `src/guest/databases/server.ts`, `src/guest/databases/postgres.ts`
(pg_ctl start only), `src/guest/databases/dynamodb.ts` (the spawn at :91 only), `src/core/schema/sandbox.ts`,
`src/core/config/defaults.ts`, `src/core/schema/config.ts` (the sandbox defaults block at :176 if it mirrors DEFAULTS),
`config.example.json`, `src/core/types.ts` (session info), the session zod schema that validates `agentBackstop`
(grep `agentBackstop` under `src/shared/channel` / `src/core/schema`), `src/host/launch/session-file.ts`,
`src/host/launch/generate.ts` (only if it copies sandbox settings into the session like `pressureResponse` at :189),
`schemas/*.json` (generated), `docs/configuration.md` (the sandbox table), `docs/troubleshooting.md` (new section),
tests `src/selftest/live-terminal.test.ts`, `src/selftest/agent-paths.test.ts`, `src/selftest/agent-settings.test.ts`
(string expectations only).

1. **Settings** (2.5): zod in `core/schema/sandbox.ts` next to `pressureResponse` (same style: `.describe()` text from
   the table, "Yours only: a project file cannot change it."), `DEFAULTS`, `config.example.json` (same order, after
   `pressureResponse`), docs table rows. Session info gets one field:
   `hygiene?: { endSessionProcesses: boolean; strayMinutes: number | null; noticeMinutes: number | null; diskWarnGb: number | null; diskCleanGb: number | null; keepInProjects: boolean }`
   (`"off"` -> `null`), set in `session-file.ts` beside `agentBackstop`. Guest code reads `session.hygiene ?? <the DEFAULTS values>`
   (old launch folders).
2. **`SessionJob` in PtyHost.cs** (C# 5, Allman, `NativeMethods` nested, `SetLastError = true`, handles closed in
   `finally`):
   - Name: when `PTYHOST_JOB_NAME` is a test name (`Local\AgentSandboxAgentsJobTest...`, the existing rule) use
     `<that>-Session-<id>`, else `Local\AgentSandboxSession-<id>`; `<id>` = `PTYHOST_SESSION_ID` (only
     `[A-Za-z0-9_-]{1,64}`, else a random 12-hex).
   - Off when `PTYHOST_END_PROCESSES` is `"0"`.
   - `Native.Spawn`: always `CREATE_SUSPENDED`. After `AssignProcessToJobObject(agentJob, ...)` (unchanged), create the
     session job (`CreateJobObjectW(IntPtr.Zero, name)`), set `JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags =
     JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000)` with `SetInformationJobObject(..., 9, ...)`, then
     `AssignProcessToJobObject(sessionJob, pi.hProcess)`, then `ResumeThread`. Any failure: one log line
     `session job: <step> failed (<error>); what the program starts is ended by the process tree instead`, close the
     job handle, carry on (ProcessTree still works). Never pass the handle to the child (`bInheritHandles` stays false).
   - Marker: `<PTYHOST_JOBS_DIR or %ProgramData%\AgentSandboxDaemon\jobs>\<id>.json`, written aside + `MoveFileExW`
     like `ProcessTree.Record`:
     `{"job":"<name>","kind":"<PTYHOST_SESSION_KIND: agent|shell>","session":"<id>","owner":{"pid":<ptyhost>,"start":"<FILETIME>"},"root":{"pid":<program>,"start":"<FILETIME>"}}`.
   - `PseudoConsole` owns the `SessionJob`; `WaitForExit` after `tree.EndAll()` calls `job.Close()` (deletes the
     marker, then `CloseHandle`: the kernel ends the rest) and logs `session job closed` . `Dispose` closes it too.
     A restart (account switch) gets a new job per program run (same name: the old one is closed first).
3. **pty-host.ts `startPtyHost`**: env adds `PTYHOST_SESSION_ID: o.id`, `PTYHOST_SESSION_KIND: o.kind` (new
   `kind: 'agent' | 'shell'` in `PtyHostOptions`, from `req.shell ? 'shell' : 'agent'` in sessions.ts),
   `PTYHOST_END_PROCESSES: session.hygiene?.endSessionProcesses === false ? '0' : '1'`. Fix the doc comment on
   `startPtyHost` to: "Starts ptyhost detached, so closing a terminal tab never kills the agent; when the agent exits,
   ptyhost closes the session's job and everything it started ends."
4. **JobRun.cs** new modes (keep `--in-job` and plain run unchanged):
   - `JobRun --session <command line>`: as plain run (which already puts the child in the agents' job: WT-started
     agents get the governor and backstop from now on), plus a session job exactly as in 2 (name
     `Local\AgentSandboxSession-t<own pid>-<own start FILETIME>`; the test rule for `PTYHOST_JOB_NAME` as in 2; kind
     `agent`; marker in the same folder, `owner` = JobRun, `root` = the child). Before creating the child:
     `SetConsoleCtrlHandler(handler, true)` with a handler (kept in a static field) that returns `true` for
     `CTRL_C_EVENT (0)` and `CTRL_BREAK_EVENT (1)` and `false` for anything else. After the child exits: delete the
     marker, close the job (the kernel ends what is left), return the child's exit code. `PTYHOST_END_PROCESSES=0` in
     the environment: plain run.
   - `JobRun --outside <log file> <command line>`: starts the command **outside every job** with WMI:
     `new ManagementClass("Win32_Process")`, `InvokeMethod("Create", ...)` with `CommandLine = "\"" + cmd.exe + "\" /d /s /c \"" + commandLine + " >> \"" + logFile + "\" 2>&1\""`,
     `CurrentDirectory` = `Environment.CurrentDirectory`, and a `Win32_ProcessStartup` instance with
     `ShowWindow = 0` and `EnvironmentVariables` = this process's environment as `NAME=VALUE` strings (WMI otherwise
     gives the child WmiPrvSE's environment). Prints the pid, exit 0; `ReturnValue != 0` or an exception: one stderr
     line `jobrun: could not start it outside the session (<reason>)`, exit 1. (`System.Management.dll` is in csc's
     default references.)
5. **Shims** (`agent-files.ts`): `AgentShim` gets `jobrun?: string` (absolute path). In `shimText`, when set, the
   `:run` part becomes (opencode keeps its `set "XDG_DATA_HOME=..."` before the program, in both branches):
   ```
   :run
   if not exist "<jobrun>" goto direct
   endlocal & "<jobrun>" --session "%SBX_REAL%" <flags> %*
   exit /b %errorlevel%
   :direct
   endlocal & "%SBX_REAL%" <flags> %*
   ```
   No parentheses blocks (`%*` with `)` would break them). `boot.ts` near :144: `const jobrun = await
   ensureCompiledAsync('jobrun').catch(() => null)` once before the loop, passed into each shim when
   `session.hygiene?.endSessionProcesses !== false`. The `update` path stays unwrapped.
   **Git Bash shim:** Git Bash does not run `.cmd` files by bare name, so `claude` there resolves to
   `C:\AgentData\tools\agents\claude\claude.exe` (measured: `which -a claude`). Next to each `<command>.cmd` write an
   extensionless `<command>` (LF line endings) from a new pure `shellShimText(shim, jobrun)`:
   `#!/bin/sh` / `exec "$(cygpath -u '<jobrun>')" --session "<target, Windows form>" <flags> "$@"` when jobrun is set
   and exists (`[ -x ... ]`), else `exec "$(cygpath -u '<target>')" <flags> "$@"`. Install-on-first-use and the update
   word stay in the `.cmd` (the sh shim calls `cmd //c <command>.cmd "$@"` when the target does not exist yet).
   `C:\nvm\bin` comes before the agents' folders on PATH (measured), so Git Bash finds the sh shim first.
   (`src/host/health/install-state.ts` checks the HOST install's shims, not these: leave it alone.)
6. **Shared servers outside** (`src/guest/hygiene/outside.ts`): `export async function startOutside(exe: string, args:
   readonly string[], logFile: string, cwd: string): Promise<boolean>`: when `isWin`, compile `jobrun`
   (`ensureCompiledAsync`), run `jobrun --outside <logFile> <quoted exe + args>` with `execResultAsync` (timeout 30 s,
   `cwd`), return true on exit 0. Otherwise or on failure: `warn('<exe name>: started inside this session; it ends
   when the session ends')` and return false (caller falls back to today's spawn). Use it in `server.ts startServer`
   (replace the `spawn(... detached ...)` when it returns true), `postgres.ts` (`pg_ctl start` with the same args;
   then `waitForPort(plan.port, 60)` with the existing error text), `dynamodb.ts:91`. Boot-started servers go the same
   way (harmless: the boot is in no session job).
7. **Docs**: `docs/troubleshooting.md` new section "Programs an agent leaves running": what ends when (session end,
   terminal tab closed, viewer closed does not), that dev servers end with their session, that `sbx-db` databases keep
   running, the list of section 3, and the two reaper rules (pointing at H2's log). `docs/configuration.md` rows.

**Tests (critical only):**
- `live-terminal.test.ts`, new case "a closed session ends a detached grandchild": run ptyhost with a test job name
  (`PTYHOST_JOB_NAME = Local\AgentSandboxAgentsJobTest<random>`, `PTYHOST_JOBS_DIR` = a temp folder,
  `PTYHOST_SESSION_ID` = random) and the program `node -e "require('child_process').spawn(process.env.ComSpec, ['/c',
  'ping -n 600 127.0.0.1 >nul'], { detached: true, stdio: 'ignore' }).unref(); setTimeout(() => {}, 2000)"`: wait
  until a `PING.EXE` whose ancestor chain started from it exists (record its pid + start time), let the program exit,
  then assert within 10 s that the ping is gone and the marker file is deleted. Same case through `JobRun --session`
  (spawned directly, closed by killing JobRun with `taskkill /F /PID` to prove the close-by-kill path).
- `JobRun --outside`: start `ping -n 30 127.0.0.1` from inside a test session job; assert the new pid is not in that
  job (`JobRun --in-job` style check via a tiny `IsProcessInJob` call, or `--in-job` run through `--outside` writing to
  the log) and end it.
- `agent-paths.test.ts` / `agent-settings.test.ts`: update the string expectations for the new `:run` block; one check
  that a shim without `jobrun` is byte-for-byte today's text.

**Acceptance:** the tests above; in this sandbox, after merge to a launch: open a Windows Terminal tab, run `claude`,
have it run `cmd /c start /b ping -n 999 127.0.0.1` and `powershell -c "Start-Process ping -ArgumentList '-n','999','127.0.0.1'"`,
close the tab: both pings are gone within 2 s (`tasklist /fi "imagename eq PING.EXE"`). Ctrl+C inside that Claude
behaves exactly as before. `sbx-db start postgres` from an agent session, then exit the agent: postgres still listens.
`ptyhost-<id>.log` shows `session job closed`.

**Pitfalls:** the session job must be created and assigned while the child is suspended; assign to the agents' job
FIRST (a process cannot be put in a parent job after it is in a child). Do not set `BREAKAWAY_OK` or
`SILENT_BREAKAWAY_OK` anywhere. Closing the job ends EVERYTHING still in it, `ProcessTree`'s "Shared" names included:
keep `EndAll` before the close (it logs what it ended, by name), and make sure every shared server goes through
`startOutside` (item 6), or it dies with the session. `KILL_ON_JOB_CLOSE` fires on the LAST handle: nothing
else may keep one open (H2 opens jobs only for milliseconds). C# 5: no `?.`, no interpolation. JobRun `--session`
keeps `STARTF_USESTDHANDLES` + inherit (a piped `claude -p` must keep its pipe). PowerShell trap when trying this by
hand: `$x.Basic.Flags = 0x2000` on a struct sets a copy (the limit silently stays 0); in C# assign the nested struct
field directly, and read the limit back with `QueryInformationJobObject` in the test.

### H2 `fix/hygiene-watch` — reaper, disk watchdog, safe cleanup (about 6 h)

**Files owned:** new `sandbox/csharp/Hygiene.cs` (+ `HygieneDisk.cs` if it grows past ~900 lines),
`src/guest/runtime/csc.ts` (one `SOURCES` line: `hygiene: ['Hygiene.cs', ...]`), new `src/guest/hygiene/service.ts`,
new `src/shared/hygiene/status.ts` + `index.ts` barrel (zod schema of the status file and a bounded reader; in
`shared/` so host tests and guest code may both import it without touching the guest import allow-list),
`src/guest/entries/daemon.ts` (one `safelyAsync('hygiene', startHygiene)` line), `src/guest/daemon/sessions.ts` (only
the `IdleShutdown` busy callback), new test `src/selftest/hygiene.test.ts` + its line in `src/selftest/index.ts`,
`docs/troubleshooting.md` (append to H1's section: the log, the rules, the clean list).

Item 6 below (the C:\ fence) is **not built** (section 2.4); it is kept here only as the spec if the owner asks for it
later. Leave `fence` out of the config and status files.

1. **service.ts** `export async function startHygiene(): Promise<void>`: writes
   `C:\ProgramData\AgentSandboxDaemon\hygiene\config.json` (`{ jobsDir, statusFile, logFile: C:\AgentData\logs\hygiene.log,
   noticeFile: run.noticeFile, strayMinutes, noticeMinutes, diskWarnGb, diskCleanGb, scanSeconds: 60 }` from
   `session.hygiene` with DEFAULTS fallback), compiles
   `hygiene` (`ensureCompiledAsync`), spawns `hygiene.exe --config <file>` detached, `windowsHide`, stdio ignore, and
   restarts it (at most 5 times an hour, `warn` each time) when it exits. Single instance: Hygiene.cs takes the named
   mutex `Local\AgentSandboxHygiene` and exits 0 if held. `--once` runs one scan and exits (tests).
2. **Scan (Hygiene.cs)**, every `scanSeconds`, at `BELOW_NORMAL_PRIORITY_CLASS`:
   - Read every marker in `jobsDir`; `OpenJobObjectW(JOB_OBJECT_QUERY)` by its `job` name; fails -> delete the marker
     (stale). Get members with `QueryInformationJobObject(JobObjectBasicProcessIdList = 3)` (grow the buffer when
     `NumberOfAssignedProcesses > NumberOfProcessIdsInList`); close the handle at once (never keep one: H1's
     kill-on-close needs to be the last handle).
   - One `CreateToolhelp32Snapshot` per scan for parents; per member: start time (`GetProcessTimes`), CPU, I/O
     (`GetProcessIoCounters`), command line (only when it is a candidate: `NtQueryInformationProcess` class 60
     `ProcessCommandLineInformation`, or WMI per pid; cut to 200 chars, control characters removed). Keyed by pid +
     start time, so a reused id starts fresh.
   - Rules exactly as 2.2. Rule 1: `TerminateProcess(..., 1)`, log
     `2026-12-20 14:05 ended stray python.exe (pid 1234, session <id>, idle 64 min, parent gone): python -I scripts/extract.py`.
     Only processes listed in a marker whose `kind` is `agent`. Never a process that is not a member of a listed job.
   - Rule 2: entries for the status file.
3. **Status file** `C:\ProgramData\AgentSandboxDaemon\hygiene\status.json` (written aside + moved; H3 codes against
   exactly this; `status.ts` holds the zod schema):
   ```json
   { "updatedAt": "2026-12-20T14:05:00Z",
     "disk": { "freeGb": 6.1, "totalGb": 39.9, "level": "ok|warn|low", "since": "...",
               "growing": [ { "path": "C:\\nvm\\cargo-target\\game-1a2b", "sizeGb": 11.0, "grewGb": 3.2, "minutes": 10 } ],
               "largest": [ { "path": "...", "sizeGb": 11.0 } ],
               "cleaned": [ { "path": "...", "gb": 1.2, "at": "..." } ] },
     "sessions": [ { "job": "Local\\AgentSandboxSession-x", "session": "x", "kind": "agent",
                     "idle": [ { "pid": 1234, "start": "133...", "name": "python.exe", "minutes": 130, "command": "..." } ] } ] }
   ```
4. **Disk watch**: free/total of `C:\` with `GetDiskFreeSpaceExW` every scan; level ok >= `diskWarnGb` > warn >=
   `diskCleanGb` > low. On entering warn or low, and every 10 min while there, a size sample (below):
   `growing` = top 3 by growth since the previous sample (>= 0.2 GB), `largest` = top 3. One log line on each level
   change (`C: has 6.1 GB free (warn below 8 GB); growing: ...`) and one line written to `noticeFile`
   (`C: has 6.1 GB free: the fastest-growing folder is C:\nvm\cargo-target\game-1a2b (+3.2 GB in 10 min).`; the daemon
   terminals print it). In ok state, a sample every 30 min (so growth is known when warn starts).
   - Sample: size of each depth-1 child of: `C:\` (skip `Windows`, `Program Files`, `Program Files (x86)`,
     `ProgramData`, `Users`, `$Recycle.Bin`, `System Volume Information`, `Recovery`, `pagefile.sys`, `swapfile.sys`,
     `hiberfil.sys`), `C:\nvm`, `C:\nvm\cargo-target`, `%USERPROFILE%` (skip `AppData`), `%LOCALAPPDATA%`,
     `%APPDATA%`, `%TEMP%`, `C:\ProgramData`. **Skip any folder that is a reparse point or whose
     `GetDiskFreeSpaceExW` total differs from C:'s** (that is a mapped folder: measured 3726 GB vs 39.9 GB). Walk with
     `FindFirstFileExW` (`FindExInfoBasic`, `FIND_FIRST_EX_LARGE_FETCH`), never into reparse points, a 20 s budget per
     sample (unfinished folders are reported with what was counted, `"partial": true` not needed in the status).
5. **Clean** (only at `low`, at most every 10 min, each item logged `cleaned <path> (<GB>, untouched <h> h)`), all
   non-recursive into reparse points, a failure to delete skips that item:
   - `%TEMP%` and `C:\Windows\Temp`: each top-level entry whose newest write time in its tree is older than 12 h,
     except `%TEMP%\claude` and `%TEMP%\agent-sandbox` (the compiled helpers).
   - `%LOCALAPPDATA%\CrashDumps\*`, `C:\ProgramData\Microsoft\Windows\WER\ReportArchive\*` and `\ReportQueue\*` older
     than 1 h.
   - Download caches untouched (newest write) for 1 h, the whole folder: `%LOCALAPPDATA%\pip\cache`,
     `%LOCALAPPDATA%\NuGet\v3-cache`, `%LOCALAPPDATA%\Yarn\Cache`, `%LOCALAPPDATA%\npm-cache`,
     `%LOCALAPPDATA%\Microsoft\Windows\INetCache`. Never `~\.nuget\packages`, `~\.cargo`, `~\.rustup`,
     `C:\nvm\cargo-target`, `C:\nvm\msbuild` (Plan A's BuildTrim owns those), `C:\nvm\work`, `node_modules`, anything
     under a project or mapped folder. Before deleting any entry, check `GetDiskFreeSpaceExW` of it reports C:'s total
     (a mapped folder never qualifies) and that it is not a reparse point.
6. **(Not built; spec kept for later.) C:\ fence**: only when `fence` is true AND `fenceFlag` exists. Read
   `C:\`'s DACL (`GetFileSecurityW`, `DACL_SECURITY_INFORMATION`), and when it lacks a non-inherited
   `ACCESS_DENIED_ACE` for the current user's SID with mask `0x6`, build a new DACL with that ACE first (keep every
   other ACE in order, keep the control flags) and write it with **`SetFileSecurityW`** (the low-level call: it does
   NOT walk the tree; `SetNamedSecurityInfo`/.NET `SetAccessControl`/`Set-Acl`/`icacls` re-propagate over the whole
   drive, minutes; see CLAUDE.md gotcha and `native/csharp/FolderSecurity.cs` for the approach). First time:
   `fence on`; later: `fence restored (someone removed it)`. Fence off (setting false) and the ACE is there: remove it
   the same way. The fence root comes from the config (tests use a temp folder).
   - Boot task in `graph.ts`: `{ id: 'fence', stage: 3, title: 'Keeping new folders off C:\\', after: ['session',
     'toolchainsLater'], critical: false, background: true, writes: [], reads: [] }`; in `boot.ts`: create
     `C:\Workspace` if it does not exist (the one top-level folder the daemon may need later; grep
     `src/guest` for other `C:\\<Name>` folders created after boot and pre-create each), then write the flag file.
7. **Idle shutdown** (`sessions.ts`): the busy callback also returns true when `status.ts`'s reader finds a status
   file younger than 3 min listing a `kind: agent` session whose job is not one of the daemon's own (an agent in a
   Windows Terminal tab keeps a headless sandbox up). Reading is async-safe: a small file on local disk, read at most
   once a minute (cache).

**Tests (critical only), `hygiene.test.ts` (live, Windows only):** with a temp `jobsDir`, a test job made by the test
(through `JobRun --session` on a node program that spawns three detached grandchildren: `ping -n 600` [idle orphan],
`node -e "require('net').createServer().listen(0)"` [listener], `node -e "for(;;){}"` [busy orphan]) and `strayMinutes
= 0`: `hygiene --once --config <temp>` twice 65 s apart (or a hidden `--interval-seconds 2` test knob) ends the ping
only; the listener and the busy loop survive; a `ping` started by the test itself outside any job survives. Add a
fourth grandchild: `cmd /c "ping -n 600 127.0.0.1 > %TEMP%\x.txt"` started detached so its `conhost.exe` is an idle
orphan: the conhost survives (console hosts are never rule-1 candidates). No unit tests for the disk sampler or text.

**Acceptance:** this sandbox after a launch with H1+H2: `hygiene.log` exists and logs nothing for a normal agent
session that builds for an hour (a long `cargo build` / `npm test` is never ended). `fsutil file createnew %TEMP%\fill.bin
<bytes to leave 7 GB free>`: within 60 s status `warn`, `growing` names `%TEMP%` (or the file's folder), the notice line
appears in a daemon terminal; fill to 3.5 GB free: a `%TEMP%` folder whose files were back-dated
(`Get-ChildItem x -Recurse | % { $_.LastWriteTime = (Get-Date).AddHours(-13) }`) is cleaned and logged, a fresh one is
not, nothing under `C:\Projects` or `C:\AgentData` changes; delete the fill file. Process count after a day of normal use stays near the boot count (forensics: 73 -> 250
before).

**Pitfalls:** never hold a job handle between scans. Never treat "not in a job" as a candidate. A process may exit
between listing and terminating: every Win32 failure skips that process. `TerminateProcess` on a pid only after
re-checking its start time. The status file is read by a hook on every tool call: write it atomically (aside + move),
keep it small (cap `idle` at 20 entries per session). The daemon must not wait on Hygiene: spawn only.

### H3 `fix/hygiene-agent-guide` — what agents are told, and the file-tool fence (about 5 h)

**Files owned:** new `sandbox/csharp/AgentNotice.cs`, `src/guest/runtime/csc.ts` (one `SOURCES` line: `agentnotice:
['AgentNotice.cs']`), `src/shared/apps/agent-addons.ts` (`claudeManagedSettings` hooks),
`src/guest/setup/managed-policy.ts` (passes the hook exe), `src/guest/boot/guide-lines.ts` (new `diskLines`),
`src/guest/boot/guide.ts` (calls it; rewrites the "use a folder on C:\ outside them" text at :110 to
"`C:\nvm\work\<project>` (local disk, wiped on close)"), new `src/guest/hygiene/locations.ts` (writes the locations
file), new `src/selftest/agent-notice.test.ts` + its line in `src/selftest/index.ts`, `docs/troubleshooting.md` (one
paragraph "Disk space numbers" after H2's text).

**Hook facts this package relies on** (Claude Code hooks docs, https://code.claude.com/docs/en/hooks, checked
2026-12-20 through the claude-code-guide agent): managed-settings hooks merge with user/project hooks and run in
subagents too (input carries `agent_id`); `SessionStart` (`source` startup/resume/clear/compact/fork) and
`PostToolUse` take `hookSpecificOutput.additionalContext`; PreToolUse deny is
`hookSpecificOutput.permissionDecision: "deny"` + `permissionDecisionReason`, and exit code 2 + stderr also blocks;
stdin has `session_id`, `cwd`, `tool_name`, `tool_input.file_path` (Write/Edit); default timeout 600 s; on Windows a
shell-form `command` runs in Git Bash, so write the exe path with forward slashes in double quotes exactly like
`rtkHookCommand` (agent-addons.ts:26). **Not documented:** whether a PreToolUse deny holds under
bypassPermissions (verify live, acceptance item), `MultiEdit`, NotebookEdit's field name (keep both in the matcher and
read `file_path` then `notebook_path`; unknown names in a matcher are harmless). A `SubagentStart` event exists: add
the same `session-start` text there too (`hookEventName: "SubagentStart"`), so subagents get the disk numbers.

1. **Locations file** (`locations.ts`, called by the `managedSettings` boot task before the settings are written):
   `C:\ProgramData\AgentSandboxDaemon\hygiene\locations.json`:
   `{ "locations": [ { "guest": "C:\\", "label": "this sandbox's own disk, wiped on close" },
   { "guest": "C:\\Projects\\AgentProjects", "label": "PC F:" }, { "guest": "C:\\AgentData", "label": "PC F:" } ],
   "allowed": [ ...2.4.1 roots, absolute, plus each subst letter mapped to its target... ], "subst": [ {"letter":"F","target":"C:\\Mirror\\F"} ] }`.
   Labels: `PC <drive>` from the host path of each mapped root (`session.mappedProjects[].host`, the launch
   workspace's `session.workspaceHost`, the data folder's host path where the session has it — grep the session info
   for it; omit the label when unknown).
2. **AgentNotice.cs** (C# 5; JSON with `System.Web.Script.Serialization.JavaScriptSerializer`, in csc's default
   references), modes by first argument; reads the hook's JSON from stdin (cap 1 MB); prints the hook JSON or nothing;
   always exit 0 and never print anything on an internal error (a broken hook must never block the agent).
   - `session-start`: live free/total per location (`GetDiskFreeSpaceExW`) ->
     `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"<text>"}}` with text:
     `Disk space now: C: (this sandbox's own disk, wiped on close) 23.4 GB free of 39.9 GB · C:\Projects\AgentProjects (PC F:) 377 GB free · C:\AgentData (PC F:) 377 GB free. Bare df, Get-PSDrive, Get-Volume and fsutil show C:'s numbers for every drive letter; for a folder's real space run df -h <folder> (Git Bash) or dir <folder> (cmd).`
   - `post-tool`: reads `status.json` (H2's shape; missing or older than 5 min -> nothing). Finds its own session:
     the first `sessions[]` entry whose job contains this process (`OpenJobObjectW(JOB_OBJECT_QUERY)` +
     `IsProcessInJob(GetCurrentProcess(), ...)`, handle closed at once). Builds up to two messages:
     - disk `warn`/`low`: `C: (the sandbox's 40 GB disk, wiped on close) has 6.1 GB free. Growing fastest: C:\nvm\cargo-target\game-1a2b (+3.2 GB in 10 min, 11 GB now). Delete what you no longer need there; keep your work in your project folder.`
       (+ ` The sandbox cleaned old temp files and download caches.` when `cleaned` has entries since the last time).
       Shown at most every 10 min per Claude session.
     - own session's `idle`: `Programs started in this session have done nothing for 2 h or more: pid 1234 python.exe (2 h 10 min) python -I scripts/extract.py; ... End the ones you no longer need: taskkill /PID <pid> /T /F.`
       Each pid+start shown once, again after 6 h.
     Seen-state per Claude `session_id` (from stdin; `[A-Za-z0-9-]{1,64}` else no state) in
     `C:\ProgramData\AgentSandboxDaemon\hygiene\seen\<session_id>.txt`. Output:
     `{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"[sandbox] <messages joined by a space>"}}`.
   - `pre-file`: `tool_input.file_path` (or `notebook_path`); resolve relative to `cwd` from stdin; map a subst
     letter to its target; normalise (`Path.GetFullPath`, case-insensitive compare, separator-terminated prefix match
     so `C:\Projects\AgentProjectsX` is not inside `C:\Projects\AgentProjects`). Allowed -> print nothing. Otherwise:
     `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"<path> is outside your project folder, on C: (the sandbox's own 40 GB disk, lost when it closes). Write inside your project folder (<launch workspace>), C:\\nvm\\work\\<project> for what cannot live on a mapped folder, or %TEMP%."}}`.
     Paths that are not on a local drive letter (UNC) are allowed (not this hook's business). If the live check shows
     the JSON deny is ignored under bypassPermissions, switch this mode to: reason on stderr, exit 2.
3. **Managed settings**: `claudeManagedSettings(deny, rtkExe, headroomUrl, notice: string | null)`. When `notice`
   is set (`<exe>` with forward slashes, as `rtkHookCommand` does): `hooks.SessionStart = [{ hooks: [{ type:
   'command', command: '"<exe>" session-start' }] }]`, `hooks.SubagentStart` the same with `subagent-start`,
   `hooks.PostToolUse = [{ matcher: 'Bash|PowerShell', hooks: [{ type: 'command', command: '"<exe>" post-tool' }] }]`,
   and, when `session.hygiene.keepInProjects !== false`, append to `hooks.PreToolUse` (after rtk's Bash entry)
   `{ matcher: 'Write|Edit|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: '"<exe>" pre-file' }] }`.
   `managed-policy.ts` compiles `agentnotice` (`ensureCompiledAsync`; failure -> `notice = null`, one `warn`) before
   writing. Keep `fix/agent-defaults`' attribution change intact (rebase over it).
4. **Guide** (`guide-lines.ts`, pure): `export function diskLines(locations: readonly { guest: string; label: string;
   freeGb: number | null }[], keepInProjects: boolean): string[]`, called in `sandboxGuide` right after `mirrorLine()`
   with free space from `freeBytesAt`. Text (one line, numbers at boot):
   `- Disk: C: is this sandbox's own 40 GB disk (23.4 GB free at boot), wiped on close. Mapped folders live on the PC's disks: C:\Projects\AgentProjects (PC F:, 377 GB free), C:\AgentData (PC F:, 377 GB free). Bare df, Get-PSDrive, Get-Volume and fsutil show C:'s numbers for every drive letter (F: too); ask per folder: df -h <folder>.`
   plus, when `keepAgentsInProjects` is on:
   `- Claude's file tools write only in project folders, C:\AgentData, %TEMP% and C:\nvm\work\<project> (local disk, wiped on close: for what cannot live on a mapped folder). Install tools into C:\AgentData\tools (kept).`
   The Codex/Gemini files get the same block (writeGuides already copies it); they have no hooks, so the guide and the
   terminal notice are what they get.

**Tests (critical only):** `pre-file` decisions through the compiled exe with stdin JSON: inside the workspace ->
allowed; `C:\foo\x.txt` -> deny; `%TEMP%\x` -> allowed; `C:\Projects\AgentProjectsX\a` -> deny; a subst path onto an
allowed root -> allowed; a relative path with `cwd` in the workspace -> allowed; garbage stdin -> no output, exit 0.
`post-tool` with a hand-made status file: shows the disk text once, not again within 10 min (fake clock via a test
env `AGENTNOTICE_NOW`). No snapshot test for the guide text (look at the rendered CLAUDE.md instead).

**Acceptance:** in a launch with H1-H3: a new Claude session's first answer to "how much disk space is there" quotes
the live SessionStart numbers and the right PC drive; asking Claude to "write C:\notes.txt" gets the deny reason and it
writes into the project instead — **checked in a session started with `--dangerously-skip-permissions`** (the owner's
normal mode) and in a subagent of it; with the H2 fill test, the next Bash call returns the `[sandbox] C: ...` context;
a `ping -n 99999` left idle in a background task for 2 h is reported once. `C:\Program Files\ClaudeCode\managed-settings.json`
holds the three hook entries next to rtk's; each hook call takes under 100 ms (`Measure-Command`).

**Pitfalls:** hooks run on every tool call in every agent and subagent: no Node, no PowerShell, no network, no walking
folders in AgentNotice; read two small files at most. Never print anything but the one JSON object. The status file
may be mid-replace: a parse failure means "nothing to say". Windows paths in `tool_input` use backslashes even under
Git Bash; a `/c/...` form may still appear: map `/<letter>/` to `<letter>:\` before comparing.

---

## 5. Owner must check on the PC

1. Closing a Windows Terminal tab that runs `claude` (or codex ...) now ends everything it started, **dev servers
   included**. To keep a server, start it from a terminal you keep open, or ask for databases with `sbx-db`.
2. Closing only the viewer of a daemon session (`sandbox attach`, the menu's terminal) still leaves the session running
   (by design). If you want closing the last viewer to end the session, that is a separate change: say so.
3. Defaults: strays end after 60 idle minutes; idle-for-2-hours programs are reported to the agent, not ended; agents
   are warned below 8 GB free on C:, safe caches cleaned below 4 GB. Change any in Settings.
4. "Keep agents off C:" is enforced for Claude's own file tools (Write/Edit refused outside project folders,
   C:\AgentData, %TEMP%, C:\nvm\work), not for shell commands, builds or installers: agents are full administrators in
   the sandbox, and nothing inside it can force an administrator (quotas and folder permissions do not hold; a
   non-admin account would take away installers). Those writes are watched instead: the agent is told which folder
   grows, and old temp files/caches are cleaned. A hard "no new folders on C:\" lock is possible but not built (it
   would get in the way of the sandbox's own folders); ask if you want it.
5. Retire the gta project's supervisor-loop step that runs `gta\tools\reaper\Reap-Orphans.ps1` once this ships (it
   kills by name across the whole sandbox; this plan never touches other projects).
6. Ctrl+C inside a Claude started from Windows Terminal behaves as before (the new wrapper ignores it itself; the
   separate "Ctrl+key should not stop Claude" request is not part of this plan).
7. Claude sessions started from Git Bash by typing `claude` also go through the new wrapper (a Git Bash shim is added);
   starting `claude.exe` by its full path bypasses it.
