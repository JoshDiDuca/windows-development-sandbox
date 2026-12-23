# Troubleshooting

Start with `sandbox repair`, then `sandbox doctor` and `sandbox logs -f`.

## What doctor checks and repair can fix

`sandbox doctor` and `sandbox repair` run the same checks, grouped under headings, one line each. A line that is not
fine says what it means and what to do. A check that takes more than 20 seconds is skipped with "took too long".

- **`sandbox doctor`** only looks. If some problems can be fixed, it asks "N problems can be fixed. Fix them now?"
  (`--fix` fixes without asking).
- **`sandbox repair`** lists what it will change, asks once (`--yes` skips that), fixes it, checks again and prints
  "fixed", "needs you" or "still not right" for each. It writes a log to `<storage>\logs\repair-<time>.log`. Repair never
  deletes your settings, logins, history or projects: it removes leftovers and links the sandbox made, and puts
  pointers back.
- **`--json`** prints the results (`id`, `group`, `status`, `detail`, `fixable`, and what a fix changed). With
  `--json`, repair changes nothing unless you add `--yes`.
- **Menu:** Maintenance > Health > "Run the checks and fix what can be fixed".

| Group          | Check                                                                                                                                                                                   | Fixed by repair                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| This PC        | Windows, its release and whether it still gets fixes, edition, CPU virtualization, memory, Node.js, a Windows restart waiting                                                                                                        | no (it says what to turn on)                                                                                |
| Install        | managed or npm install, and its scope; `install.json` readable                                                                                                                          | no (run the installer again)                                                                                |
|                | `active-version` and `active-node` name installed folders                                                                                                                               | yes: points them at the newest complete version (nothing is deleted)                                        |
|                | the commands in `bin` exist and read the active version                                                                                                                                 | yes: rewrites them                                                                                          |
|                | `bin` is on the right PATH (yours, or the PC's for everyone)                                                                                                                            | yours: yes; the PC's: no (run the installer in an admin PowerShell)                                         |
|                | everyone: the automatic-update task matches `install.json`                                                                                                                              | yes in an admin terminal, else it gives the command                                                         |
|                | every copy of `sandbox` on the PATH, which one runs, and how to remove the others; a second install for just you; the old `agent-sandbox` npm package | no: it shows the commands and never deletes ([the wrong version runs](#install-and-updates))                |
|                | everyone: you can read the PC's settings and are in the group Agent Sandbox Users                                                                                                       | no ("sign out and in", or the command an admin runs)                                                        |
| Data folder    | where it is, that it is not a link, that you can write there, free disk space                                                                                                           | no                                                                                                          |
|                | your data in an old folder, another known folder, or two (a move that stopped half way)                                                                                                 | no: points at `sandbox storage move` / `use`                                                                |
|                | everyone: your data folder is private to you, SYSTEM and Administrators                                                                                                                 | yes. A folder with many files takes minutes (repair waits up to 30)                                         |
|                | everyone: the group's permissions on your folders match whether you share                                                                                                               | yes: removes or restores only those entries                                                                 |
|                | links made inside the data folder                                                                                                                                                       | yes: removes them without following them                                                                    |
|                | interrupted downloads, half-installed toolchains, a damaged `resolved-versions.json`                                                                                                    | yes: removes them (the next start redoes them)                                                              |
|                | **(Beta)** contained storage: the image is there, the mount record is right, the folders are private                                                                                    | yes: dismounts an unused mount (Windows asks), corrects the record, makes the folders private               |
| Settings       | `config.json` loads                                                                                                                                                                     | yes, when an update saved a good copy: puts it back and keeps the broken one as `config.json.broken-<time>` |
|                | updates to your saved settings are waiting                                                                                                                                              | yes: runs them (with a backup)                                                                              |
|                | approved project files that changed since                                                                                                                                               | no (the next launch there asks again)                                                                       |
| Sandbox        | `WindowsSandbox.exe` and the Windows Sandbox feature                                                                                                                                    | no (`sandbox setup`)                                                                                        |
|                | a running sandbox that is not yours or has no status files                                                                                                                              | no                                                                                                          |
|                | state, session and request files of a sandbox that is gone; old sharing records                                                                                                         | yes: clears them                                                                                            |
|                | records of sync watchers that are gone; watchers running with no sandbox                                                                                                                | yes: removes the records and stops the orphans                                                              |
|                | launch folders older than 7 days                                                                                                                                                        | yes: removes them                                                                                           |
|                | `HostTools.exe` built; the conpty and Windows Terminal downloads whole                                                                                                                  | yes: builds it; removes a broken download                                                                   |
|                | crash dumps of the sandbox's VM (`vmwp.exe`) are on or off; a warning after such a crash while off | yes: turns them on (Windows asks for administrator permission) |
| Agents & tools | the default agent is set up; each agent's saved login is in use                                                                                                                         | no (`sandbox account use`)                                                                                  |
| Network        | proxy variables make sense; github.com can be reached                                                                                                                                   | no                                                                                                          |

A fix that touches the folders of a running sandbox waits until it is closed.

## Common problems

### Install and updates

| Problem                                                                                           | Try                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows Sandbox is missing                                                                        | `sandbox setup` checks the edition and virtualization, and offers to turn it on                                                                                                                                                                                                                                                                                                                                                                                      |
| Install commands fail                                                                             | `npm install -g` needs Node.js 20+ (the one-liner brings its own). Check your internet and try again                                                                                                                                                                                                                                                                                                                                                                 |
| `sandbox update` says it needs admin rights                                                       | The install is for everyone, and only admins can change it. Run it in an admin PowerShell (right-click Start, Terminal (Admin))                                                                                                                                                                                                                                                                                                                                      |
| "Update to X failed; still on Y"                                                                  | Your version is unchanged. `sandbox update` shows why. The failed version is not tried again, only a newer one                                                                                                                                                                                                                                                                                                                                                       |
| The wrong version runs, or a fix is missing after an update                                       | More than one copy is on the PATH, and the first one runs. `sandbox --version` says where the running copy is; `Get-Command sandbox -All` lists every copy; `sandbox doctor` shows the command that removes each other one. Usual fixes: `npm uninstall -g windows-development-sandbox` (an npm copy), `install.ps1 -Uninstall -Scope CurrentUser` (an install for just you), or delete `C:\Scripts\agent-sandbox` and take its `bin` off your PATH (the old layout) |
| "There is already an install for everyone on this PC; an install for just you would never run"    | Keep using the install for everyone, or remove it first in an admin PowerShell with `-Uninstall -Scope AllUsers` (your data is kept)                                                                                                                                                                                                                                                                                                                                 |
| Malwarebytes (or another antivirus) reports "Trojan.Loader" for `Windows Development Sandbox.lnk` | A false positive: the Start menu shortcut starts a command script. Leave it in quarantine. Installers from 1.8.0 make no shortcut unless you pass `-StartMenuShortcut`                                                                                                                                                                                                                                                                                               |
| Explorer says "You don't have permission to access this folder" for `%ProgramData%\AgentSandbox`  | Do not press Continue: Explorer then adds a permission that the next update must remove again (minutes). Look from an admin PowerShell, or use `sandbox storage show`                                                                                                                                                                                                                                                                                                |

### Starting

| Problem                                                    | Try                                                                                                                                                      |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "A Windows Sandbox is already running"                     | Only one runs at a time: `sandbox status`, then `sandbox show` or `sandbox stop`                                                                             |
| The first start is slow                                    | Expected once: it downloads what the project needs. Later starts reuse it                                                                                |
| A toolchain failed on first start                          | The rest still works. `sandbox repair` removes the half-install, so the next start tries again                                                           |
| A database did not start                                   | Check `sandbox logs`. Turn it on with `databases.<name>.enabled: true`                                                                                   |
| MSVC is not installed                                      | Set `toolchains.msvc.acceptLicense: true`. The launch output says when a project would use it                                                            |
| Cannot delete `tools\msvc`                                 | Close the sandbox first. MSVC's telemetry helper (`vctip.exe`) is removed at each start so nothing keeps it locked                                       |
| Settings errors                                            | The message names the setting and the problem. `sandbox config show` prints the settings in use                                                          |
| Disk filling up                                            | `sandbox data` shows what is big; `sandbox data clean <part>` frees it                                                                                   |
| pnpm, Bun or npm workspaces fail with EPERM                | Mapped folders allow no symlinks; see [mapped folders](toolchains.md#mapped-folders)                                                                     |
| No Vulkan                                                  | Windows Sandbox has none: `toolchains.mesa.vulkan: true` gives software Vulkan, `sandbox.vGpu: true` Direct3D 12                                         |
| winget is missing                                          | Windows Sandbox has no winget. Everything here installs portably; real installers go in a [hook](configuration.md#hooks)                                 |
| `sandbox launch` says you are inside the sandbox           | Commands that control the sandbox run from your PC, not from inside it                                                                                   |
| `self-test` or `npm test` refuses to run                   | By design: it only runs inside a Windows Sandbox (`sandbox start`) or on GitHub Actions                                                                  |
| "nvm + Node X setup failed ... did not leave ...\node.exe" | nvm could not download or unpack that Node version. Check your internet and free disk space, and start again                                             |
| "Git setup failed ... robocopy ... failed (exit 9: ...)"   | Some of Git for Windows could not be copied from your PC (a file in use). The copy retries more slowly and names the file; start again if it still fails |

### Sessions and terminals

Keys in the sandbox window and in `sandbox attach`: **Ctrl+C** copies the selected text; **Ctrl+V** pastes; **Esc**
interrupts Claude. No Ctrl key reaches the agent as a stop signal (Ctrl+C, Ctrl+D, Ctrl+Z, Ctrl+\ are swallowed with a
short hint; closing the window or `exit` ends things),
while Ctrl+R, Ctrl+O, Ctrl+T, Ctrl+A/E/W and the other editing keys pass through. In Claude's own keybindings the
sandbox unbinds Ctrl+X Ctrl+K ("stop all subagents"). `attach.confirmCtrlC` off sends a lone Ctrl+C to the agent again.

| Problem                                                                                   | Try                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cannot select or copy text in an agent's session                                          | In the sandbox window, selecting copies at once, and Ctrl+C with text selected copies too; Ctrl+V pastes. The agent takes the mouse: hold Shift while you drag, then Ctrl+C or right-click. The agent's own copy works in the sandbox's terminal, and in `sandbox attach` while `sandbox.clipboard` is `"text"` (the default) or `"shared"`                                                                                             |
| Copy from the sandbox does not reach the PC                                               | The sandbox window must be in front: a copy reaches your PC only while it is, or within 2 seconds after you leave it. Check `sandbox.clipboard` is `"text"` or `"shared"` and `sandbox.clipboardDirection` is not `"toSandbox"`. `sandbox doctor` shows the "Clipboard" line. Refused copies are counted in the watcher log `host-sync-<data>.log` (never the text); its last clipboard line counts copies, refusals and failures |
| Nothing of the PC's text can be pasted in the sandbox | The sandbox window must be in front, and `sandbox.networking` on. The connection is made by this tool's background watcher: when it does not run, copy and paste inside the sandbox still works, a paste of the PC's text gives nothing, and the sandbox's log says that this PC's clipboard helper is not connected. A sandbox started by another version of this tool gets nothing either (the watcher log `host-sync-<data>.log` says so): close it and start it again. Text over 1 MB, images and files are not copied |
| The mouse wheel or a click does nothing in an agent session                               | While the agent tracks the mouse, the wheel goes to it: Shift+wheel scrolls the terminal and Shift+drag selects text. `provisioning.conpty.enabled: false` uses Windows' own pseudo console instead (no mouse for the agent)                                                                              |
| A command is "not recognized" in a new terminal tab                                       | Every shell rebuilds its PATH at start. `sbx-agent list` shows the agents (a missing one installs on first use). `C:\nvm\bin\pathsync.exe` prints the PATH a new shell should have                                                                                                                        |
| Codex says its local database is damaged (disk I/O error, code 8714)                      | SQLite cannot run in the shared data folder, so Codex runs its databases from the sandbox's disk (`harnesses.codex.localState`). If your settings pin your own `harnesses.codex`, add that key                                                                                                            |
| Codex's commands hang and never print anything                                            | Codex's own command sandbox was setting itself up (minutes, every boot). Boot now turns it off (`sandbox_mode = "danger-full-access"` in the sandbox's Codex `config.toml`): Windows Sandbox already contains Codex, which reaches what the other agents reach. A `sandbox_mode` you set yourself is kept |
| The sandbox's disk is full and agents stop working                                        | The disk is about 40 GB and cannot grow. It holds the paging file and every build (Visual Studio is kept on the data disk once it is saved). Put big build folders (a Cargo target, game files) under `C:\AgentData` or the workspace, which live on your PC's disk                                                                   |
| Node.js still running after the sandbox closed                                            | The background watcher stops within 3 minutes of the sandbox closing (`<storage>\logs\host-sync-<data folder>.log` says when each one started, ended and why)                                                                                                                                                                                                                                      |
| The sandbox slows my PC down                                                              | Lower `sandbox.cpuLimit` (e.g. `50`) and `sandbox.maxMemoryPercent`. They apply from the next start                                                                                                                                                                                                       |
| "PROTECTION MISSING: attach: the firewall rule for the session host could not be created" | The rest of the sandbox works, but `sandbox attach` may not connect. Restart the sandbox, and report it with `logs\guest-*.log` if it repeats                                                                                                                                                             |
| "App shortcuts could not be created"                                                      | Only the shortcuts are missing; the apps are in `tools\apps`. The message ends with PowerShell's own error                                                                                                                                                                                                |

### Projects and folders

| Problem                                                                            | Try                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check a project file                                                               | `sandbox config check` checks `.sandbox-config.json` and lists what it changes                                                                                                                                                                                                                                                                      |
| A project's `vGpu: true` (or another looser setting) is not used                   | A project file may only tighten your settings. Start it once from an interactive terminal and answer yes to "Allow these for this project?", or set it in your own settings                                                                                                                                                                         |
| "maps N folders outside the project"                                               | The project file maps folders from elsewhere on your PC. Start it from an interactive terminal and answer yes, or set `projects.allowOutsideMappings` to `true`. `sandbox config check` previews every folder                                                                                                                                       |
| "mapped folders cannot be used"                                                    | Each folder is named with the reason. Leave `guest` out to use the same path as on your PC, or give a full path such as `C:\Games\<name>`                                                                                                                                                                                                           |
| Another project "needs a restart"                                                  | Windows Sandbox cannot add folders while it runs. Folders inside a project root open at once: `sandbox projects roots add <parent folder>` (from the next start). See [several projects](projects.md#adding-a-project-to-a-running-sandbox)                                                                                                         |
| "<project> wants vGPU and 2 folders (...), but this sandbox started without them." | These are fixed when Windows Sandbox starts. Choose "Restart with them", or run the printed command. To have them in every sandbox, put them in your own settings (`sandbox.vGpu`, `mappings`)                                                                                                                                                      |
| "needs stricter protection than the running sandbox has"                           | Stricter git access, no network, the LAN block or read-only cannot be added to a running sandbox. Stop it and start from that project                                                                                                                                                                                                               |
| Git worktrees "prunable", or Claude will not resume an agent in its worktree       | Git and Claude store absolute paths, and the project's place inside moved (up to 1.4.0, or after adding a root, changing `guestWorkspace` or turning on `mirror`). In the sandbox, in the main checkout, run `git worktree repair <each worktree folder>`, then resume. Conversations kept only inside the sandbox stay under the old folder's name |
| Hooks quarantined in a project root                                                | A project that appeared in a root after the start has no "before" picture, so its git hooks count as added inside. `sandbox status` lists them; move them back if they are yours                                                                                                                                                                    |
| Getting `wsb`                                                                      | See [getting wsb](projects.md#adding-a-project-to-a-running-sandbox). `sandbox doctor` says whether it is found                                                                                                                                                                                                                                     |

### Live folders (HCS, alpha)

| Problem                                                                                        | Try                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "the running sandbox was started while projects.liveFolders was off"                           | Turn the setting on, then restart the sandbox once                                                                                                                                                 |
| "exactly one running Windows Sandbox is needed"                                                | Another user's sandbox or Edge Application Guard is running too. Nothing was shared; restart instead. If neither is running, please report what `HcsHost.exe enumerate` shows in an admin terminal |
| "the sandbox did not read the test share" or "wrong token"                                     | Your folder was not shared. Check `C:\AgentData\logs\daemon-*.log` inside, restart instead, and report it with `<storage>\state\live-folders.log`                                                  |
| "Windows did not give permission"                                                              | Each add or remove asks once: choose Yes. A standard user needs an admin's password                                                                                                                |
| A refused folder (system folder, your profile, storage, a link, "you cannot read this folder") | Only plain folders you can use yourself are shared. Pick the project folder itself, by its real path                                                                                               |
| "could not hide" on remove                                                                     | Files in it are open inside the sandbox. Close them and try again; otherwise it goes when the sandbox stops                                                                                        |

### Several users on one PC

| Problem                                                                                  | Try                                                                                                                    |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| "A Windows Sandbox started by alice is already running (Windows allows one per PC)"      | If alice shares it, use it with `sandbox attach` or `sandbox exec`. Otherwise start yours after it stops               |
| The sandbox window is not on my screen                                                   | It is on the desktop of the user who started it. You can still use its agents with `sandbox attach` when they share it |
| Added to Agent Sandbox Users, but sharing does not work                                  | Membership counts after the user signs out and in once                                                                 |
| "Not shared: sharing.otherUsers is on, but no all-users install was found"               | Sharing needs the install for everyone. Install with `-Scope AllUsers`                                                 |
| "Could not change the folder permissions ... ETIMEDOUT" (every launch fails, sharing on) | A bug in 1.5.0: run `sandbox update`. The first update afterwards may take a few minutes once                          |

## Programs an agent leaves running

Every session (an agent or a shell tab of the sandbox's terminal) and every agent started by name in a terminal of its
own (`claude`, `codex` ... in Windows Terminal, PowerShell or Git Bash) gets a **job of its own**: a Windows job object
that the kernel closes when the session ends. Closing it ends every program still in it, so the bash, python and
PowerShell processes an agent left behind, and anything started detached (`start`, `Start-Process`, Node's
`detached: true`), end with their session. Nothing is polled and no program is picked by name.

| It happens | What ends |
| --- | --- |
| The agent exits or the session is closed (daemon sessions) | everything the agent started, when ptyhost closes the job (`ptyhost-<id>.log` says `session job closed`) |
| You close the Windows Terminal tab of a `claude` you started there, or kill it | everything it started, within a second or two |
| You close only a viewer (`sandbox attach`, the menu's terminal) | nothing: the session goes on and can be opened again |
| Ctrl+C inside the agent | nothing new: it behaves as before (the wrapper ignores it itself; the agent still sees it). `claude` is a small `claude.exe` beside `claude.cmd`, so no batch file runs and cmd never asks "Terminate batch job (Y/N)?" |

- **Dev servers an agent started end with its session.** To keep one, start it from a terminal you keep open, or use
  `sbx-db` for databases: databases (and the web UI of DynamoDB) are started outside every session and keep running.
  `sccache`'s server is started at boot outside every job (`logs\sccache.log`), so every session shares one. A server
  you start by hand (`redis-server`, `pg_ctl start`, a second `sccache`) ends with your session, and the log says so by name.
- **A program with a window stays, with everything it started.** If the agent opened an editor or a game
  (`UnrealEditor`, `code .`, Blender) and its window is still open when the session ends, that program and its whole
  process tree (VS Code's renderer, extension host and language servers hold the unsaved work) keep running; the rest
  of the session ends at once and nothing waits for the window.
- **Build servers are per session.** MSBuild nodes (`MSBUILDNODEHANDSHAKESALT`) and Gradle daemons (a registry folder
  under `C:\nvm\gradle-daemons`) are reused inside a session and not shared with other sessions, so one session ending
  never breaks another's build. The build and dependency caches stay shared. Roslyn's compiler server falls back to
  compiling in-process when it disappears.
- Turn it off with `sandbox.endSessionProcesses: false`; the older process-tree cleanup of daemon sessions still runs.
- Each job is listed in `C:\ProgramData\AgentSandboxDaemon\jobs\<id>.json` while it exists.

**What can still escape** (it is not part of the session's process tree, so no job holds it):

1. Programs created on the agent's behalf by another service: WMI (`Win32_Process.Create`, `Invoke-CimMethod`), Task
   Scheduler (`schtasks`), services (`sc create`), COM servers, and what the running `explorer.exe` opens (`start
   https://...`, `explorer x`, file associations, `wt`).
2. A program that asks to break away from its job (`CREATE_BREAKAWAY_FROM_JOB`) fails to start ("Access is denied")
   instead of escaping.
3. Shared servers (`sbx-db` databases): outside on purpose.
4. `sandbox exec` commands: in the agents' job, not a session job; they end on exec's own timeout.
5. Starting `claude.exe` by its full path skips the wrapper (only the names `claude`, `codex` ... use it).

### Hung or forgotten programs, and the disk

`hygiene.exe` (started by the daemon, log `C:\AgentData\logs\hygiene.log`) looks every 60 seconds at the programs in the
jobs of **agent** sessions only (never your own shell tabs, never programs outside a session). One process snapshot and
two counters per program: it costs next to nothing.

- **Ended (rule 1):** a program whose parent is gone, whose whole tree has done almost nothing (under 0.3 s of CPU and
  256 KB of I/O per minute) for `sandbox.strayProcessMinutes` (60) and that is that old. One line per end, with the
  reason: `ended stray python.exe (pid 1234, session x, idle 64 min, parent gone): <command>`.
- **Never ended:** the agent itself, anything with a listening TCP port or a visible window, shared servers (postgres,
  mysql, mariadb, redis, mongod, sccache, DynamoDB Local), debuggers (cdb, windbg, x64dbg, gdb, lldb ...: ending one
  ends the program it debugs), watchers (`--watch`, `-w`, `cargo watch`, nodemon, watchexec), console hosts
  (`conhost.exe`), anything whose tree has a working, listening or spared program in it, and anything not measured for
  a full minute yet. When the sandbox cannot list sockets or windows, nothing is ended.
- **Builds are never ended.** A tree holding a build driver (UnrealBuildTool, MSBuild, dotnet, cargo, cmake, ninja,
  `npm run`, ShaderCompileWorker ...) is only reported after the notice time: such builds wait on locks and on other
  sessions' builds (`-WaitMutex`), which idle CPU cannot tell from hung. The program a debugger is attached to is spared.
- **A window owner's whole tree is spared**, like at the end of a session: nothing below a program with a visible
  window is ended. **Limits.** Servers on named pipes (build servers, turbo) are not
  "listening" in this sense: when orphaned and idle for the stray time they are ended, and start again when needed.
- **Only told (rule 2):** a program idle for `sandbox.idleProcessNoticeMinutes` (120) whose parent is alive is listed in
  `C:\ProgramData\AgentSandboxDaemon\hygiene\status.json`; it is never ended (an idle `cargo watch` looks the same).
- **Only told (rule 3):** a shell (bash, sh, cmd, PowerShell) that has lived more than 120 minutes in a session that
  starts more than 20 programs a minute is a polling loop (`until ... sleep`): it is listed in `status.json` and
  logged once, never ended.
- **Disk:** below `sandbox.diskWarnGb` (8) free on C: the status names the fastest-growing folders and one line goes to
  the terminals. Below `sandbox.diskCleanGb` (4) only a short list is cleaned, each item logged: `%TEMP%` and
  `C:\Windows\Temp` entries untouched for 12 h (not `claude`, `agent-sandbox`, `codex`, `opencode`, `wsbx-*`; not
  any folder with a `.git` folder or file at any depth), crash dumps and error reports older than 1 h, and download
  caches (pip, NuGet, Yarn, npm, INetCache) untouched for 1 h. A folder is renamed first and deleted only when the rename
  works: one with a file open is left whole (not when a Node program holds it: Node shares deletes, so only the
  "untouched for 12 h" rule protects that). The growth sample skips the build folders (`C:\nvm\cargo-target`,
  `msbuild`, ...), which the build trimmer owns.
  Links are never followed; project, mapped, build (`C:\nvm`), `.cargo` and `.nuget\packages` folders are never touched.

### Disk space numbers

Inside the sandbox, bare `df`, `Get-PSDrive`, `Get-Volume` and `fsutil` report C:'s numbers (the sandbox's own 40 GB
disk) for every drive letter, mapped folders included. The real space of a folder on the PC is `df -h <folder>` (Git
Bash) or `dir <folder>` (cmd). Claude agents are told this at the start of every session and subagent (with live
numbers), and after a shell command when C: runs low. Claude's Write and Edit tools refuse paths outside project
folders, `C:\AgentData` (not `secrets\`), `%TEMP%`, `C:\nvm\work`, `C:\nvm\cargo-target` and `C:\nvm\msbuild`; turn
that off with `sandbox.keepAgentsInProjects: false`. Shell commands are never refused. If the hooks are missing, the
boot log says "Agent notice hooks left out" and why.

## The sandbox was gone in the morning

The next launch says why, from Windows' own logs. A crash report (what Windows logged, blue screens, the last memory
samples) is kept in `<storage>\logs\crashes`; `sandbox logs --crash` prints the last one. A copy of the newest 10 goes to
`<data>\logs\crashes` (`C:\AgentData\logs\crashes` inside the sandbox), so the next sandbox and its agents can read why
the last one ended.

Every ending gets one line in `sandbox status` and at the next launch ("Last sandbox: ended 12-18 03:16 after 50 h,
closed on this PC (not a crash)"). The reason is one of: **closed on this PC** (its window or process ended while it
still answered: you closed it or ended the process), **this PC restarted** (shutdown events, or this PC booted after the
sandbox's last sign of life), **stopped answering** (no heartbeat for over a minute before it ended: how a stall of the
shared folders looks), a **crash** with its evidence (blue screen, Hyper-V, `vmwp.exe` with its dump, memory), or
"ended suddenly while it was working" when nothing was logged. Inside the sandbox, `C:\AgentData\logs\events-<boot>.log`
(2 MB at most, kept after the wipe) collects new crash, hang, memory and disk events, and notes new Unreal crash reports
in the projects' `Saved\Crashes`. With vGPU on and VM crash dumps off, a launch note suggests `sandbox vm-dumps on`.

- **Your conversations are kept.** `sandbox resume` starts the sandbox again and reopens its sessions, each in its own
  conversation (or `/resume` in Claude). `resume.sessions` can do it at the next launch, and
  `resume.restartAfterCrash` by itself after a crash ([reopening sessions](configuration.md#reopening-sessions)).
- **A git lock it left behind is cleared.** A git that dies with the sandbox leaves an empty `.git/index.lock`, and
  every git command in that project then fails. When the sandbox ends without a clean stop, your PC renames such a lock
  to `index.lock.stale-<time>` (nothing is deleted), in each mapped project, its worktrees and submodules: as the
  sandbox ends, or, when your PC went down with it, at the next launch. Only a lock that is empty, was written while
  that sandbox ran and is open in no program: a lock with content or from another time stays. `sandbox stop` and a
  restart count as clean. `<storage>\logs\host-sync-<data>.log` has one line for each.
- **Sleep, sign-out and restarts close it.** Switching user does not. `sandbox.keepAwake` (on by default) stops the PC
  from sleeping while a sandbox runs. The launch and `sandbox doctor` warn when Windows Update is waiting to restart:
  restart first, or pause updates.
- **Memory.** Inside the sandbox, `C:\AgentData\logs\memory-*.log` samples memory every 30 seconds (every 5 when it is
  high), and `memory-pressure.txt` says ok, high or critical. Fewer builds at once (cargo `build.jobs`) helps. See
  [heavy load](#the-sandbox-closes-under-heavy-load).
- **It stopped answering.** A recorder in the sandbox (`SandboxTools memory-log`) times a tiny file operation on its
  own disk, the data folder and the project folders, a process start and a read of a Windows file, and writes to
  `C:\AgentData\logs\memory-*.log`. So that your PC still hears from it when no folder answers, it listens on one TCP
  port (chosen by Windows at each start): it takes a token and answers with its status text, nothing else. With
  `attach.enabled` and `sandbox.networking` on, the inbound firewall rule `AgentSandbox-Recorder` allows that program
  from the sandbox's own subnet; with either off there is no port and no rule, and the log says so. The port and token
  are in the data folder's `run\recorder.json`. Your PC asks every 10 seconds (every second for a minute after a
  missed answer) and notes it in `<storage>\logs\host-flight-<data>.log`; the crash report quotes its last lines.
  The verdict there is in plain words and the crash report repeats it: "the sandbox still answers, its shared folders
  do not"; "the sandbox does not answer at all" (either the connection opened and nothing came, so its network still
  runs, or no connection after earlier replies, so the VM or its network stopped); or "never reached", which says
  nothing about the sandbox.
- **Which program did it?** `sandbox freeze-report` on your PC prints the last freeze: what stopped, and the programs
  that started in the 3 minutes before and had not ended, the longest command line first, with those whose threads wait
  inside Windows marked. Below that it compares all recorded freezes and says how many that is. A suspect is a lead,
  not proof. The recorder looks once a second, so a program that ran for less than that can be missing; it had ended,
  so it is no suspect. Every start and end is in `<storage>\logs\host-programs-<data>.log` (at most 2 files of 2 MB),
  the freezes in `<storage>\logs\freezes\<data>`: the newest 20 of each data folder, and apart from those the newest 5
  stalls that were over within a minute. Each has a record and a log of its own with the 10 minutes before, the start and
  what came after (about 1 MB at most), which later lines cannot push out. Of a command line only its length and form are
  kept (`-c ...; 412 lines; heredoc`), never its text. A process that the sandbox's Git Bash forks gets at most 8,190
  characters of its parent's line; it is listed with those and with the whole length ("fork of a line of 26,600
  characters"). A freeze needs `attach.enabled` and `sandbox.networking` to be
  recorded. A sandbox that crashed, hung or lost its network leaves a record too. One that vanished while its heartbeat
  was fresh and Windows logged nothing leaves none, because a closed window looks the same: the crash report, when there
  is one, has the suspects.
- **It just vanished.** When Windows logged nothing, but the sandbox was working and left no word of leaving, it counts
  as a crash ("ended suddenly while it was working"; the guest cannot tell a closed window from a crash). The report
  says what it was doing in its last seconds, and also reads graphics driver resets (Display 4101, GPU live kernel
  events) and Hyper-V or `vmwp.exe` errors. Closing the window while it sits idle is still on purpose.
- **A headless sandbox takes up to about 3 minutes to close.** Before it shuts down at idle it saves claude-mem and the
  agent's state (up to 120 s), the accounts (up to 30 s) and lets go of the build disk (up to 10 s). Nothing is lost by
  waiting.
- **"A program that runs the sandbox VM (vmwp.exe) crashed."** That program is part of Windows (Hyper-V), so the fault is
  in Windows' own code or a driver it uses. To learn which, let Windows keep
  a dump of it: after such a crash the next interactive launch asks once ("Keep a crash dump of the sandbox's VM?",
  Windows asks for administrator permission), or run `sandbox vm-dumps on` (`off` turns it off, `status` says). It sets
  Windows Error Reporting's LocalDumps for `vmwp.exe` (mini dump, the last 5 kept) in
  `%ProgramData%AgentSandboxm-dumps`; nothing else on your PC changes. The doctor shows the setting under
  Sandbox ("VM crash dumps"), and repair can turn it on.
- **"Windows inside the sandbox crashed (stop code ...)."** A blue screen in the sandbox; your PC did not crash. For it
  Windows writes a dump to `C:\ProgramData\Microsoft\Windows\Containers\Dumps` and deletes it when the sandbox has
  closed. The background helper opens it while it is written, reads it when Windows has finished, and keeps
  only the stop code, the loaded drivers and the calls that led to the stop; the sandbox's memory is never copied. The
  crash report shows them under "The blue screen inside the sandbox", with the last sample and the programs from right before it. When Windows does not let the helper
  read the dump, the report says so and still names every driver that the stop code's parameters point into: the sandbox
  tells your PC beforehand, once it is ready, which drivers it has loaded. Only the dump of the sandbox's own virtual
  machine is opened: the one that started together with Windows Sandbox. When another virtual machine started in the
  same half minute that is not certain, and the report says so instead and leaves out what the event says.
  A dump still being written when the sandbox is gone is added to the report within a minute. The calls have no
  function names; name, size and link time stamp of a driver find its symbols on Microsoft's symbol server.
- **What the report's dump lines mean.** After a `vmwp.exe` crash the crash report reads the newest dump itself (no
  debugger needed) and adds "What the dump shows: access violation (0xc0000005) in ntdll.dll+0x21afd; on its stack:
  a.dll, b.dll", then one line on what that points at: the graphics (vGPU) path (update the graphics driver, or keep
  `sandbox.vGpu` off for unattended runs), Hyper-V's own devices (update Windows), or Windows' VM worker (update
  Windows). The report also names your Windows release and edition, and with vGPU on the graphics adapter and driver
  version and date.
- **Is your Windows release still serviced?** A crash inside Windows' VM code is only fixed by a Windows update, and a
  release that is out of servicing gets none. Doctor (This PC > Windows release) and the crash report say so, with the
  date, for example "Windows 11 22H2 gets no more fixes since 15 Oct 2025 (Enterprise)"; the launch repeats it at most
  once a day. The release comes from the build and edition Windows reports, not from file versions (22H2 and 23H2 share
  the same ones).
- **Blue screens on your PC too?** Test its memory (Windows Memory Diagnostic, or turn off XMP/EXPO for a while).

## A program a build just made will not run: "The file or directory is corrupted and unreadable" (os error 1392)

Seen as a Rust build script (`build-script-build.exe`), a test program or a linker temp file that cannot start or be
read, now and then, or every time on a folder shared with this PC (the workspace, `C:\AgentData`).

- **Cause (measured in a sandbox, 5 Nov 2026).** MSVC's `link.exe` writes the executable into a mapped folder as a file
  of the right size that holds only zeros (Windows reports it as a corrupt image). The same link to the sandbox's own
  `C:` is fine, a plain copy of a good exe into the mapped folder is fine, and Rust's own lld (`lld-link`) writes the
  same file whole into the mapped folder. So it is how `link.exe` writes through the mapped folder, not your PC's
  disk, its free space, an antivirus (Defender is off in the sandbox) or the pagefile. Why it is "sometimes" in other
  people's logs is not known: in this test it failed every time. `cvtres.exe` (resources) and other MSVC tools that write
  into a mapped folder can show the same error.
- **What the sandbox does.** On the MSVC host, Rust links with lld (`rust.linker` `"lld"`, the default; the boot
  summary says `rust linking: lld`). If it still happens, check `rust.linker` is not `"gnu"` and that no
  `CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER` or `.cargo\config.toml` sets `link.exe` again.
- **Other build tools** that run `link.exe` (CMake, MSBuild, `cl /link`, Unreal) get the sandbox's stand-in for it: it
  links on the sandbox's own disk and copies the result back, and a copy that is not whole fails the link. The boot
  summary line `MSVC linking:` says whether it is in place. If that line is a WARNING, build into the sandbox's own disk
  (`C:\nvm\work\<project>`) and restart the sandbox.
- **Nothing to do on your PC**: this is not caused by disk health or AV on the host.

## The PC froze or restarted during heavy builds

If the whole PC stops responding and restarts (not only the sandbox window closing), check these in order:

1. **vGPU.** With `sandbox.vGpu` on, the sandbox uses your graphics card, and with some drivers heavy use freezes the
   whole PC. A hard freeze with Kernel-Power 41 and nothing in `C:\Windows\Minidump` is typical of a graphics driver
   hang. Turn it off (`sandbox config set sandbox.vGpu false`) unless a program needs the GPU; Mesa gives software
   OpenGL. The launch and `sandbox doctor` warn while it is on.
2. **`sandbox logs --crash`** prints the report of the last crash: when this PC was last seen working and when it
   restarted, the Windows events that matter and what they usually mean, any crash dump, and this PC's memory during
   the run (`<storage>\logs\host-memory-<data>.log`).
3. **Event Viewer** (Windows Logs > System, or Applications and Services Logs > Microsoft > Windows > Hyper-V-Worker
   and Hyper-V-Compute):
   - `Kernel-Power 41`: the unexpected restart. BugcheckCode 0 means a freeze, a power cut or a held power button;
     otherwise it is the blue screen's stop code.
   - `BugCheck 1001` (source WER-SystemErrorReporting): the stop code of a blue screen.
   - `WHEA-Logger 17, 18, 19, 47`: hardware errors (CPU, memory, bus, disk). Heat or failing hardware, not something a
     sandbox setting fixes.
   - `Resource-Exhaustion-Detector 2004`: this PC ran out of memory (RAM plus paging file), with the biggest users.
   - `C:\Windows\Minidump` and `C:\Windows\MEMORY.DMP` hold blue-screen dumps; the report lists their names and times.
4. **Memory:** see the next section.

## Windows says the sandbox was signed out, or one is already running

After the sandbox died (a crash, or Windows stopping it), Windows Sandbox can leave its own programs behind
(`WindowsSandbox.exe`, `WindowsSandboxClient.exe`, `WindowsSandboxRemoteSession.exe`, `WindowsSandboxServer.exe`) and
its service (`CmService`) can keep the old session. The next start then fails, or Windows says the sandbox was signed
out. The known way out is to close those leftover programs and try again, and when Windows still refuses, to restart
the Windows Sandbox service (that needs administrator permission).

The sandbox does this for you, after asking:

- **Starting** a sandbox: when it finds Windows Sandbox programs but no sign of life from your sandbox (the sandbox
  writes a heartbeat every 10 seconds; its watcher saw it end, or the heartbeat stopped minutes ago), it asks to close
  them and goes on. It never closes a sandbox that is working, one that started a moment ago, or another Windows
  user's, and it ends only the four Windows Sandbox programs above in your own Windows session.
- **Menu and web:** the Sandbox page shows "Windows Sandbox: programs left over" with a **Clean up** action. It asks
  first; if the programs will not go it offers to restart the Windows Sandbox service (Windows asks for permission).
- **`sandbox cleanup`** does the same on the command line (`--service` also restarts the service), and
  `sandbox repair` lists it as "Leftover Windows Sandbox programs".

If Windows still refuses after both, restart the PC.

## The sandbox closes under heavy load

`sandbox.memoryMb` is a ceiling, not a reservation: the sandbox takes memory from your PC as it goes (it shows as
`vmmem`). So whether heavy builds slow down or the sandbox closes depends on your PC's _commit limit_ (RAM plus paging
file), not only the sandbox's size. These protections are on by default and need no setting:

| Protection              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Default                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Memory sizing | `memoryMb: "auto"` gives the sandbox at most the free RAM and the PC's unused commit, minus `reserveHostMb`. Whatever you ask, it never gets more than your PC can keep in RAM for it: your RAM minus max(`reserveHostMb`, 12.5 %), plus 4 GB with vGPU. A larger fixed `memoryMb` is lowered, and the launch says so | on |
| Build budget | No caps: builds may use every processor (cargo, MSBuild and CMake use their own defaults; nothing sets `CARGO_BUILD_JOBS`). With a `sandbox.cpuLimit` number, programs run on that share of the processors and `NUMBER_OF_PROCESSORS` matches. `run\budget.json` (path in `SANDBOX_BUDGET_FILE`) holds the numbers | on |
| Memory measuring | The sandbox's memory is measured every 2 seconds, always (also when `sandbox.pressureResponse` is off): `run\heartbeat.json`, `run\pressure.json` and `C:\AgentData\logs\memory-*.log` stay current, so a crash can be explained | always |
| Paging file that grows | Builds run at full speed: nothing is slowed or paused while memory is only getting full. The paging file starts at up to 8 GB (`sandbox.pageFileMb: "auto"`, with 12 GB of C: kept free) and grows by 4 GB, at most every 20 s, when free commit falls under 12 %, while C: keeps 10 GB free and up to the sandbox's RAM size. Like a system-managed paging file, it uses the disk only when memory needs it. A fixed `pageFileMb` number never grows. Logged as `memory: paging file grown to N MB` | on (`sandbox.pressureResponse`) |
| The very edge | Only when free commit is nearly gone: under 8 % for 3 samples, compilers, linkers and build tools get below-normal CPU and low memory and I/O priority (undone above 12 %); under 3 % (the paging file cannot grow any more) the biggest still-growing compiler or linker waits, one at a time, until free commit is back over 6 %, then they go on one at a time, 2 s apart. Nothing is killed and nothing waits longer than it must. Agents, shells, build tools such as UnrealBuildTool, MSBuild and cargo, and the editor are never held. A line appears in the agents' terminal when a build waits. It logs `edge:` and `governor:` lines and `run\pressure.json` | on (`sandbox.pressureResponse`) |
| Watchdog on your PC | Every 10 seconds it checks your PC. When its RAM or commit run short, or its disks stay busy (queue of 32 or more for 40 s), it asks for the priority hint above (below-normal CPU, low I/O for builds). When your PC is nearly out of memory (under 1.5 GB free, or commit near its limit), it asks the sandbox to hold its biggest growing build. A busy CPU is normal for a build and never a reason. It logs to `host-sync-<data>.log` | on |
| Same with vGPU | There is one profile: vGPU does not lower the CPU cap, cap compilers or start anything earlier. Your PC still keeps 4 GB more RAM free for the graphics driver. Games and other GPU programs are never touched | automatic |
| Last-resort backstop | Everything the agents start shares one Windows job object, with one hard limit just below the sandbox's commit limit minus what the rest of the sandbox uses and max(1 GB, 2 %) of headroom (`sandbox.agentMemoryHeadroomMb`). It only matters when memory is really gone: then a build gets an out-of-memory error, as on a PC at 100 % commit, instead of the sandbox crashing | on |

A crash of the sandbox itself (vmwp.exe on your PC) has also been seen right after a large build burst with plenty of memory free; the memory gate makes such bursts gradual.

The settings for all of this are in [CPU, RAM and GPU](configuration.md#cpu-ram-and-gpu). A project file cannot change
them.

**Your paging file.** `sandbox doctor` ("This PC", "Memory for the sandbox") checks it. If it is fixed or off and too
small for the sandbox plus what your PC uses now, it warns: when your PC runs out, Windows closes the sandbox instead
of slowing it down. Let Windows manage it (System > Advanced system settings > Performance > Settings > Advanced >
Virtual memory: "Automatically manage paging file size"), or make it at least the size doctor names. Nothing changes it
for you.

If it still closes, `sandbox logs --crash` and the last lines of `C:\AgentData\logs\memory-*.log` show what used the
memory.

### Heavy builds plus a GPU game with vGPU: the known crash pattern

The whole sandbox (the Windows Sandbox VM) can be killed from your PC's side, with nothing wrong inside it, when:
many compilers and linkers (rustc, ld, link, clang) run at once, a GPU-heavy game or program runs in the sandbox too,
and `sandbox.vGpu` is on. The graphics driver's shared memory comes out of your PC's RAM, and build output written
through a mapped folder can saturate your PC's disk. Windows then stops the VM. The sandbox now does the following by
itself:

- Your PC keeps 4 GB more RAM free with vGPU on.
- Compilers and linkers get low disk priority at the very edge of memory, and a PC whose disks stay busy asks for that
  too.
- Rust builds always go to the sandbox's own disk (`C:\nvm\cargo-target`; the daemon deletes old build folders when
  C: has under 8 GB free), so they do not write through your PC's disks.
- Every 10 seconds the sandbox writes what it was doing; after a crash, `sandbox logs --crash` and `sandbox status`
  say what it was doing in its last seconds.

If it still happens, turn vGPU off (`sandbox config set sandbox.vGpu false`) while you build, or play the game outside
the sandbox.

## Build disk

For `storage.buildDisk` ([configuration](configuration.md#build-disk)). `sandbox build-disk` shows its state.

| Problem                                                              | What to do                                                                                                                         |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| "Build disk is off for this launch: ... less than N GB free"         | Free space on the storage drive, lower `storage.buildDisk.minFreeGb`, or move the storage root. The sandbox started without it     |
| "... unexpected files in the build disk folder" / "not a plain file" | Something else is in `<storage>\build-disk`. Nothing was deleted. Run `sandbox build-disk reset` (it deletes the whole folder)    |
| "... bigger than its limit"                                          | You lowered `maxGb` after the file grew. `sandbox build-disk reset` makes a fresh, smaller one                                     |
| A build fails oddly after the sandbox crashed                        | A file written just before the crash may be wrong. `sandbox build-disk reset` starts clean                                          |
| "This PC's drive has only N GB free, and the build disk file only grows"   | Free space, or run `sandbox build-disk reset` (the only way to make the file smaller). Below `minFreeGb` the sandbox pauses copying |
| The build disk file is large but little is used                      | A disk file never shrinks. `sandbox build-disk reset` after the sandbox ends                                                      |
| "A sandbox is running" on reset                                      | Stop it first (`sandbox stop`): the disk is in use                                                                                  |

## Contained storage (Beta)

For `storage.contained: "vhdx"` ([configuration](configuration.md#contained-storage-beta)). **Beta, not yet tried on a
real PC.** If something goes wrong, `sandbox storage contained off` is the way back, and `sandbox doctor` says what it
sees.

| Problem                                                                                        | What to do                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Contained storage is still mounted from an earlier sandbox", or doctor says "nothing uses it" | A sandbox ended without dismounting. `sandbox repair` dismounts it (Windows asks). The image is fine. By hand, in an admin terminal: `diskpart`, then `select vdisk file="<storage>\images\<name>.vhdx"` and `detach vdisk` |
| Doctor says "the record says the image is mounted, but it is not"                              | Only the record `<storage>\mounts\state.json` is out of date. `sandbox repair` corrects it                                                                                                                                  |
| "The image is still attached (something is using it)" / "the image is in use"                  | A program has a file open in the image (Explorer, a terminal, a scanner, an editor). Close it and run `sandbox repair` again. The sandbox must be closed too                                                                |
| "The image is attached somewhere else"                                                         | It was attached with Disk Management or another tool. Detach it there (or with diskpart above), then start again                                                                                                            |
| Windows did not give permission                                                                | Mounting and dismounting each need one permission prompt. Run the command again and choose Yes, or turn the feature off                                                                                                     |
| "The mount folder is not empty" / "is a mount point already"                                   | Something this tool did not put there is in `<storage>\mounts\<name>`. Nothing was changed: remove what does not belong (or detach that disk), then try again                                                               |
| "The image is missing"                                                                         | The `.vhdx` under `<storage>\images` was moved or deleted. Put it back, or turn the feature `off` and `on` for a new empty image (tools download again)                                                                     |
| "The image is bigger than the limit" / "differencing disk" / "not yours"                       | The image is not one this tool made. Nothing was changed. Raise `containedMaxGb`, or use the image you made                                                                                                                 |
| "Someone else may change ..." (storage helper)                                                 | The helper only mounts folders and images that only you, SYSTEM and admins may change. `sandbox repair` fixes the images and mounts folders; for the storage folder, remove the extra permission or `sandbox storage move`  |
| "Not yours (owner ...)" (storage helper)                                                       | A folder or the image belongs to another account, often Administrators (made from an admin terminal). Take ownership back (Properties > Security > Advanced > Owner), or make a new image                                   |
| "The storage helper used other folders ..."                                                    | The helper reads `%USERPROFILE%\.agent-sandbox\config.json` and the machine file; this command used others. Run without `--config`, or put the storage folder in your usual settings                                        |
| "The image was not closed cleanly ... permission prompt"                                       | The PC lost power while it was mounted. The permission prompt repairs it once; then the helper works again                                                                                                                  |
| "Too many calls; wait a minute" / "Only members of the Agent Sandbox Users group"              | The helper answers 10 calls a minute per user. Membership counts after signing out and in; without it, the permission prompt is used                                                                                        |
| A file `main.vhdx.failed-<time>` appears in `images`                                           | The first creation did not finish, and the unfinished image was renamed. It holds nothing of yours: delete it when you like                                                                                                 |
| "Contained storage cannot be used: ... inside a Windows Sandbox"                               | Disk images cannot be mounted in a sandbox. Run the command on your PC                                                                                                                                                      |
| `sandbox storage move` says the contained storage is mounted                                   | Dismount first (`sandbox repair`, or close the sandbox and wait)                                                                                                                                                            |
| `sandbox data` shows little after turning it on                                                | It still reads the plain data folder; your tools, state and logs are in the image                                                                                                                                           |
