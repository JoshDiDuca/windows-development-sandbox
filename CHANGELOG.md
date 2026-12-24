# Changelog

What shipped in each version, newest first. Planned work is in [docs/roadmap.md](docs/roadmap.md).

The command is `sandbox`. Some older names stay on purpose so that existing installs keep working: the
`~/.agent-sandbox` folder, the environment variables `AGENT_SANDBOX_HOME`, `AGENT_SANDBOX_CONFIG`, `AGENT_SANDBOX=1` and
`AGENT_SANDBOX_WORKSPACE`, the `agent-sandbox-quarantine` folder, and the Visual Studio instance ID that `vswhere` uses.

## 1.45.0 (2026-12-24)

### Overview
- **Needs attention** and `sandbox status` no longer say that a sandbox froze. Freezes are still recorded, and
  `sandbox freeze-report` and the Logs page show them when you open them.

### Claude accounts
- **Every saved Claude login has its own command** in the sandbox, `claude-<name>`: a login saved as `alt` starts with
  `claude-alt` in a new tab, beside your main one, with no second sign-in. To save a second login, sign in with it
  (`/login`) in a sandbox and run `sandbox account save <name>`. Accounts > claude, the web UI and
  `sandbox account list` show each command. While this is on, the sandbox's agent can read every saved Claude login;
  `claudeProfile.loginCommands: false` turns it off.
- **Switching the main login** with `claude-<name>` tabs open first moves them off it. If the sandbox does not answer
  within 45 seconds, or a login is being renewed at that moment, the switch stops with a message and changes nothing:
  run it again.
- **Another account signed in inside a `claude-<name>` tab** is not lost: it is saved to that account's own login, or
  as a new one, `kept-1`.
- A login whose sign-in has ended says `type /login` when its command starts.
- `claude-<main login>` is the same sign-in as plain `claude`: after a `/login` there as another account, an open tab of
  it runs on that account for up to about a minute.
- In the menu, a saved login's line reads its state, command and kind, with no icon, and uses more than half the row
  when the name leaves the room, so the command is not cut.
- A Claude login that the server ended (its tokens are blank) is no longer saved over your good saved copy
  when you switch accounts.
- A Claude login can no longer be saved or renamed to a name a service sign-in uses (`epic`, `steam`, `leases`,
  ...): it would have overwritten that sign-in.

### Crashes
- A sandbox that ends without a clean stop (a crash, a closed window, your PC restarting) no longer leaves git blocked. An empty `.git/index.lock` that was written while it ran and that no program has open is renamed to `index.lock.stale-<time>`, in your mapped projects, their worktrees and submodules: as the sandbox ends, or at the next launch.

## 1.44.0 (2026-12-23)

### Overview and open problems
- The web UI opens on an **Overview**: what needs you first (a crash or a freeze, leftover Windows Sandbox programs, work that keeps failing, memory protection off, a full build disk or full memory, health problems, a newer version), each with its next step; then your sessions with **Open**, the sandbox's state with memory and processor use, and its projects. It was System > Overview. `sandbox status` shows the same, in the same order.
- The sidebar counts what needs you beside Overview.
- Background work that fails 3 times in a row (saving claude-mem, saving an agent's databases, keeping a sign-in) is one open problem in `sandbox status`, the web UI and `sandbox doctor` until it works again, instead of a log line every time.
- A failed snapshot of a running agent's databases is no longer counted as done.

### Crashes
- For a blue screen inside the sandbox, the crash report can now name its cause. Windows writes a dump for it on your PC and deletes it within seconds; the background helper opens it, reads it once Windows has finished writing, and keeps the stop code, the loaded drivers and the calls that led to the stop. Nothing else of the sandbox's memory is kept or copied. Not yet seen with a real crash of a sandbox: whether Windows lets the helper read the file without administrator rights is not known. If not, the report says so. A dump or a crash event is used only when it is proven to be the sandbox's: your PC shows which virtual machine started together with Windows Sandbox. When another one started in the same half minute, nothing is opened, and the report says why and leaves out what the event says. The report is there at once; what the dump shows is added when Windows has finished it.
- Without the dump, the report can still name a driver: once it is ready, the sandbox tells your PC which drivers it has loaded, where and in which version, and the report names each one that the stop code's parameters point into.
- The report has a new part "Right before it": when the sandbox was last heard, its memory, whether its folders answered, and the programs that started and ended in the last minute.
- Corrected in the report: the free memory of your PC was read after the crash, when the sandbox's memory was free again; it is now from before. vGPU is no longer advised against when nothing points at graphics. A blue screen in the sandbox is no longer followed by "no blue screen was logged". After a blue screen in the sandbox, a heartbeat older than two minutes is left out.

### Long commands
- An agent's command line (a long first prompt) reaches the sandbox's session host by standard input, no longer as an argument that was quoted a second time. Before, a prompt that was fine by itself could make the host's own command line longer than Windows allows, and the session did not start.
- `sandbox exec` works with commands longer than cmd.exe accepts (8,191 characters): a program (`.exe`, `.com`) is then started without cmd.exe and gets its arguments whole. Git's `bash` and `sh` get theirs through the launcher. A batch file, a cmd builtin or another Git Bash tool (`grep`, `sed`) still goes to cmd.exe, which answers "The command line is too long." as it does on any Windows.
- A name in a project's `.vscode/extensions.json` with a publisher or extension part over 100 characters is left out. Before, a project file could put a name of any length on VS Code's command line.

### Less load and fewer stalls
None of these is a proven fix for the freezes.
- The sandbox no longer starts a program every few seconds to look for new events (process audit, crash and error log): one watcher is told of them by Windows.
- The sandbox daemon no longer waits on the data folder for what its timers read and write (the conversation of a new session, project status, service sign-ins), or when it starts a session.
- The daemon's log now says which work blocked it, and how much of that time was its own CPU.

### Agents
- Headroom now runs lossless (`--lossless`), so Claude Code's answers stream again. By default it cut rows out of long tool output and, for every request that carried such a cut, held the whole answer back until the model had finished (1,419 of 5,135 requests in one evening). Under a test load of 24 requests from 6 clients: first byte at the 90th percentile 2.68 s before, 0.64 s now; answers held back 11 before, 0 now. It also saves less: 1.21 % of request size in that test instead of 3.75 %.

### Sessions
- What you type right after a session restarts reaches the new agent. Before, the new screen could show a moment before input was switched over, and keys typed then were lost.

### Launch
- A launch right after closing a sandbox waits until the old one has given its memory back (30 seconds at most). On Windows builds that name the sandbox's memory process `vmmemSandbox` it never waited, because it looked for another name.

## 1.43.0 (2026-12-23)

### Freezes
- Git Bash in the sandbox gets a repaired runtime (`msys-2.0.dll`, built from Git for Windows' own source with a small patch). With Git's own one, every process that bash forks was given the whole command line of its parent again, up to 32,767 characters, although it never reads it; now it gets at most 8,190. This is the likely step at which long commands hang: in the one test with 29,500 characters, Git's own runtime froze the sandbox and a first build of the repair did not. Why Windows hangs there is still not known.
- That also helps where the launcher of 1.42.5 does not see the command: `bash` or `sh` started inside Git Bash, git aliases, VS Code's terminal. Only the forks are shorter there: the first start of each program from inside Git Bash still gets its whole line, up to about 30,000 characters, and whether that can hang is not known.
- Each boot puts the repaired runtime into its own copy of Git and starts bash with it once; when that fails, Git's own is used. The kept Git and your PC's Git are never changed. It is only for Git 2.56.1 (both releases): another version keeps its own runtime, and the boot log says so. `uname -r` ends in other characters than before.
- Separately, not known to have a part in the freezes: a word of more than about 8,186 characters given to a Git Bash program by a Windows program is no longer cut off without a word, and a quoted word is no longer looked up as a file name first.
- A freeze now names its suspects. The sandbox's recorder notes every program it sees start: when, by which program, the real length and the form of its command line (`-c ...; 412 lines; heredoc`, never its text), and when and how it ended. Your PC gets this over TCP every 10 seconds, so before shared folders stop. When they stop, the verdict lists the programs that started in the 3 minutes before and had not ended, the longest command line first. This does not stop freezes: it shows what to look at.
- A long freeze no longer pushes out how it began. While nothing changes, the sandbox and your PC write one line a minute, later one every 10 minutes, instead of one every second. Each freeze also gets a log of its own on your PC with the minutes before it, its start and what came after (about 1 MB at most). The newest 20 of each project stay, and short stalls cannot push them out. A sandbox that develops this tool finds the last 3 in `C:\AgentLaunch\pc-logs\freezes`.
- The recorder names the right step of a file operation that hangs. It could show the last step of the one before.
- A sandbox that crashed, hung or lost its network leaves a freeze record too; one you close does not. A clock that is set, or a restart of the background sync, no longer splits or hides a freeze.
- A sandbox that develops this tool gets the crash reports and freezes of its own data folder only. It used to get the crash reports of every project.
- New command `sandbox freeze-report` (also on the Logs page): the last freeze with its suspects, and all recorded freezes compared. It also reads logs from before this version, which have no lengths.

### Fixes
- The menu's Sandbox section opens at once: it no longer waits for a registry look-up, which could hold up the keys for seconds.
- Programs a sandbox made while very many files changed at once now get the "from the internet" mark too. Windows drops file names then, and such programs stayed unmarked; the project is now searched for them once it has gone quiet (after 10 minutes at the latest) and when the sandbox closes.
- The PC and a running sandbox touch fewer of each other's files: one folder watch per project instead of two, the Sandbox page reads the time of the sandbox's last heartbeat instead of sending a request every few seconds (it shows how old an old one is), and forwarded ports look the sandbox's address up once.

### Git on the sandbox's own disk
- Git, its bash and its Unix tools run from the sandbox's own disk (`C:\nvm\tools\git`), so fewer programs run over the shared folder. `C:\AgentData\tools\git` stays the kept Git: each boot copies Git's own folders from it (about 8 seconds, beside the other steps) and uses the copy only when every file matches. Otherwise Git runs from the kept folder as before, and the boot summary says why.
- `git config --system` still writes to the kept Git, so the setting lasts. Other files put into Git's folders (`/`, `/etc`, `/usr/bin` in Git Bash) now go with the sandbox.
- HTTPS clone, fetch and push work again with a recent Git copied from your PC: its certificate path (`ucrt64`) was not corrected, only the older `mingw64` one. The `openssl` command is back for the same reason.

## 1.42.5 (2026-12-22)

### Freezes
- Git Bash no longer gets a command line of more than 8,000 characters from the programs that start it: Claude Code, and every program that finds `bash` or `sh` on PATH outside Git Bash. A line of 26,600 characters made Git Bash hang, also in a plain Windows Sandbox, and here all shared folders then stopped. A small program in front of Git Bash takes the long line and hands the command over in a private file. This goes around the hang; its cause inside Git Bash is not found yet, and it is not yet confirmed with a real long command. Still open: a very long command that Git Bash itself, or a program started from it, hands to another Git Bash.
- A long argument now reaches Git Bash whole. Before, everything behind about 8,186 characters was cut off without a word.

## 1.42.4 (2026-12-22)

### Freezes
- The freeze recorder reaches your PC now. Since 1.42.3 your PC never asked the sandbox at all, because a check turned every address down, so a freeze left no record on it. This does not stop freezes: it records what stopped.
- When your PC cannot reach the recorder, `host-flight-<data>.log` says why.

## 1.42.3 (2026-12-22)

### Clipboard
- A paste in the sandbox gives your PC's newest text or nothing, not an older copy (only a second paste within a few hundredths of a second can repeat the last one). The sandbox no longer keeps your PC's text: each paste asks for it, while the sandbox window is in front. Before, the text went in after you switched to the window, so a quick first paste gave nothing or the copy from before.
- Copied text no longer goes through files in a shared folder, which both sides checked all the time. The two sides have a connection of their own, with a new token for every launch, that only your PC can reach.
- When your PC does not answer within a second, or its helper does not run, a paste of its text gives nothing and the log says why. Copy and paste inside the sandbox goes on.
- A sandbox that is still running from before this update copies nothing until you close it and start it again; the watcher's log says so.
- The text clipboard now needs `sandbox.networking`. With networking off nothing is copied, and the launch says so.

### Background programs on your PC
- Every launch gets its own background sync, also when the one before it is still finishing, hangs or was ended. Before, a launch that found the old one finishing started none, and the sandbox ran without clipboard, history copy, audit and git-hook guard.
- A background sync ends when its sandbox is gone, also when that was closed and started again within a minute; its last work never touches what a newer launch put in the data folder.
- When the background sync stops while the sandbox runs, `sandbox status`, the menu and the web UI say so; `sandbox start` starts it again.
- A second web UI server ends at once instead of staying behind without a port, and one that does not answer stays reachable for `sandbox web stop`.
- `sandbox repair` no longer removes the record of a background sync that runs, finds the ones left behind, and ends a program only when its start time matches the record.
- The logs of the background sync and the web UI have a line at the start and at the end: process, version, launch and why it ended.
- One launch at a time for all data folders: Windows runs one sandbox.

### Unreal and MSVC builds
- Unreal builds in the workspace no longer get `.lib` and `.dll` files full of zeros (CVT1107, LNK1107, LNK1123). The sandbox's stand-in for `link.exe` crashed under Unreal Build Accelerator (error 9666), and UnrealBuildTool's second try then linked straight into the shared folder. It now runs under the accelerator, and links locally and copies back for every other caller, UnrealBuildTool included.
- A link whose result cannot be copied back whole now fails with a message instead of passing with a damaged file.
- Files the linker adds by itself (`.exp` beside an import library, `.alt.*`) are copied back too.
- Every boot checks the stand-in in each MSVC version folder and repairs it, without building it again when it is right. If it cannot be built, the boot summary says so.

### Added
- A flight recorder for freezes. The sandbox times its folders, process starts and Windows files each on a thread of its own, and your PC asks it over TCP what it sees, so the answer does not depend on a mapped folder (`host-flight-<data>.log`, quoted in the crash report). It adds one inbound rule, `AgentSandbox-Recorder`, only with attach and networking on.
- Who connects to a session, leaves and resizes is logged (the kind only, never an address or token).

## 1.42.2 (2026-12-22)

### Agent accounts
- `agent-account`, `claude-<name>` and `claude-user` work: their program was never copied into the sandbox, so every one of them failed with "Cannot find module".
- Switching accounts never loses a login. The sandbox's login is saved to the account it belongs to (by its account ID or e-mail, or unchanged tokens), and a login that is nobody's is kept as `kept-1` instead of overwriting another. Using the account that is already active no longer puts older tokens back.
- A switch replaces only the login: MCP server sign-ins stay.
- The account commands work in Git Bash and in Claude's Bash tool.
- A token pasted over several lines is joined, or refused with a message; it is never saved cut off.
- `claude-<name>` says before it starts that `/login` and `/logout` there act on the main login.

### Fixes
- The .NET SDK 9.0.3xx for Visual Studio's MSBuild now installs; it never did (PowerShell refused the script's name).
- A starting sandbox is only closed and retried smaller when the memory Windows refused was a sandbox's (the same VM also lost its shared folders, or no sandbox VM is left), so another VM's error (WSL, Docker) no longer closes a healthy one. The refusal is also recognised on non-English Windows.
- A session's PATH keeps folders that do not exist yet, so a tool installed later is found.
- pnpm's settings (store on the sandbox disk, hoisted layout) are written again; the sandbox looked for them in the wrong folder.
- claude-mem: one damaged side database (the vector store) no longer stops the memory database from being saved. The stored copy is kept, the damaged one is renamed to `.corrupt-<number>`, and the warning comes once.

### Claude
- **Plugins and settings you change inside the sandbox now survive a restart.** Installed, enabled and disabled plugins, their marketplaces and `env` keys of `settings.json` were replaced by your PC's copy at every boot. They are now merged key by key: what you changed inside wins, everything else still follows your PC.
- One plugin from two marketplaces is no longer on twice, a plugin whose files are missing is left off, and a marketplace of uploaded plugins recorded under another user's home is pointed at its copy.

### npm, pnpm, yarn and the agents
- **Arguments reach the tool as written.** The npm shim passed them through cmd.exe: `react@^18` lost its `^`, `a&b` ran `b` as a command and `a>=2` wrote a file. npm, pnpm and yarn now start node with their script directly. The agent commands (now a `.exe` for npm agents too, and used by Git Bash) do the same, also for the install on first use and `update`.
- **The pnpm and yarn shims are used.** `tools\bin` came before them on PATH, so pnpm and yarn workspaces got no local `node_modules` and their installs took no heavy-I/O slot.
- A downloaded Claude update that waits for the next session start no longer sends arguments through a batch file.
- **Ctrl+C during an agent's first install or `update` ends it.** cmd could ask "Terminate batch job (Y/N)?", carry on and start the agent you had just cancelled. No batch file is on that path now, and nothing starts after a cancel.

## 1.42.1 (2026-12-22)

### Web UI
- A flood of requests that leaves the Windows lookup helper unanswered can no longer lock you, the owner, out of your own web server. An unanswered lookup is no longer treated as another account, and is asked again on the next request.

### Headroom
- Its log stays under 20 MB while the proxy runs, not only when it starts (checked every minute, two older copies kept).
- The Kompress compressor, which needs a model download and could not work offline, is left out, and subscription usage polling is off. This removes about 200 warning lines per boot.

### Development
- **Releases:** `npm run release:patch` / `release:minor` / `release:major` also bump the three AssemblyInfo.cs files and date the "## Unreleased" heading.
- **Tests:** the live-daemon suite no longer fails under load because of short time limits.
- **Docs:** separate rules for outside contributors and for maintainers and agents; finished December plans marked done; the plan for builds in every language added.

## 1.42.0 (2026-12-22)

### Starting a sandbox
- **The sandbox's own helpers start faster.** Once the sandbox is ready, its .NET helpers are compiled ahead of time in the background, so each call starts about 2-3 times faster (for example `vswhere` 122 -> 53 ms). It runs at idle priority, skips when memory is low, and turns off with `sandbox.nativeImages`.

### Git
- **`sandbox git push [--force]`** pushes the current branch from the PC with your own sign-in and without running the repo's hooks. Only https, to github.com or a host you trust. A force push is force-with-lease and asks you to type the branch name exactly.
- A typed confirmation (`--confirm`) is now case-sensitive, so a branch named `Main` can be confirmed.
- The log page finds unpushed commits faster when the history is a straight line.

### When work goes quiet
- **Merged, clean worktrees are removed.** 2 minutes after a project's last session ends, a worktree under `.worktrees` is removed only when its branch is merged into the local default branch, nothing in it is uncommitted (ignored files keep it too, except whole build folders such as `node_modules`, `dist` or `target`), no stash names it, no session, running program or local bind uses it, the build disk has no folder bound there and its Git index is more than 2 hours old. The branch is kept, and nothing is removed while the sandbox closes. On by default (`sandbox.removeMergedWorktrees`); a project file can only turn it off.
- **Project repos are tidied.** 2 minutes after a project's last session ends, and before an orderly close (`sandbox stop`, a headless idle shutdown), `git gc --auto` runs at low priority in each project repo that has a `.git` folder and full Git access, one at a time, for at most 60 s (30 s while closing). On by default (`sandbox.gitGcWhenQuiet`); only you can set it.

### Builds and folders
- **Package installs on the mapped share take turns.** `npm`, `pnpm`, `yarn` and `bun` `install`, `ci`, `add`, `remove`, `update`, `dedupe` and `link` wait for a heavy-I/O slot (`%TEMP%\wsbx-heavy-1.lock` or `-2.lock`, the same ones `npm test` and agents use), so several installs no longer pile up on the share. Other commands, and installs outside the mapped folders, never wait. After 10 minutes (`AGENT_HEAVY_WAIT_MS`) an install runs anyway, and it says what it is waiting for.

## 1.41.0 (2026-12-22)

### Starting a sandbox
- **A sandbox with vGPU always starts, at the biggest size Windows accepts.** The launch sizes from the memory Windows can hand out now (its own counters; `os.freemem()` when they cannot be read), read by one PowerShell run started at the beginning of the launch, beside the other preparation. When the last sandbox closed under 2 minutes ago, the launch first waits up to 30 s for that VM's memory to come back and says so.
  - The first start on a PC is at most the free memory minus 6 GB, as before. A learned size is never more than the free memory minus 4 GB (the vGPU reserve), so probing upward cannot starve the PC, and a start that was small because of the ask never lowers the learned ratio.
  - A refused start is retried about 8 % smaller until it starts (within 4 minutes, down to 4 GB), not 3 times by 2 GB.
  - The size that worked and the size that was refused are kept as ratios of the free memory (`vgpu-start-ratio.json`, replacing `vgpu-start-size.json`): the next launch is 3 % bigger, never at or above a refusal, and a refusal is forgotten after 3 days.
  - A failed start is reported as "did not start" with the size asked and the free memory (no "did not run out of memory" line). A "last seen" stamp from before the sandbox's own launch, and events hours after the last sighting, are ignored.
  - The host memory log gets the version, the size asked, the free memory and the 5 biggest programs by private bytes at launch and when this PC runs low.
- PATH for programs the daemon starts (`sandbox exec`, agent sessions) is compacted: `%VAR%` expanded, duplicates and missing folders dropped, order kept, and a warning in the log (naming the longest folders) when it passes 8000 characters, because cmd.exe stops finding programs past 8191. The self-test daemon no longer writes the machine PATH (each run left a temp folder in it).

### Agents
- **Agents are told the real disk numbers, and Claude's file tools stay off C:.** Claude's managed settings gain hooks run by the new `AgentNotice.exe`:
  - Every session and subagent starts with live free space for C: (the sandbox's own disk) and the mapped folders, and is told that bare `df`/`Get-PSDrive` show C:'s numbers for every drive (ask `df -h <folder>`).
  - After a shell command, the hygiene watch's low-disk warning (fastest-growing folder) and the programs an agent left idle for 2 h or more are reported once.
  - With `sandbox.keepAgentsInProjects` (on), Write/Edit/MultiEdit/NotebookEdit are refused outside project folders, `C:\AgentData` (not `secrets\`), `%TEMP%`, `C:\nvm\work`, `C:\nvm\cargo-target` and `C:\nvm\msbuild`.
  - The sandbox guide gains a disk line and now says to use `C:\nvm\work\<project>` for what cannot live on a mapped folder. A broken hook never blocks the agent.
- **Claude settings.** A real form for Claude Code's settings at two levels, with `sandbox claude-settings` (show, get, set, unset, allow, ask, deny, edit), Agents > Claude settings in the menu and the web UI: your sandbox's own settings (kept on this PC and merged over your PC's `settings.json` at every start, and into a running sandbox at once) and a project's `.claude/settings.json` or `settings.local.json`. Every row shows where its value comes from and what wins; what the sandbox's managed settings set is locked. The fields come from Claude Code's published schema (model suggestions, permission rules, variables, hooks, status line, attribution ...), values are checked and written atomically, unknown keys stay as they are, and secrets are never written into a settings file. See docs/configuration.md#claude-settings.
- **Perplexity app sign-in from this PC, kept between sandboxes.** The app keeps its sign-in in Windows Credential Manager (not in cookies), so the old cookie path kept nothing that signs in. Now `accounts.perplexityapp.share` keeps those entries between sandboxes, and the new `accounts.perplexityapp.fromPc` (default off; a project file can only turn it off) also copies this PC's: only the app's four kinds of entries (`auth/session`, `auth/accounts`, `auth/account/<uuid>`, `device/identity`, service `perplexity-windows`) and its `auth-accounts.json`, read-only on the PC. A copy never overwrites a newer sign-in a sandbox kept. See docs/agents-web.md.

### Git
- **`sandbox git`: a project's changes, history, files and blame, staging and commits, on this PC** (the shared core for the web and menu pages that follow). Git never reads the project's config, hooks or filter drivers (the repo belongs to the sandbox): every call runs in a host-owned shadow git dir that borrows the project's objects, with refs copied by this tool's own code.
  - Commits skip the repo's hooks, are signed only with your PC's own signing setup (else unsigned), and start from `MERGE_MSG`, `SQUASH_MSG`, a fresh `COMMIT_EDITMSG` or the commit template.
  - New `git.*` settings: saved identities, the identity each project commits as, trusted push hosts.
  - The agent guide tells agents to write a prepared message to `.git/COMMIT_EDITMSG`. See docs/git.md.

### Web terminal
- No more blank flashes or repeated chat. ptyhost marks each resize in its replay. A reconnect or reload replays the session into a hidden terminal at the sizes it was written at and shows the result in one go, so the page ends up exactly as the live page looked. The chat no longer repeats after the window was resized.
- No more blinking. A reconnect (and coming back to the page) keeps the old screen up until the new one is complete, the terminal stays alive when you leave its page, the cursor no longer blinks, output is drawn once per frame, WebGL loads after the first output and gives up for good after two context losses, clicking into the terminal no longer resizes the session, and Windows' ConPTY clear-then-repaint no longer flashes.
- Keys: Shift+Enter is a newline in Claude Code's prompt, Ctrl+C is sent like in a local terminal (a selection still copies), and the page takes no key while the terminal has focus.
- ptyhost tells a viewer when the replay ends, writes queued output in one go (a program printing line by line costs far less CPU), and drops a viewer by queued bytes, not only frames.

### Builds and folders
- npm, pnpm, yarn and bun workspaces and `file:` dependencies now install in projects on the mapped share. An install verb in a workspace root (or with a local-path dependency) first shows the root `node_modules` from a local folder (`C:\nvm\local-binds`; with the build disk on the code puts it there instead, which is not yet measured) through the bind filter, where links work (for pnpm and bun also each workspace member's own `node_modules`, found by the shared `WorkspaceMembers.cs`); nothing is written to the share and the PC keeps its own `node_modules`. `npm.exe`, `pnpm.exe`, `yarn.exe` and `bun.exe` shims (`tools\shims\node-pm`, `NodePmShim.cs`) decide this from the project's shape; every other command passes straight through. `AGENT_NODE_BIND=0` turns it off. An install a lifecycle script starts inside an install does not bind again (`SANDBOX_NODEPM_SHIM=1`). Workspace patterns that leave the workspace (`..`, an absolute path) are ignored. `BuildDisk.exe` gets the `bind-local` verb (at most 500 recorded binds).
- Visual Studio's own `MSBuild.exe` opens SDK-style .NET projects (such as net48 exes) again; it stopped with MSB4276. The sandbox gives it a small SDK resolver of its own (`SandboxSdkResolver.dll`, loaded through a new folder under `MSBuild\Current\Bin\SdkResolvers`: no Visual Studio file changes, no environment variable, so `dotnet build` and Unreal's build scripts are not affected). It picks an installed .NET SDK that works with Visual Studio 2022's MSBuild 17.14, honours `global.json` (version, `rollForward`, `allowPrerelease`), and says clearly when none fits (for example "SDK 10.0.401 needs MSBuild 18"). The newest SDK needs MSBuild 18, so when Visual Studio is installed the sandbox also installs the SDK band `9.0.3xx` in the background (about 250 MB, once, with a line in the boot log); `dotnet build` keeps using the newest SDK unless `global.json` says otherwise.
- Build disk: a process list that cannot be read counts as "a build may be running" (folders wait instead of moving), a folder written in the last 60 s is not moved to the disk, and Binaries are copied back only when quiet for 60 s. A `dotnet` process counts as a build when its command line (one CIM query, only when a dotnet runs) holds UnrealBuildTool (UE 5.x runs `dotnet UnrealBuildTool.dll`), MSBuild or `build`/`test`/`publish`; an idle MSBuild node or a language server does not.
- Link shim: when the parent is `dotnet.exe`, its command line is read (only then) and links pass straight through when it runs `UnrealBuildTool.dll`.

### Going back to an older version
- Going back from an elevated window of another account than the one signed in (an admin's over-the-shoulder prompt) no longer copies or checks the admin's settings: that step is skipped with a warning and `Each user: run sandbox-rescue -Settings once.`, as the installer does.

## 1.40.0 (2026-12-21)

- .NET Framework tests (net48) run in project folders: `.dll` files there no longer get the "from the internet" mark, which made .NET Framework refuse to load them (the tests ran 0 tests and passed). Every other risky file type keeps the mark.
- Typing `.\claude` (a relative path) in cmd runs Claude instead of printing the usage; the link shim checks for a mapped folder first, so links outside them pay nothing extra.
- **A hung or forgotten program in a live agent session is ended, and the disk is watched.** `hygiene.exe` (60 s scan, one process snapshot) ends an orphaned program whose whole tree has been idle for 60 minutes (never one with a listening port or a window, a shared server, a console host or a working tree) and logs why in `hygiene.log`; idle-for-2-hours programs are only reported. Below 8 GB free on C: the folders that grow are named; below 4 GB only old temp files, crash dumps and download caches are cleaned. Debuggers (and the programs they debug), watchers and builds are never ended, only reported, and so is a shell that has polled in a loop for 2 hours (more than 20 programs a minute). The agent guide tells agents not to wait in `until ... sleep` loops. A headless sandbox now stays up while an agent runs in a Windows Terminal tab. See docs/troubleshooting.md#hung-or-forgotten-programs-and-the-disk.

## 1.39.0 (2026-12-21)

- **Builds work in project folders for every language.** link.exe wrote files full of zeros on mapped folders (MSBuild C++ said "succeeded" with an empty exe, CMake + cl failed to configure, pip and uv C extensions failed): a small shim in the sandbox's own MSVC copies links locally and copies the results back (UnrealBuildTool's links pass straight through; `AGENT_LINK_SHIM=0` turns it off).
- MSVC Debug programs start: the debug runtime (`ucrtbased.dll`, `VCRUNTIME140D.dll`) from the kept Visual Studio is on PATH, and the portable MSVC now downloads it too (an existing portable tree fetches just those few MB once).
- Rust that is already installed is wired for every project: cargo links with lld (no more os error 1392 on mapped folders) and builds into a local target, chosen on each run (the build disk when it is ready, otherwise `C:\nvm`); the boot no longer waits for the build disk.
- Small hand-made wrapper scripts in `tools\bin` named cargo, python, pip, node, npm or npx are renamed to `<name>.disabled` at boot, because they shadow the sandbox's own tools (rename one back to undo); programs (`.exe`) there are only reported.
- Python: pip's cache (`PIP_CACHE_DIR`) is kept on the data disk, uv copies instead of linking (`UV_LINK_MODE=copy`) and uses the installed Python (`UV_PYTHON_PREFERENCE=system`), downloading one only when a project asks for a version that is not installed.
- Node package managers in project folders: pnpm 9 and 11 install there (store in `C:\nvm\pnpm-store`, copies instead of links; pnpm 11's SQLite store failed on mapped folders), npm no longer warns about `node-linker`, yarn's download cache is kept between sandboxes, and bun saves its lockfile through a small shim that resolves it on the sandbox disk (`AGENT_BUN_SHIM=0` turns it off). Links between workspace members (`workspace:*`) still need a folder on `C:\`.
- OpenCode's data folder (`XDG_DATA_HOME`) is set for OpenCode only, not for every program in the sandbox.
- claude-mem saves: a restore that never ran or failed blocks saves (not only a failed one), a database you shrank on purpose (claude-mem cleaning up) is still saved, and a save that is refused is shown in the boot summary or console, not only in the log. A cut-off save no longer leaves a stale log beside the new database, and a stuck backup no longer blocks the next save.
- Syncing claude-mem on your PC no longer discards the newest finished save after a cut-off.
- Git for Windows: the PortableGit the sandbox installs is a fixed 2.x release with a checksum, an unreadable `uname` keeps the current Git instead of downloading again on every boot, the check is remembered per Git build, and an old Git copy is deleted in the background.
- VC++ runtime: one bad or unreadable installer is skipped (the newest good one is used), versions are remembered per installer, and the graphics-card names are cached until the adapters change (no PowerShell start on a normal boot).
- Tests: a lane that crashes after its suites passed fails the run, `--affected` on master compares with origin/master, scripts count as covered only by a suite that runs them, and a suite that runs a program must declare it. Lanes are limited by free memory.
- `sandbox history` drops an agent prompt from the end of the command line, not an option's value that equals it.
- **Claude's auto mode knows it is in a sandbox** (`provisioning.claude.autoModeSandboxContext`, default on): the managed settings carry `autoMode.environment` and `autoMode.allow` so local merges, worktree removal, cleanup in the project and `%TEMP%`, and ending the agent's own processes stop asking. The text names the persistent places from the launch's real mappings (project folders, `C:\AgentData`, every mapped PC folder such as `F:\`, `C:\PcInstalls` and `sandbox.folders`, all the owner's real folders); the delete rule covers only what the agent created and build output, never uncommitted or tracked work or `git clean`; branch delete is limited to merged branches. Pushing is not covered; a project file cannot turn it on.
- Faster boot: the first agent session no longer waits for the Headroom proxy. If it is not up yet, the first session talks to the API directly and the managed settings are rewritten when Headroom answers, so later sessions use it.
- Faster boot: a cached Claude Code starts at once; the newer release downloads in the background and is put in place at the next session start or boot (`provisioning.updateAgents` still switches it off). The boot writes `run\agent-checked.json`, so the first session does not check for updates a second time.
- Faster boot: app shortcuts (and Unity Hub's) and the GitHub login no longer freeze the boot while their programs run; three files left the blocking-work list.
- Faster boot: Bun, Deno and uv, already installed, run without taking one of the install slots; PATH order is unchanged (CLI tools too, when every tool they need is there).
- `logon-hit.txt` now has a time for each step before the guest starts (trust, tools build, CPU cap, paging file), so the next boot shows where those seconds go.
- Agent updates are swapped in safely: the old program moves aside first and comes back if the new one cannot go in; the managed settings are written atomically.
- Unity: the step runs only when a Unity project is open or an editor is installed; its skills sync once per CLI version; a Hub download that answered 404 is not retried every boot.
- **Closing an agent's terminal ends everything it started** (new setting `sandbox.endSessionProcesses`, default on, plus the settings the next hygiene packages use: `strayProcessMinutes`, `idleProcessNoticeMinutes`, `diskWarnGb`, `diskCleanGb`, `keepAgentsInProjects`). Each session gets its own Windows job that the kernel closes when the session ends, the tab is closed or the agent is killed: leftover bash, python, PowerShell and detached programs end with it. `claude`, `codex` ... typed in Windows Terminal, PowerShell or Git Bash go through it too (and so join the agents' memory job). Dev servers end with their session; `sbx-db` databases keep running, and sccache's server is started at boot outside every job (a shared server started by hand ends with its session, and the log names it). A program with a visible window (an editor the agent opened) keeps running with everything it started, and the rest of the session ends at once (nothing waits); MSBuild nodes and Gradle daemons are per session; Git Bash `claude` no longer forks `cygpath`. `claude`, `codex` ... in cmd and PowerShell now start a small `claude.exe` (a copy of jobrun) instead of the batch file, so Ctrl+C never raises cmd's "Terminate batch job (Y/N)?" question (it repeated while the key was held). A program that asks to break away from its job (`CREATE_BREAKAWAY_FROM_JOB`) now fails with "Access is denied" in terminal tabs too. `diskWarnGb`, `diskCleanGb` and `keepAgentsInProjects` only take effect with the next hygiene packages. See docs/troubleshooting.md#programs-an-agent-leaves-running.
- **Build disk, PC side (off by default):** `storage.buildDisk` (`enabled`, `maxGb`, `minFreeGb`, `folders`, `copyBinaries`) maps one folder for a disk image the sandbox makes and mounts; this PC never opens it. `sandbox build-disk` shows it, `sandbox build-disk reset` deletes it; `sandbox status` has a Build disk row. A project file cannot turn it on.
- **Build disk, reviewed:** a new image is sized to leave `minFreeGb` free; the launch and `sandbox status` warn when the PC drive is nearly full or the file is over 80 % of its limit; `sandbox build-disk` and `status` only show the current sandbox's word (the launch clears the last one); `storage move` leaves the image out; reset no longer needs the contained-storage check.
- **Build disk, second review:** the cleanup after an unclean end runs in the background (the boot no longer waits for it); a folder is never moved to the disk, and Binaries never copied back, while a build program runs; one `git ls-files` answers all folders of a repository and is remembered while its index is unchanged. If you made the build disk file before this release, reset it once (`sandbox build-disk reset`) so it gets the new size limit.
- **Build disk, reviewed:** binds happen before the first session can build; recovery runs beside the toolchains and a dirty disk is checked in the background; the disk is flushed only after a write, with a state record that is never ahead of the data; copy back never overwrites newer files, copies each Binaries folder whole and only after a build; a slow or offline disk is never deleted; a new file is sized to leave minFreeGb free and copying pauses when the PC drive is nearly full.
- **Small fixes:** old download leftovers are swept, jobrun never guesses the program to run, a failed viewer drop no longer ends ptyhost, and the web server honours `br;q=0`.
- Type `auto` for any number setting, in the menu, on the command line and in the web. Where the setting takes it, `"auto"` is stored; otherwise (`sandbox.maxMemoryMb` ...) the default is put back. Unset numbers read `auto (default: 128 GB)`.
- Recommended settings: `sandbox config recommend` (and Settings > General) looks at this PC, lists what to change and why, and applies what you pick.
- Reset to defaults: `sandbox config defaults` (and Settings) puts one setting, a category or everything back, after showing the list. Both keep your old file as `config.json.bak-<time>` (5 kept).

- **Going back to an older version works, whatever state the program is in.** `sandbox versions` lists every release from 1.7.0 on (and the ones on this PC); `sandbox update --version x.y.z` installs one, `--pick` asks; `--rollback` goes back to the version before even when the last update was not made by the updater. Every switch keeps a copy of the installer, and `sandbox-rescue` (also `install.ps1 -Rescue`) switches versions without running any installed one.
- Installing a version below the newest turns automatic updates off and holds it there; only `sandbox update` (or the newest version) ends the hold and puts automatic updates back. A switch stops the web UI and watcher of the version it leaves.
- Your settings across versions: config.json and migrations.json are copied before every switch; an older version that refuses newer settings is offered the settings you had with it, with only the refused settings taken out (every protection you set stays). Nothing is deleted.
- A hold ends by itself when a newer version than the held one runs; it is written before the switch and undone if the switch fails. Going back while a sandbox runs is refused unless `--force`. `sandbox-rescue -Settings` fixes your settings without admin; an all-users install skips the settings step for another account. A hold that another account ends (the update task) leaves your settings for you: your next start puts the full `config.json` back. A switch from the web UI hands the web server over: it exits and a waiter starts `web start` of the new version, also for versions older than 1.39.
- 1.37.0 has the same launch bug as 1.38.0 (a memory limit with vGPU): go back to 1.36.0, or on to 1.38.1 or newer.
- Web UI: a header with the sandbox's state and its actions, a sidebar of eight places with tabs, light and dark colours that follow Windows, keyboard shortcuts (press ?), a smaller first load (the terminal loads only on its page), and an operation now refreshes only what it changed.
- Web UI pages: facts are rows, a long description sits behind a "?", an item's extra lines behind "Show more", rarely needed rows behind "Show N advanced", two-column pages (`pane`), long lists load as you scroll (`more`), one filled button per page (`primary`), a failed query shows an error row instead of hiding the page, questions say what happens and end in the verb, errors stay until closed. Settings, forms and the palette load when first used (first load 853 KB instead of 1.83 MB). The menu shows an item's `short` line as its hint and lists advanced items last.
- `data clean all` without a terminal now needs `--confirm all`: `--yes` no longer answers a confirmation that asks for a typed word (a wrong word refuses).

## 1.38.2 (2026-12-21)

- The vGPU start retry is sturdier: the size that worked is remembered with the free memory from before the start, so the next launch really uses it. A retry waits until the failed start has fully closed. Only a real memory refusal (Hyper-V 3275 or 3122) retries; other restore errors no longer shrink the sandbox. Watching stops after 45 seconds, says what it is doing, and no longer freezes the terminal.

## 1.38.1 (2026-12-21)

- Sandboxes start again on PCs with vGPU and a large memory limit (1.38.0 asked Windows for more memory than it could map at start, and answered "not enough resources"). With vGPU the size now follows the memory free at launch (minus 6 GB); a start that Windows still refuses is retried 2 GB smaller, up to 3 times, and the size that worked is remembered. Without vGPU nothing changes.
- The crash report names the cause when Hyper-V could not allocate the VM's memory.
- `sandbox config set sandbox.maxMemoryMb auto` explains that `auto` only works for `sandbox.memoryMb`.

## 1.38.0 (2026-12-20)

- Unreal builds: the VC++ runtime follows the newest installer (kept or the engine's), vctip.exe is removed from the kept Visual Studio, and the boot summary names the GPU.
- Git Bash upgraded at boot when its runtime is older than 3.6: `rm -rf`, `sed -i`, `mv` and `rmdir` work on mapped folders again.
- Web UI: other people sign in on this PC with a name and password you give them (`sandbox web user-add`, Remote access > Web users); the Windows named-pipe sign-in is gone.
- claude-mem: a save cut off partway is recovered on the PC; agent prompts never stay in command history; importing settings asks before loosening folder mappings or network rules.
- **claude-mem saves are safer.** A session end saves at once; a failed restore or a much smaller database never
  replaces your stored one; a save cut off mid-replace is recovered at the next boot; restoring a backup keeps the vector
  store; SQLite backups finish under steady writes; the idle shutdown waits at most 2 minutes for the saves.

## 1.37.0 (2026-12-20)

- **The last sandbox's ending is explained:** closed on this PC, PC restarted, hung, or crashed (with the dump or report kept), and crash evidence survives the wipe.
- **Build outputs stay off the share.** Rust `targetDir: "auto"` is always the sandbox disk; MSBuild `obj\` goes to `C:\nvm\msbuild`; the daemon deletes the oldest local build folders when C: has under 8 GB free; the guest no longer trims the PC's own Unreal cache (`"pc"` mode).
- **Cargo uses every processor:** no `jobs` default, `linkSlots: "auto"` gates nothing with lld, and an old `[build] jobs` / `incremental = false` is removed from config.toml once (backup `config.toml.before-parity`).
- **Builds use every processor and more of your RAM.** `sandbox.cpuLimit` defaults to `"none"` (was 80; vGPU no longer lowers it), cargo and cmake job counts are no longer set (every core), `sandbox.maxMemoryPercent` 80 -> 90 and `sandbox.maxMemoryMb` 64 -> 128 GB, and your PC keeps the larger of `reserveHostMb` and 12.5 % of its RAM (was 25 %). Settings you wrote yourself stay as you set them. `scripts/bench/parity-bench.ps1` measures parallel builds ([docs/benchmark.md](docs/benchmark.md)).
- **No AI attribution, for every agent** (new setting `provisioning.git.attribution`, default off). Claude gets empty `attribution` and `includeCoAuthoredBy: false` in its managed settings, Aider its attribution variables, and a global git `commit-msg` hook removes Co-authored-by and "Generated with" lines of any agent (the repo's own hooks keep running). See docs/configuration.md#ai-attribution.
- **"Subagents at once" is 10 unless you set it** (the sandbox default; Claude's own limit is at least 20, set by Anthropic for your plan, and hit rate limits). Your number wins; `default` gives Claude's own limit. The text no longer says 20.
- **No Ctrl key stops an agent by accident.** In the sandbox window, `sandbox attach` and the web terminal, Ctrl+C,
  Ctrl+D, Ctrl+Z and Ctrl+\ are never sent to the agent (that cancelled its turn and its subagents); a hint points at Esc. A held key or a burst is one press, a focus report no longer ends "copied", and a Ctrl+C inside other typed text is taken out of it. Esc still
  interrupts Claude; the other Ctrl keys (Ctrl+R, Ctrl+O, Ctrl+A/E/W ...) pass through. Claude's Ctrl+X Ctrl+K ("stop all
  subagents") is unbound in its keybindings.json (merged, your own choice stays).
- **Ctrl+C copies and Ctrl+V pastes in the sandbox window** (Windows Terminal bindings added to new and existing
  installs; a key you bound or unbound yourself stays).

- **Clipboard bridge: faster and no lost copies.** Copies between this PC and the sandbox now take well under 100 ms
  each way (the helpers react to clipboard changes instead of checking every 150 ms). A copy in the sandbox is no
  longer lost when the PC has not taken the last one yet, a PC text sent while the helper restarts is kept, the
  sandbox clipboard turning into an image or file no longer blocks the next paste of the same text, and a late answer
  can no longer be mixed up with the next request. While the sandbox window is in front, a new copy on your PC goes in
  at once. The watcher log counts copies, refusals and failures.
- **Perplexity desktop app installs again.** Your PC now downloads its package straight from Microsoft's public Store
  servers (no Microsoft sign-in, no winget) instead of `winget download --source msstore`, which needs a signed-in
  account and failed, with a warning, on every boot. The app installs and starts in the sandbox.
- **Memory protection only at the very edge; the paging file grows like Windows'.** Builds no longer slow down in
  steps, take turns or wait for a burst gate (it fired on every normal compile wave). The paging file starts at up to
  8 GB (12 GB of C: kept free, no longer 26 GB) and grows by 4 GB when free commit falls under 12 %, while C: keeps
  10 GB free. Only under 8 % free commit do builds get below-normal priority, and under 3 % the biggest growing build
  waits until 6 %. The last-resort job limit keeps max(1 GB, 2 %) of headroom (was 1.5 GB / 3 %). The vGPU "gentle"
  profile (lower CPU cap, forced step 2, compiler cap) is gone. The PC watchdog no longer reacts to a busy CPU, and
  busy disks ask only for the priority hint. memgov and the heartbeat now measure memory also with
  `sandbox.pressureResponse` off (the setting only switches the edge actions).

## 1.36.0 (2026-12-20)

- **Web terminal on phones.** A finger drag scrolls the scrollback, the last row (the prompt) is no longer cut off
  under the key bar, and the key bar keeps full labels and scrolls sideways. Tapping a key no longer raises the phone
  keyboard or resizes the session. Smaller text, Larger text, Detach and End session sit behind a "..." menu on narrow
  screens.
- **Web terminal: view-only and gone sessions.** A view-only terminal says "View only", hides the key bar and does not
  open the keyboard. A session that is gone shows "This session has ended" instead of reconnecting forever on a blank
  screen; a terminal that gave up has a Reconnect button, and unlocking the phone or the network coming back retries
  (time spent asleep no longer counts towards giving up).
- **Web terminal opens at its final size** (no second, corrected size), and WebGL is used only on a real GPU.
- Web UI on a phone: after the phone sleeps (or Wi-Fi drops) for more than five minutes, the pages reconnect on unlock instead of giving up; "Reconnect paused" has a Try again button.
- Web UI: a paired device sees only the pages it can open (menu and search), and a page it cannot read says so calmly instead of showing a red error.
- Web UI: the terminal of a phone turned sideways has the burger menu instead of the desktop sidebar; notifications sit at the top on a phone, clear of the key bar.
- Web UI: "Claude environment" in the menu opens that page; Request an app opens GitHub in your own browser (not on the PC); the code to allow a device opens in a dialog with a countdown and the full certificate fingerprint, and closes when the device signs in.
- Web UI: touch buttons on session cards are at least 40 px with their words; pages the web does not have say so; the navigation button announces "Close navigation" when open.

- **Remote access stays up.** With LAN access on, the web server no longer exits after 20 minutes (5 without a
  sandbox) with no browser on the PC, so a phone can come back hours later.
- **A phone that only looks no longer resizes the session** for the desktop terminal: view-only devices never set its
  size.
- **The web app loads faster on slow Wi-Fi:** scripts and styles are sent compressed (about a quarter of the size), and
  the blank page shows "Loading...".
- **The web server no longer crashes when a second page opens a live page** (a subscription answered from the
  cache at once hit "Cannot access 'stop' before initialization"). The allow-device address no longer breaks inside the
  port on phones.
- **The Sessions page lists running sessions first**, ended ones after them.

## 1.35.0

- **Toolchain steps no longer freeze each other.** Version checks, signature checks, helper compiles, registry reads and
  big folder copies in the toolchain steps now run without blocking the other boot steps. A failed or killed robocopy
  is an error again, not a success.
- **Boot stays fast.** A lint rule now refuses blocking process and copy calls (`spawnSync`, `execSync`, `cpSync` and
  the sync wrappers) in the sandbox's boot and daemon code. Existing ones sit on a list that only shrinks.
- **Unity Hub downloads again.** The old installer address returned HTTP 404; the Hub now comes from
  `UnityHubSetup-x64.exe` (same signer check). The live watcher test waits up to 10 seconds under load.

## 1.34.0

- **Faster boot, part 2.** The session host, process audit, network step (firewall rules, gateway and DNS lookups),
  desktop look and browser policies no longer freeze the other boot steps, and the C# helpers compile in the background
  from the first second. The shell start-up PATH, Git's settings and the agent's PATH entry are set beside the other
  steps, and the agent's folders are written once. A step that waits for a lock no longer holds one of the three
  install slots, and the step that most others wait for starts first (Visual Studio no longer queues behind Git, Node
  and Python). An installed Unity Hub no longer downloads its installer, and the session daemon answers its first
  request at once while its helpers build in the background.
- **Godot.** `toolchains.godot` now installs Godot (the project's version, or a pinned one; the .NET build for a C#
  project) from godot-builds, checked against its SHA512-SUMS, into `tools\godot\<version>` with `godot` on PATH, a
  self-contained `editor_data`, Mesa for sandboxes without a GPU and optional export templates. A `project.godot` with a
  `.csproj` turns .NET on.
- **Dart SDK.** `toolchains.dart` now installs the Dart SDK (`stable`, `beta` or a pinned version) from dart-archive,
  checked against its published SHA-256, into `tools\dart\<version>` with `dart` on PATH and `PUB_CACHE` on the data
  disk. `auto` turns it on for a `pubspec.yaml` that is not a Flutter one.
- **Kotlin compiler.** `toolchains.java.kotlin: true` now installs `kotlinc` from JetBrains' latest GitHub release
  (sha256-checked) into `tools\kotlin\<version>`, with `KOTLIN_HOME` and `kotlinc` on PATH, instead of doing nothing.

## 1.33.0

- **Faster boot.** Claude's settings, skills and plugins are copied without freezing the rest of the boot, and only what
  changed is copied (about 20 s). On Unreal projects the Epic Games Launcher and DirectX install in the background
  after the agent starts (about 40 s). Boot step times are now each step's own: a step that waited says what held it
  up, and a call that froze every step is named in the log.
- **Your project files are safer from the sandbox.** A `.gitignore` the sandbox edits or adds never reaches your
  project (yours wins), so it cannot un-hide `.env` or key files. Files the sandbox deletes in the workspace view go to
  a trash folder beside the view (kept 14 days), and a pass that would delete more than a quarter of the project
  deletes nothing and says so. Folder deletes refuse a link anywhere on the path, and files the sandbox writes are
  read with a size limit. The docs now say plainly that git "readonly"/"none" is a wrapper, not a wall.
- **Menu and web UI fixes.** Detaching from a session (Ctrl+]) returns to the menu's session list instead of leaving
  it. Sessions of a closed or crashed sandbox are shown as ended in the menu and CLI (one launch-id filter, as the web
  already did). "Restart agents" acts on the highlighted session's project. A view-only web user now reads only the
  status pages (not accounts, the GitHub login, logs or the activity log), and the page limits count per person, so a
  viewer cannot push the owner's tabs out. Long error messages are cut to fit instead of leaving the web call
  waiting for ever, and an answer the page cannot read now fails its call.

## 1.32.0

- **Fewer sandbox crashes: Rust builds stay on the sandbox's own disk again.** The automatic paging file took about
  30 GB of the 40 GB sandbox disk, so Rust builds fell back to writing through the shared project folder; several at
  once stalled it (frozen terminals and File Explorer, then the sandbox closed). The paging file now leaves at least
  26 GB (or 65 %) of C: free, tied by a test to Rust's 25 GB check, and each checkout builds in its own folder on C:.
- **The memory log names the next crash.** Each line has free space on C: and how long writing to the shared logs
  folder took, with a warning under 3 GB free or when a write takes over 2 seconds.
- **Unreal shares this PC's derived data cache** (`derivedDataCache: "pc"`, the new default): the editor on the PC and
  the sandbox use one cache, and clearing it on the PC clears both. Kept caches have caps (`derivedDataCacheMaxGb` 20,
  `uv.cacheMaxGb` 10), trimmed at most once a day in the background, and **Clear Unreal cache** is in the CLI
  (`sandbox unreal clear-cache`), menu and web UI.
- **Several Claude accounts in one sandbox.** `claude-user add <name>` saves another account; `claude-user-<name>`
  starts Claude with it, sharing conversations and settings with the main login, so accounts can run in different tabs.
- **The web terminal works after the first view.** A late viewer gets the screen in small frames instead of one frame
  over the 1 MB limit, and a dropped view reconnects once.
- **"Is a sandbox running?" can say "I don't know".** When Windows' process list cannot be read, launch, repair and
  clean-ups stop with a message instead of acting on a running sandbox. A leftover watcher file from a reused process
  id no longer leaves a launch without its watcher.
- **Memory protection (when on) handles a slow climb.** Under 10 % free memory the biggest growing build is paused
  until memory recovers; under 4 % new builds are refused; the last-resort limit follows what the rest of the sandbox
  uses. Launch, `sandbox status`, doctor and the web UI say when protection is off. Defaults are unchanged.
- **Two launches can no longer clobber each other.** A launch takes a lock for its data folder; a second one waits a few
  seconds, then stops with a message. A lock left by a dead process is taken over.
- **Settings saves are safe against overlap and crashes.** Changing your settings file now takes a lock, re-reads the
  file inside it, and writes through a temp file and a rename, so it is never left half-written.

## 1.31.5

- **OpenCode no longer fills the sandbox disk with project undo snapshots by default.** Large Git LFS repositories
  could exhaust disk space and make OpenCode's SQLite database and commands fail. An explicit OpenCode snapshot setting
  is preserved.

## 1.31.4

- **Web UI calls, terminals and pages recover more cleanly.** Failed calls are not replayed, stalled calls can be
  stopped, connection failures are shown, and reconnects back off. Terminal pastes are chunked, output is flow-controlled,
  view-only and restart states are clear, and restored browser tabs reconnect. The web renderer now receives structured
  display details, catches rendering errors, avoids rebuilding pages on every live update, and loads palette settings
  only while the palette is open.

## 1.31.3

- **Auto memory is stable between launches.** It is sized from total host RAM, total commit capacity, configured limits
  and the resident-memory safety cap. Current free commit is a launch safety gate rather than a sizing input. The default
  auto ceiling is now 64 GB (still constrained by the host's actual capacity).
- **Auto pagefile sizing follows the guest allocation.** Windows Sandbox now creates a fixed pagefile up to the guest's
  assigned RAM, limited by available C: disk space while keeping 8 GB free. Set `sandbox.pageFileMb` to a number for a
  fixed size or `0` to retain Windows' default. The doctor reports the selected auto policy.
- **Pressure response status is accurate.** Launches say when automatic response is disabled, and the host watchdog no
  longer reports or sends slow-build requests that the guest will ignore.

## 1.31.2

- **OpenCode works with SQLite in Windows Sandbox.** Its database now runs from a local working copy instead of the mapped
  persistent profile, then is snapshotted back to persistent storage. Existing OpenCode databases and `auth.json` are
  carried forward.
- **`codex update` updates the sandbox's Codex install.** It now uses the same persistent updater as `sbx-agent update codex`.

## 1.31.1

- **Updating an agent works.** `claude update` in the sandbox used to update a copy the sandbox never runs (in the
  wiped user folder), so `claude` stayed on the old version. Now `claude update` (and `opencode upgrade`) runs the
  sandbox's own update: Claude Code comes from Anthropic's releases, checked against the release's SHA-256, into
  persistent storage, so it survives the sandbox. `sbx-agent update <agent>` updates any agent, `sbx-agent update`
  every installed one. A Claude that is running keeps its version (Windows locks the program); the new one takes over
  at the next `claude` started after they all close, or the next sandbox.
- **Agents update when the sandbox starts** (`provisioning.updateAgents`, on by default): the agent is checked against
  its latest release before the session starts, which takes a second when it is current. A failed check only warns.
  A pinned `npmPackage` version is left alone.
- **Node's memory ceiling is a setting:** `toolchains.node.maxHeapMb` (default 4096 MB, in the settings menu under
  Node) sets `NODE_OPTIONS=--max-old-space-size` for the agent and every terminal. 0 leaves Node's own default; a
  `NODE_OPTIONS` you set in `toolchains.environment` still wins.

## 1.31.0

- **Copy and paste between the sandbox and your PC works.** It was blocked: Protected Client (on by default) filters
  Windows Sandbox's own shared clipboard, so text never reached the PC. `sandbox.clipboard` is now a mode:
  - `"text"` (the default): the sandbox's own text bridge. It keeps Protected Client on, and copies only while the
    sandbox window is in front: a copy in the sandbox reaches your PC when you made it there, and your PC's clipboard
    goes in when you switch to the sandbox. Text only, up to 1 MB, never logged or kept.
  - `"shared"`: Windows Sandbox's own clipboard (text, images, files). That sandbox runs without Protected Client, and
    the launch says so.
  - `"off"`: no clipboard at all.
  - `sandbox.clipboardDirection` (`both`, `toPc`, `toSandbox`) limits the text bridge to one way. A project file may
    only narrow both settings. Old `true` / `false` values become `"text"` / `"off"`. The launch summary and doctor say
    which clipboard is in effect.
- **The sandbox window's Ctrl+C guard starts at once:** it watches the clipboard with a small built-in helper instead
  of PowerShell (0.1 s instead of 2 s, a tenth of the memory).
- **opencode and Kilo logins copy over from this PC.** `sandbox account save <name> --from-host --agent opencode` (and
  the Accounts page) saves this PC's login even though it sits at another place than in the sandbox
  (`home.hostFiles`). The accounts list shows which providers a login holds (`anthropic, openai`), never a token.
  `harnesses.<agent>.home.copyPcLogin` (off by default, your settings only) copies this PC's login in at every launch.

## 1.30.0

- **The next VM crash says which part of Windows failed.** `sandbox vm-dumps on` (also offered once after a crash of
  the sandbox's VM, and in doctor and repair) has Windows keep a crash dump of its VM worker, `vmwp.exe`: Windows asks
  for permission once. The crash report reads that dump without a debugger and names the failing module and what it
  usually means. It also gives the PC's Windows release and graphics driver, and says so in one line when that Windows
  release no longer gets fixes. Nothing about how the sandbox runs changes.
- **The PC's crash logs also reach this repo when it joins a running sandbox**, not only when a sandbox is started for
  it.

## 1.29.0

- **One command: `sandbox`.** The old commands are gone: `agent-sandbox`, `claude-sbx`, `codex-sbx`, `gemini-sbx`,
  `claude-sandbox`, `codex-sandbox`, `gemini-sandbox`, `claude-host`, `sbx-show` and `sbx-hide`. Use `sandbox` (the
  menu), `sandbox claude` / `sandbox codex` / `sandbox gemini`, `sandbox host claude`, `sandbox show` and
  `sandbox hide`. Install and update remove the old commands' shims from your PC.
- **The Perplexity desktop app gets installed.** Its Store package is fetched for x64 with its own dependencies (32-bit
  and ARM ones are left out), any file name winget gives it is accepted, and every reason it is not installed is said:
  at launch, in the sandbox's boot summary, and when its sign-in is shared while the app itself is not turned on in
  Apps.
- **Your PC's crash logs, inside sandboxes of this repo.** A sandbox for the sandbox's own source code gets the PC's
  newest crash reports and the tails of its memory and sync logs in `C:\AgentLaunch\pc-logs` (read-only, gone with the
  sandbox, outside the repo so they never reach git). Sandboxes of other projects never see them.
- **Builds run at full speed.** UnrealBuildTool is no longer held to a few compiles at once (that only slowed full
  rebuilds down); the memory gate smooths only the first seconds of a build.

## 1.28.0

- **Heavy builds no longer set off the sandbox's crash.** The sandbox's VM worker on your PC (`vmwp.exe`) crashed
  seconds after a build started about 20 compilers at once, while the PC still had plenty of memory free. A **memory
  gate** now smooths that burst without slowing builds down: when the programs the agents started grow faster than
  4 GB in 3 seconds (3 GB with vGPU), Windows reports it at once and new compilers, linkers and Unreal shader workers
  wait at start, then go on one at a time (every 1.5 s, never longer than 30 s, never killed). Builds then run at full
  parallelism; agents, editors and build tools are never held.
- **The crash report says what crashed.** A crash of `vmwp.exe` is named as a fault in Windows or a driver (with vGPU,
  usually the graphics driver), and the report says when your PC still had plenty of memory, so it is not mistaken for
  running out.
- **Copy just works, and Ctrl+C no longer stops your agents.** The sandbox window copies on select, so an agent's
  redraw cannot clear the selection first. After you select or copy text (or the agent copies), Ctrl+C is "copy" and
  is never sent to the agent until you press another key or click: in the sandbox window, `sandbox attach` and the
  web terminal (which had no guard at all). Esc still stops an agent.
- **opencode starts.** It showed a blank terminal: Bun's temp folder, where opencode unpacks its terminal library, was
  never created.

## 1.27.3

- **The Epic Games Launcher in the sandbox lists your engine.** It drops an engine from its library when it has no
  manifest for it, so a mapped engine showed as not installed. Each engine of your PC now brings the launcher's own
  manifest (its `.item`, with the paths moved to the sandbox's folder, nothing else of your PC in it) and its ids, also
  for a folder you registered.
- **The Epic sign-in follows your PC.** Epic replaces its token whenever the launcher renews it, so a copy taken from
  your PC earlier stopped signing in (the launcher only remembered your email). When the saved sign-in came from your
  PC and the PC's has changed, the launch takes the new one; one a sandbox handed back is newer and is kept.

## 1.27.2

- **Pages update after you change something.** The menu and the web UI read your settings once at start, so turning on
  sharing, an app or a setting showed the old value until you restarted the menu. Every action now reads the settings
  again, and so does saving the Apps page.
- **Accounts, shorter and only what works.** Short names (Epic Games, Unity, Perplexity API, Comet, Perplexity app,
  FiveM key ...), four short facts per service (shared, sign-in, on this PC, account) and one line of help. The actions
  say what they do ("Take this PC's sign-in", "Import from a file…", "Type the sign-in…") and appear only where they
  work: Comet and the Perplexity app say to sign in once inside a sandbox. Services that are not ready yet are left out
  of the menu.
- **A gentler boot.** Unpacking and installers run below normal priority, signature checks no longer stall the boot,
  and fewer things run at once (3 downloads, 3 toolchain steps, 2 app unpacks); app downloads wait behind the ones
  other steps need first.
- F3D is on PATH, as the asset-preview guide expects.

## 1.27.1

- **Your Unreal Engine is mapped again.** The Fab plugin's launcher entry points at the engine's folder, so the engine
  was mapped as an Epic game (`C:\PcInstalls\epic\FabPlugin_5.8`) and Unreal found no engine. Engines are now found
  first, at `C:\PcInstalls\unreal\UE_5.8`, and on every drive (`<drive>\Program Files\Epic Games`, `<drive>\Epic Games`,
  and next to what the launcher lists). Unity editors are looked for on every drive too.
- **Sign-ins come from this PC on their own.** With `accounts.<service>.share` on and nothing saved yet, the launch
  takes your PC's own sign-in and saves it: the Epic Games Launcher's, Unity's licence, SteamCMD's login and your
  `PERPLEXITY_API_KEY`. No `sandbox account import` first.
- The Epic Games Launcher no longer reports a failed install: newer launchers install into Program Files, not
  Program Files (x86). Opening it from the Unreal page uses where it really is.
- Unity's skills reach Claude Code (the Unity CLI calls it `claude-code`).
- The Vulkan loader follows LunarG's real latest version (from its `latest.json`; a point release such as 1.4.363.1
  has no runtime zip, so its 1.4.363.0 is used), instead of a "latest" link that answered 404 and a warning.

## 1.27.0

- **Unity for agents.** Editors install once to the data disk (`tools\unity\editors\<version>`) or come read-only from
  this PC, always the exact version a project names, with the modules you list; the Unity CLI with its MCP server
  (`sbx-unity`) and skills for Claude Code and Codex; your Unity licence and sign-in in Accounts (Personal: sign in once
  in a sandbox and it is kept; Plus/Pro serials are activated and handed back); this PC's Asset Store downloads
  read-only; the editor bridge added to a project only when you ask; new Unity page (`sandbox unity`, menu, web); MCP
  for Unity and openupm-cli in Apps. The `sbx-unity` helper command is gone: agents use `unity` itself. Unity's flags
  are from its docs and are checked on a first real boot.

## 1.26.0

- **Perplexity desktop app.** The Microsoft Store app is in Apps: your PC fetches its signed package with winget under
  your own Store access, and the sandbox installs it every boot. Sign in once in a sandbox and the sign-in is kept for
  the next ones, like Comet's (`accounts.perplexityapp.share`).
- **Your PC's `gh` login in sandboxes.** `github.usePcLogin` (off by default) hands your PC's GitHub CLI login to
  sandboxes, read from `hosts.yml` or `gh auth token`, so nobody runs `gh auth login` in each sandbox. It is used only
  with git access `full`, a token saved with `sandbox github login` still wins, and nothing happens when the PC has no
  gh login.

## 1.25.1

- **Unreal Engine for agents.** This PC's engines come into the sandbox read-only and registered (LauncherInstalled.dat,
  registry, .uproject association); engines the Epic Games Launcher installs in a sandbox go to the data disk and come
  back every boot; each project builds with the engine its .uproject names, with Build.bat, RunUAT.bat, the editor and
  cdb on PATH and the derived data cache kept; your Fab/Marketplace downloads are there read-only; new Unreal page
  (`sandbox unreal`, menu, web); apps Krita, Inkscape, Audacity, RenderDoc.
- **Downloads to the data disk; Mixamo for Unreal.** Edge and Chrome save downloads to `C:\AgentData\downloads` (kept
  between sandboxes); the guide tells agents how to bring Mixamo characters and animations into Unreal.
- **Look at models and textures before they go into a game.** F3D (FBX, glTF/GLB, OBJ, STL, PLY, 3DS, USD), nomacs
  (TGA, PSD, DDS, EXR) and ImageMagick are new Game-development apps, kept on the data disk. Double-click a model or
  texture to open it; agents are told how to render previews into the package's `previews\` folder.
- **Rust no longer fails with "os error 1392".** Visual Studio's `link.exe` sometimes wrote programs into mapped folders
  as all zeros, so build scripts and tests failed with "The file or directory is corrupted and unreadable". Rust on the
  MSVC host now links with Rust's own lld (`rust.linker` "lld", the default; "gnu" keeps `link.exe`).
- **Claude plugins from your PC reach the sandbox.** A plugins folder over 250 MB was skipped whole; now leftovers of
  interrupted clones and marketplace backups are left out, then git history, then `node_modules`, before anything is
  skipped.
- **Comet installs again.** Its signature is checked against the subject Windows reports today, and its current
  installer layout (`updater.7z`, `mini_installer.exe` deeper inside) is unpacked.
- Codex's `tmp\arg0-windows` is cleared at boot (no more stale-arg0 warning on every start); Headroom's log rotates at
  20 MB; `vulkaninfo` is fetched when a kept Vulkan copy lacks it, with a pinned runtime when LunarG's latest link is
  missing; the rust-analyzer app comes before rustup's proxy on PATH.

## 1.25.0

- **Visual Studio is installed once and kept.** The first boot that needs it (Unreal, Flutter desktop, Unity IL2CPP)
  installs it and saves it on the data disk (`tools\visualstudio\persist`, about 6.5 GB for Community with the Windows
  SDK); every later boot puts it back in a few seconds, with no download, no install and nothing big on the sandbox's
  disk. `vswhere`, `vcvars64`, MSBuild and UnrealBuildTool find it there. The offline install files are gone (the
  installer always crashed making them in a sandbox), and so are `toolchains.unreal.keepInstallFiles` and
  `visualStudio: "autosdk"` (a saved Visual Studio does what it was for); `sandbox migrate` removes them from your
  settings. New: `visualStudio: "buildtools"` builds Unreal with the Visual Studio Build Tools only (no IDE).

## 1.24.1

- **Codex no longer blocks reading the workspace when started by hand.** A `codex` installed with `npm i -g` (in Node's
  folder) came before the sandbox's own `codex` command on PATH, so it started without the sandbox's flags and set up
  its own Windows sandbox. The sandbox's agent commands now come first on PATH, and `config.toml` carries
  `sandbox_mode` and `approval_policy` from the codex settings (marked lines; your own lines win), so any Codex start
  obeys them.

## 1.24.0

- **A calm boot screen.** The sandbox's terminal shows one live block of the nine boot stages (done, running with what
  runs now, waiting) instead of a stream of interleaved lines; warnings are collected and shown once; at the end the
  tools are listed in two aligned columns with "Ready in ..." and what still installs in the background. The summary
  stays in the scrollback above the session. Logs keep ordered, timestamped plain lines.
- **Closing the sandbox no longer restarts it.** With `resume.restartAfterCrash` on, a sandbox closed by hand while a session
  was open counted as a crash (it looks the same: busy, then gone, nothing in Windows' log) and was started again. Only
  ends Windows logged (a sandbox crash, low memory, a graphics driver reset, a Hyper-V error) restart it now; the
  others still get a crash report.
## 1.23.2

- **Visual Studio install files fit on the sandbox disk.** A sandbox has only about 14 GB free on C: at boot (the disk is
  about 40 GB and the paging file takes 16 GB), and building the install files there asked for 15 GB, so every boot
  downloaded 5-8 GB again. It now asks for 9.5 GB, so the first boot saves them and later boots install offline.

## 1.23.1

- **API keys of any Console shape are accepted** (for example `skt-ant-usr-...`): the check now only refuses text with spaces or under 20 characters, and subscription or Admin tokens.

## 1.23.0

- **Parallel boot** ([design](docs/design/parallel-boot.md)). The nine start-up steps are tasks that run as soon as what
  they need is done: the required ones first, the rest alongside. Downloads (4 at a time), unpacking and npm/uv/rustup
  work (2) and installers (1, with a retry while Windows Installer is busy) run in pools, so one toolchain's download
  overlaps another's install. Headroom starts early, Visual Studio installs in the background after the agent has
  started (not with a VPN or `network.allowOnly`), the log has times and task names, and the boot prints how long it took.

## 1.22.0

- **The menu and the web no longer tell you to type commands.** A failure can carry a fix as a button (the menu asks, the
  web shows it next to the message; the command line prints `Run: ...`). Pages, setting descriptions and messages that
  named a command now say where to click, and a self-test (`ui-text`) keeps it so. A second self-test (`menu-coverage`)
  checks that every command, operation and setting has a place in the menu or a written reason. Links can open one
  setting (`Settings` at that row) or GitHub's token form.
- **GitHub token: a filled-in form, a check, and the expiry.** "Make a new token" opens GitHub with the name, 90 days and
  the permissions already chosen. After you type the token GitHub is asked who it belongs to, when it ends and how many
  repositories it reaches (a refused token is not saved). The card shows "expires soon" under 14 days, a launch
  mentions a token that ends within 7 days, and the GitHub card is also on the Accounts page.

## 1.21.1

- **Python and Rust are on PATH for every project once installed.** A session of another project in the same sandbox
  (or a terminal tab) had no `python` or `rustup` when that project's own files did not turn them on, although both
  were installed in `C:\AgentData\tools`. They are now added to PATH (at the end) whenever they are installed there;
  nothing is installed for it. Workaround shims in `C:\AgentData\tools\bin` can be deleted.
- **The sandbox guide lists every project.** The "persists" line names each mapped project root
  (`C:\Projects\AgentProjects\*` = your PC folder) instead of only the launch folder, and the tools of each project
  set up in the sandbox are listed by project.
- **MSVC's `link` comes before Git's.** Git's coreutils `link.exe` shadowed the linker, so MSVC Rust builds failed
  with os error 1392. MSVC's folder is now always before Git's `usr\bin` on PATH, and the coreutils `link.exe` is
  renamed in the sandbox's Git.

## 1.21.0

- **FiveM / RedM.** A FiveM toolchain (FXServer builds from the Cfx.re versions list, `sbx-fivem init|serve|new`, Lua, JS, TS and C# resource templates, txAdmin, oxmysql) and a `cfx` account for the server key. `sandbox account import cfx --from server.cfg` reads `sv_licenseKey` and `steam_webApiKey` from a server.cfg. See docs/fivem.md.
- **Perplexity and computer-use tools** ([docs/agents-web.md](docs/agents-web.md)). New apps: Perplexity Computer MCP
  (Perplexity's cloud agent, a remote MCP server: sign in once with your Perplexity account), Perplexity MCP (search,
  answers and research from the Perplexity API), the Comet browser (portable, its installer checked against Perplexity's
  signature), Comet MCP, Chrome DevTools MCP (with Edge) and Browser Use MCP. Their MCP servers go into the sandbox's
  Claude Code and Codex. Two new sign-ins in Accounts: `perplexity`, the API key (`sandbox account import perplexity`
  takes this PC's `PERPLEXITY_API_KEY`, `--from .env` reads a file, `login` types it; the agent gets it only as a
  variable in memory), and `comet`, your perplexity.ai sign-in in Comet (sign in once in a sandbox; it can't be copied
  from your PC). Both are off until you set `accounts.perplexity.share` / `accounts.comet.share`.
- Codex keeps MCP sign-ins in a file now (`mcp_oauth_credentials_store = "file"` at boot, unless you set it), and its
  saved logins include that file (`.credentials.json` in `harnesses.codex.home.loginFiles`), so they last between
  sandboxes.

## 1.20.1

- **C++ persists (Visual Studio install files saved).** The Visual Studio installer always crashes (0xE0434352) when it
  builds its install files in the shared data folder. They are now built on the sandbox's own disk before Visual Studio
  is installed (15 GB free is enough instead of 25 GB), copied to the data disk and deleted from C:, so later boots
  install offline. If installing from the saved copy fails, that boot downloads instead.

## 1.20.0

- **Agent commands are a feature, not a beta, and work from every surface.** The switch is an action on the Agents page
  of the menu and the web UI (and `sandbox agent-commands on|off`); changing `agentCommands.*` anywhere now updates the
  files and your PATH at once. Fixed: an uninstall left `claude` pointing at a program that was gone; an update broke the
  commands (they now call the install's launcher, and fall back to the real agent if it is missing); a terminal opened
  earlier made every launch edit your PATH again.
- **NordVPN: clear reasons and a way forward.** The VPN page shows the last attempt ("login refused by the VPN") even
  after the sandbox closed, with "Save the login again", or "Try TCP instead of UDP" when the server could not be
  reached. Saving a login now refuses an e-mail for NordVPN, trims spaces, refuses hidden paste characters, and the
  masked field no longer keeps the markers a terminal puts around pasted text.

## 1.19.1

- **C++ and Visual Studio persist.** The Visual Studio install files are now saved reliably on the data disk (scratch
  folder on the same disk; if the installer still crashes with 0xE0434352, a build on the sandbox disk and a copy), and a
  failure is explained in the log. New `toolchains.unreal.visualStudio: "autosdk"` (experimental) builds Unreal from the
  portable MSVC without Visual Studio. Toolchains and sign-ins that are not written yet (Unity and others) are no longer
  listed in settings or accounts.

## 1.19.0

- **Codex runs commands inside the sandbox, with settings.** Codex now starts with flags that skip its own Windows
  sandbox (which ignored the config file and set up users and firewall rules at every start), and a new Codex section in
  Settings (menu and web) sets its sandbox mode, approvals, model and reasoning effort. The Agents page gets a Claude
  environment editor (models, limits, subagents at once and more), and one key pattern accepts `sk-ant-api` and
  `sk-ant-usr` keys everywhere.

## 1.18.4

- **A sandbox that vanished is no longer "closed on purpose".** When the sandbox ends while it was working, with no
  word of leaving and nothing in the Windows log, it now counts as a crash: a crash report is written, the next launch
  and the status page say so, and `resume.restartAfterCrash` applies. The report also reads graphics driver resets
  (Display 4101, GPU live kernel events 117/141/1a8) and Hyper-V or `vmwp.exe` errors.
- **Relaunch after a crash ("the sandbox was signed out").** Windows Sandbox leaves its programs behind when the VM
  dies. Launch, the Sandbox page (menu and web, a Clean up action), `sandbox cleanup` and `sandbox repair` now find
  them, ask, close them, and if Windows still refuses restart the Windows Sandbox service (administrator permission).

## 1.18.3

- **Fewer sandbox crashes under heavy load.** With vGPU on, builds run at step 2 or harder while a compiler or linker runs,
  at most 4 heavy compilers run at once, and your PC keeps 4 GB more RAM free. Compilers and linkers get low disk
  priority, linkers run one at a time from step 2, and an overloaded disk asks for the hardest step. Rust builds go to
  the sandbox's own disk when C: has 25 GB free (`toolchains.rust.targetDir` is now `auto`). The sandbox writes a
  heartbeat every 10 seconds, so the status page and the crash report say what it was doing when it vanished. See
  [troubleshooting](docs/troubleshooting.md#heavy-builds-plus-a-gpu-game-with-vgpu-the-known-crash-pattern).
## 1.18.1 - 1.18.2

- Claude API keys that start with `sk-ant-usr` are accepted.

## 1.18.0

- **Service sign-ins in Accounts.** `sandbox account status|import|login|logout <service>`, and the menu and web
  Accounts pages, keep sign-ins for Epic and Steam (SteamCMD), with Unity, FiveM, Android, Expo and App Store keys to
  follow. Each is off until you share it (`accounts.<service>.share`); a sandbox gets one only when it uses that
  toolchain, and a sign-in that renews is held by one sandbox at a time.
- **Steam:** SteamCMD (signature checked), `sbx-steam` for games and servers, Workshop get/push and depot builds; your
  PC's Steam libraries can be mapped read-only (`pcInstalls`). See [steam](docs/steam.md).
- Big installs go on the data disk with free-space checks; a project's file can no longer accept a licence for you.
- **API key accounts for Claude.** Besides subscription logins, a saved Claude account can now be an Anthropic API key
  (from the Claude Console, for free or paid API credits) or a Claude Console login.
  `sandbox account save <name> --api-key` asks for the key (hidden); add `--from-host` to take this PC's Console key or
  `ANTHROPIC_API_KEY`. A plain
  `save` from the sandbox or the PC now also takes a Console login. `use`, `default`, `--account`, `rename` and
  `remove` work as for subscriptions: the switch puts the key where Claude Code keeps it, already approved (no "use this
  API key?" question), and switching back to a subscription takes it out. `account list`, the menu and the web UI show
  each account's kind, and a key only as `sk-ant-...` plus its last 4 characters. The menu and web UI have a "Save an
  API key" row (`k` in the menu).
- Switching away from an account saves its refreshed tokens back only when it is a subscription and the sandbox still
  holds one, so a login made inside the sandbox can no longer overwrite a saved account of another kind.

## 1.17.3

- **Codex starts without a warning.** It printed "failed to clean up stale arg0 temp dirs" at every start: it cannot
  remove its own temporary folders in the shared data folder. Boot clears them (`tmp\arg0` in `harnesses.codex`
  `bootReset`) while nothing holds them.
- The self-test no longer depends on the machine it runs on: launch tests size the sandbox as on a fixed PC, and the
  storage helper's tests secure their own folders instead of inheriting the temp folder's permissions.
- **Simpler docs.** The README and every guide say the same things in shorter, plainer words, with less repetition
  between pages. Fixed against the code: broken links and anchors, paths that had lost their backslashes, settings
  and defaults that had drifted, and the app list (about 80 apps, with the reverse engineering category).
- Troubleshooting: what to do when the sandbox's disk is full.

## 1.17.2

- **Unreal tools no longer fill the sandbox disk.** Visual Studio (about 7 GB) is installed only when the sandbox's
  disk has 20 GB free; otherwise boot says why and skips it. The disk is about 40 GB and also holds the paging file
  and every build, and agents stop working when it is full. The Unreal toolchain installs Visual Studio and the Epic
  Games Launcher, not the engine.

## 1.17.1

- **Codex runs commands again.** Its own command sandbox set itself up again at every boot (permissions over the
  whole profile, minutes), and every command hung until it was done. Windows Sandbox already contains Codex, so boot
  sets `sandbox_mode = "danger-full-access"` in the sandbox's Codex `config.toml`, unless you chose a mode yourself.
  Codex now reaches what the other agents reach: the sandbox and the folders mapped into it.

## 1.17.0

- **Unreal Engine toolchain** (`toolchains.unreal`, needs `acceptLicense`). Every boot installs Visual Studio
  Community 2022 with the C++ game workload, MSVC, a Windows 11 SDK, the .NET Framework targeting packs, Visual
  Studio's Unreal support and the Epic Games Launcher, plus the DirectX End-User Runtime; installers are checked for
  Microsoft's signature. `auto` turns it on for a project with a `.uproject` or `.uplugin`. With `keepInstallFiles`
  (on) an offline copy of the install files is kept once there is room, so later boots skip the download. The engine
  itself comes from the Epic Games Launcher. See [toolchains](docs/toolchains.md#unreal-engine).

## 1.16.1

- **Setting a default account or switching login no longer freezes the menu.** Saved logins are encrypted and
  decrypted by HostTools.exe (about 0.15 s) instead of a new PowerShell each time (about 2 s, several per switch), and
  with `claudeProfile.sharePluginsAcrossAccounts` the plugins folder is copied only when the plugins changed. The
  GitHub token, VPN login and web access list are faster the same way.
- **Browsers in the sandbox no longer use the GPU** (Edge and Chrome policy, set every boot). With `sandbox.vGpu` on, a
  browser opening next to a game on the virtual GPU took the whole sandbox down; the memory log showed memory was not
  the cause (commit under half its limit). Pages, WebGL included, draw in software.

## 1.16.0

- **A redesigned web UI.** The sidebar is grouped (Workspace, Sandbox, Configuration, Maintenance) with icons and a
  running-sessions count, every page has a clear header with one primary action, facts are tiles, details line up in
  columns, warnings are gathered in one box, dangerous actions are marked, and forms name what they do ("Add an
  agent" instead of "Save"). A new theme (Segoe UI and Cascadia Mono, thin borders, one focus ring, a matching dark
  mode), a phone layout with a folding sidebar, a cleaner terminal page ("End session"), and plainer wording on the
  pages the menu shares (the sandbox status, accounts, sessions). The login in use no longer offers "Use this login".
- **Errors no longer close the menu or the web server.** An error in background work is written in full to
  `%TEMP%\windows-development-sandbox-errors.log` and named in one line, and the program keeps running.

## 1.15.0

- **Live folders through HCS (alpha, off by default, untested on a real PC).** On Windows without `wsb share`
  (Windows 10, Windows 11 before 24H2), `projects.liveFolders: "hcs"` adds a project folder to the running sandbox
  instead of offering a restart. Each add or remove asks for administrator permission once. A helper finds the one
  running Windows Sandbox (two candidates, such as another user's sandbox or Application Guard, mean no), proves it is
  yours with a test share whose random token must come back through the sandbox's daemon, and only then shares the
  folder: always read-only in this alpha, never a system folder, your profile itself, this tool's storage or
  a folder you cannot use yourself. Inside, it appears at `C:\Workspace\<name>` as a plain folder; `sandbox projects
  remove` hides it and removes the share. Turn it on before the sandbox starts. If it fails, the sandbox may close:
  save your work first. It replaces the restart only after the real-PC tests in
  [the design note](docs/design/hcs-live-folders.md#test-plan) pass. See
  [projects](docs/projects.md#live-folders-through-hcs-alpha).
- `sandbox doctor` has a row "Add folders while the sandbox runs": wsb share, HCS (alpha) or restart, and why.

## 1.14.0

- **Contained storage without a permission prompt (beta, all-users installs).** The installer can add a small Windows
  service, the storage helper (`-ContainedStorageHelper`, asked once, default no). It mounts and dismounts a user's
  contained-storage disk image without a Windows prompt, for members of the Agent Sandbox Users group only, and only
  their own image in their own storage folder: it reads their settings itself, checks the folders and the image on
  handles (no links, theirs, nobody else may change them, a plain VHDX within the limit), and logs every call to
  `%ProgramData%\AgentSandbox\logs\storage-helper.log`. Without it, or when it cannot answer, the prompt is used as
  before. Uninstalling removes it and dismounts what it mounted. Not yet tried on a real PC; see
  [security](docs/security.md#contained-storage-beta).
- **Backspace stays Backspace when you attach.** Keys typed in the first seconds of `sandbox attach` (or in the
  sandbox's own tab), while the console was still being switched to pass the terminal's input through, were swapped:
  Backspace reached the agent as Ctrl+Backspace and deleted a word. They now wait that moment and arrive as typed.
- **Drags and mouse moves reach the agent when it asks for them** (editors, tmux, TUIs: DECSET 1002 / 1003), in the
  sandbox's tab, `sandbox attach` and the web UI. Reports it did not ask for are dropped, leaving a session turns mouse
  tracking (and bracketed paste) off in your terminal and swallows reports still on their way, so none land in your
  shell as text. The web terminal stops tracking the mouse when the program restarts or exits.
- **Ending a session host in Task Manager no longer leaves the agent's programs running.** Each session host records
  what its program started; when it is ended from outside, the sandbox ends those processes (checked by id and start
  time, so a reused id is never touched), sparing databases and sccache as when an agent exits.

## 1.13.3

- **The web UI no longer closes while you have it open.** A tab in the background let go of its connection after a
  minute, so the server counted it as gone and ended 5 minutes later (20 while a sandbox ran); the page then could not
  reconnect. A hidden tab now keeps its idle connection (live updates still pause), any page reconnects by itself after
  a drop, and after the PC wakes from sleep the server waits for its pages instead of ending at once. A page the
  browser brings back from its back/forward cache connects again too.

## 1.13.2

- **The menu is fast.** Measured, then fixed:
  - Esc goes back at once (it waited 500 ms).
  - The first screen draws in about a third of the time: the commands load as one bundle, and the menu no longer waits
    for the process list.
  - A section you have seen opens instantly and refreshes behind.
  - Settings read the settings file once instead of about four times per setting.
  - The process list (tasklist), which ran every 2.5 s for as long as the menu was open, now runs only when something
    changed: while a sandbox runs, its processes are checked by id. Idle CPU goes from 6-10 % to about 0.
  - No command runs tasklist before it starts any more.

## 1.13.1

- **Accounts follow your choice for every agent.** `sandbox account default <name>` (and Make default in the menu and
  the web UI) switches the sandbox to that login at once, offering to restart running sessions, instead of only from
  the next new sandbox. Every launch puts each agent that keeps its login on its default, not only Claude, and
  `--account` works for the launched agent (`sandbox codex --account main`) and for a new session in a running sandbox,
  which used to ignore it.

## 1.13.0

- **Plain shell sessions.** `sandbox shell [project] [--shell pwsh|powershell|cmd]`, **New shell** on the Sessions
  page of the menu (`s`) and the web UI open PowerShell (7 when the sandbox has it, else 5.1) or cmd in a project of
  the running sandbox, as a session like an agent's: listed as `pwsh (shell)`, attachable with `sandbox attach`, shown
  read-only to viewers. The command line attaches at once; the web UI opens its terminal. A shell gets the project's
  tools and environment but not the agent's own environment (its keys), install, hooks or add-ons. `sandbox restart`
  leaves shells alone and they are not reopened after a sandbox restart. An open shell keeps a headless sandbox from
  shutting down, as an agent does. Only the owner opens a shell; someone with remote control cannot.
- **Close a session from anywhere.** `sandbox close <id>`, `x` on a session in the menu, and **Close** on its row and
  its terminal page in the web UI end a session (agent or shell) with every program it started. It needs control; in a
  sandbox another Windows user shared, you may close shells but not their agents.
- The web UI and `sandbox shell` can now start sessions in a project that joined the sandbox after it started (it was
  set up already), not only in the launch folder's.
- An agent can no longer be named `shell`, `pwsh`, `powershell`, `cmd` or `close`.

## 1.12.0

- **(Beta) Remote access to the web UI** ([design](docs/design/remote-access.md), [how to](docs/web-ui.md#remote-access)).
  Off by default; nothing changes until you turn it on. **Phones and tablets on your own network:** `sandbox web
  lan-on` (Windows asks once to add a firewall rule for Private networks and the local subnet only) opens an HTTPS
  address such as `https://192.168.1.20:47801`, shown on the PC; the phone types it, then a one-time code you make with
  "Allow a new device" (5 minutes, one use). The device stays signed in for `web.remote.rememberDays` (30) and can be
  signed out at any time (Remote access page, `sandbox web devices` / `revoke`). Never reachable from the internet: it
  listens only on a private address, drops every peer that is not on your network (or is a sandbox), and has no
  tunnels or port mapping. **Other Windows users of this PC:** list them in `web.remote.users` with a role and turn on
  `web.remote.windowsSignIn`; they run `sandbox remote` (the menu over your program) or `sandbox remote --browser`,
  signed in by Windows itself (no password). **Roles:** view (sees everything, terminals read-only) or control (a short
  list: agents, sessions, stopping the sandbox, a few harmless settings); everything else, including remote access,
  logins and most settings, stays yours. Every remote action is in the audit log (`sandbox audit --kind remote`).
- **The web UI proves who it is** before `sandbox web open` hands it the token link (another program on the port no
  longer gets it), and the owner's cookie works only from the owner's own connections when HostTools can be built
  (security review finding #10).
- **Security review fixes** ([details](docs/security-review-2026-10.md)). A project's `.sandbox-config.json` can no
  longer copy a file of your PC into the sandbox as a "script" (scripts must be inside the project), set variables that
  undo the git guard or redirect an agent's API (`toolchains.environment` refuses `AGENT_*`, `GIT_*`, `NODE_*`, `PATH`,
  proxies, `*_BASE_URL`, `ANTHROPIC_*` ...), map the project a second time past `readOnly` or the workspace filter,
  turn on `provisioning.copyFromHost`, or lower the RAM kept for your PC. The repository guard catches more git config
  that runs programs (a `]` in a quoted section name hid a key), hooks in a `core.hooksPath` folder inside the project
  (husky), whole-tool Claude permissions and plugins, and nested repositories in `build\`/`dist\`. Git `readonly`
  refuses `grep -O`, `--upload-pack`, `--output` and `--ext-diff`. Marked programs were re-marked every second while a
  sandbox ran; now once. A storage folder another Windows user owns is refused instead of being made "private".
  Repo version files are read bounded and must look like versions.
- **rtk in the sandbox.** A new **Agent add-ons** category in Apps holds things that plug into the agents: rtk
  (rtk-ai/rtk, compacts what shell commands print so the agent uses fewer tokens), claude-mem (its existing
  `claudeProfile.syncClaudeMem` setting) and REA (moved from Reverse engineering). Turn rtk on (`"rtk"` in
  `apps.install`, off by default) and the sandbox installs a pinned, checksum-verified rtk 1.0.1 once, puts it on
  PATH, adds rtk's hook to Claude Code through the sandbox's managed settings (nothing changes on your PC) and tells the
  other agents to use it. Only your own settings can turn rtk on; a project's `.sandbox-config.json` cannot.
- **Code signing is ready for a certificate.** The release workflow signs `install.ps1` with Azure Artifact Signing once
  six signing secrets exist; until then it skips signing and the release is unchanged. The files this PC builds
  (HostTools.exe, HcsHost.exe, memgov.exe) stay unsigned. How to set it up and check a signature:
  [development.md](docs/development.md#signing-releases).
- **The audit log is now on by default** and kept for 7 days (`audit.days`; at most 30 days are kept, a larger
  number keeps 30). It stays on your PC, out of the sandbox's reach; turn it off with
  `sandbox config set audit.enabled false`. Old days are deleted when a sandbox starts and once a day.
- **See what each agent did:** every program is linked to the agent session that started it; file changes and commits
  are linked when only one session ran in that project (shown as likely) or when that session's git command made the
  commit. Nothing is guessed: the rest is "not linked to a session".
- **Git commits are recorded** (`audit.commits`): id, message and author, read from each project's reflog on your PC.
- **Secrets are hidden** in recorded command lines and commit messages (tokens, keys, passwords in URLs, auth headers,
  `--password`/`--token`/`API_KEY=` values).
- **Activity page** in the web UI (and Maintenance > Activity in the menu): totals, per agent, each session as a card
  that opens its own events, filters for kind and period. `sandbox audit` shows the same, with new `--session`,
  `--agent`, `--project`, `--limit` and `--kind commit`; `--days 1` now means the last 24 hours. Its `--json` now prints
  readable field names (`time`, `kind`, `what`, `command`, `session`, `agent` ...).
- **More agent add-ons: Headroom, ccusage, Playwright MCP, Context7 MCP.** All are off by default, only your own
  settings turn them on, and each installs pinned from a lock file that ships with the tool, every package checked
  against its hash.
  - **Headroom** 0.41.0 compresses what Claude Code sends to the model. It installs with uv (`--require-hashes`). The
    sandbox starts its proxy on 127.0.0.1:8787, offline apart from forwarding to api.anthropic.com, with no
    telemetry and none of the agents' keys in its environment, and points Claude Code at it only once it answers.
  - **ccusage** 20.0.36 reports token use and cost.
  - **Playwright MCP** 0.0.83 (with Edge) and **Context7 MCP** 4.4.2 become the MCP servers `sbx-playwright` and
    `sbx-context7` in the sandbox's own Claude Code, and are removed again when you turn them off.

## 1.11.7

- **`sandbox update` works while a sandbox runs.** It installs the new version at once; the running sandbox keeps the
  version it started with until it restarts, and new commands use the new one. Old versions are removed only when no
  sandbox runs.
- Docs: the roadmap matches what is built and planned; finished design specs are gone.

## 1.11.6

- **Web terminal: no more blinking and bouncing.** It resizes once the window has settled instead of on every layout
  change (each resize repainted the screen for every viewer), and it takes over the session's size when you come back
  to it, so it is no longer drawn at the sandbox window's size.
- **Web UI redesign, first steps:** a compact, calmer look (smaller type, quieter colours, 32 px controls), status facts
  in one divided card, one navigation style for the sidebar and Settings, add buttons beside their section title.
- Fixed: pages could fail with "That id is in use" when they opened (the Sandbox page did every time).

## 1.11.5

- **Nothing is left running.** When an agent session ends (it exits, or is restarted), everything it started that is
  still running ends with it, including background programs whose parent had already exited (shared services such as
  databases and the compile cache stay). The web UI's server ends after 20 minutes with no browser (5 when no sandbox
  runs), and a sandbox closed hard or ended in Task Manager no longer leaves attached terminals hanging.
- Health page: what a repair check found shows as a "Found:" line. GitHub Actions run on their Node 24 versions.

## 1.11.4

- **Less work on your PC while a sandbox runs:** the background watcher reads this PC's memory from one long-running
  helper instead of starting a program (and building a disk counter) every 10 seconds.
- Web UI: Settings is one page again: VPN and GitHub are categories in it (old links open them there). Pages read more
  clearly: no repeated lines, a coloured dot for status, "Fix:" and "Folder:" lines as labels and values, a compact
  "add" card, session titles in full, the Data page as one table with its total, and the sidebar runs the full height.
- gh: the sandbox says how to log in so the login lasts between sandboxes (`gh auth login --web --insecure-storage`),
  and warns when an earlier login was kept in Windows Credential Manager, which each sandbox wipes.
- Releases no longer run the HCS engine test (it runs by hand); its Docker step starts Docker when the runner has not.

## 1.11.3

- **The memory governor no longer slows a sandbox that has memory to spare.** It paused compilers and pushed their
  memory to the paging file with 70% of RAM free: a build that grabbed a few GB in a burst read as "full in seconds".
  That estimate is now smoothed and only counts close to the limit. The cap on how many compilers run at once (vGPU on)
  now applies only under memory pressure; before, compilers waited their turn all the time, which also stalled cargo.
- The governor's sampler used most of a CPU core during big builds (it read the whole process list once for every build
  process, every two seconds). It now reads each process directly: about 400 times less work.
- The web UI's server does far less while you watch it: one shared poll per live view for all tabs (slower while
  nothing changes, at once after an action), one shared process list instead of a tasklist run per read, and the
  database ports (asked inside the sandbox) reused for 20 seconds.
- CI and the HCS engine test run after each new version and by hand, not on every push.
- **A GitHub token for sandboxes (opt-in).** `sandbox github login` saves a token you made for sandboxes (best a
  fine-grained one, limited to some repositories and permissions), typed hidden and kept encrypted; OAuth tokens from
  `gh auth token` are refused. With `github.shareToken` on and git access `full`, each new sandbox gets it through the
  one-shot secrets file only: `gh` logs in with it on stdin, in a folder that is wiped with the sandbox, and https git
  uses it. The agent can read the token. Also in the menu (Settings > Security & privacy) and the web UI (Settings >
  GitHub). See [configuration](docs/configuration.md#github-token).
- Web UI: settings are easier to read (two-line descriptions with More, the config name in the info tooltip), the
  Sandbox page has one State line and only the window action that applies, warnings show in a box, and the VPN page
  turns the VPN on or off.
- Playwright works in every sandbox: Edge for tests and the Playwright MCP server, and downloaded browsers are kept.

## 1.11.2

- Ctrl+C meant as "copy" no longer stops the agent: in an attached terminal and the sandbox window a single Ctrl+C is
  held back (the window title says so) and a second one within 1.5 seconds sends it. Esc still stops an agent. Turn it
  off with `attach.confirmCtrlC: false`. In the web terminal, Ctrl+C with text selected copies it.
- The self-test runs outside a sandbox again (the GitHub Actions HCS test failed at its first step): no test loads the
  sandbox's own runtime any more, and the `layout` suite checks it.

## 1.11.1

- The menu no longer closes when an action fails: the problem is shown where you chose it (for example when an option
  could not be read or saved), and you can go on.
- More of the tool in the web UI: Maintenance > Updates, Data, Storage, Health, Logs and Engine, Settings export and
  import, and the Web UI's own server in the menu. Each is written once for the command line, the menu and the browser.
- VPN in the web UI, under Settings: its status, and saving or deleting the login (typed hidden, never shown).
- **VPN (alpha) fixes from the first real try.** OpenVPN now installs in Windows Sandbox (its installer asks WMI about
  services, which Windows Sandbox could not answer). The kill switch now holds: Windows Sandbox allows all outbound
  traffic itself, so the kill switch is made of block rules, and a direct connection is tried before the sandbox is
  said to be offline. Before, a failed tunnel left the sandbox online while it said "no internet".
- **(Alpha)** `sandbox engine clean` stops HCS systems a crashed command left running, after naming them. Only your
  own are touched: HCS sandboxes now carry a tag for the Windows user that started them.
- A check for PowerShell variable mistakes (built-in names, letter-case clashes, settings leaking out of functions)
  runs over every script in the self-test.

## 1.11.0

- **Web UI (beta), rebuilt.** A new look in dark and light; a sidebar with the sandbox's live state; a search over
  pages, sessions and every setting (Ctrl+K). Settings show one category at a time with a search, and each setting's
  control sits in its row: switches and choices save at once, text and numbers when you press Enter. Folders and files
  are picked with a folder browser instead of typed. Sessions show as cards with a New session button. The terminal
  has find, text size, full screen, clickable links and, on phones, a row of the keys a phone keyboard lacks. Areas
  that are not in the web UI yet are no longer dead links. Everything still runs through the same shared code as the
  CLI and the menu.
- **More of the tool in the web UI**, each written once for the command line, the menu and the browser: Agents (start
  one, which then opens its terminal, add one, make one the default, remove one), Accounts (save, use, rename and remove
  logins), Apps (switch catalogue apps on and off per scope, your own programs, request an app) and Sandbox > Projects
  (project roots, projects, all or chosen), with nested navigation. Starting an agent from the web now runs the same
  operation as the menu (the old `POST /api/sessions` is gone). Maintenance follows.
- The menu's Sessions page has a New session key (n).
- **Builds no longer fail with "the paging file is too small" (os error 1455) or out-of-memory errors in a healthy
  sandbox.** Every new session re-applied its own memory limit to the job shared by all agents, so a session that
  joined later could shrink everyone's limit (to 6 GB on a 32 GB sandbox). The job's limit is now only a last-resort
  backstop just below the sandbox's commit limit (RAM plus paging file), set once by whoever creates the job and never
  changed by a session that joins; slowing builds down comes first. `sandbox.agentMemoryHeadroomMb` now means the
  distance of that backstop below the commit limit.
- **The memory governor slows builds down in steps, like a PC, instead of pausing one compiler.** As the sandbox's
  memory fills, build programs get lower CPU and memory priority (Windows trims their pages before the agents'), then
  less CPU together (60 %, 35 %, 15 %), then compilers take turns (the others wait, suspended a few seconds at a time and
  always resumed, who waits changing every 20 seconds) and the waiting ones are trimmed to the paging file. It also acts
  when commit would run out within seconds at the rate it grows. Builds get slower; nothing fails. It never touches the
  agents, also when they run as node.exe (Codex, Gemini ...).
- When this PC is nearly out of memory (under 1.5 GB of RAM free, or commit within 4 % of its limit), its watchdog says
  so at once and the sandbox's builds go straight to the governor's last step until it passes; when the PC is only low,
  builds go to step 2 as before.
- **The sandbox never gets more memory than this PC can keep in RAM for it**: the PC's RAM minus max(reserveHostMb,
  25 %), and 2 GB more with vGPU on. A fixed `sandbox.memoryMb` above that is lowered (the launch says so). More would
  be paged to this PC's disk while the sandbox pages to its own, the most likely cause of whole-PC freezes under heavy
  builds.
- **Agents see what the sandbox can really give them.** With a CPU cap, the sandbox's programs run on that share of the
  processors, so cargo, .NET, ninja and `nproc` count right, and `NUMBER_OF_PROCESSORS` says the same. Each session
  gets cargo and CMake job counts from a build budget (one job per 3 GB after 6 GB, up to 8 per session), and
  `run\budget.json` (`SANDBOX_BUDGET_FILE`) states the real numbers for agents to plan with.
- More links at once: `toolchains.rust.linkSlots: "auto"` allows one per 3 GB after 6 GB, 2 to 8 (was 2 to 4), now that
  the governor slows links down when memory runs short.
- Web UI: connections no longer pile up. The server pings every page and drops those gone without closing, a new page
  always connects (the oldest connection makes room instead of the new one being refused), a hidden tab stops reading
  live data and lets go of its connections, a closed one closes them at once, and a server of another version (left
  running across an update) is replaced instead of reused. The server ends by itself after 30 minutes unused while no
  sandbox runs.
- An HCS engine workflow for GitHub Actions, run by hand (Actions > HCS engine (alpha)): it builds, checks the HCS
  documents and tries a Hyper-V utility VM on hosted Windows runners, and says which isolation really worked
  (docs/development.md).
- The VPN is labelled alpha everywhere it shows (settings, `sandbox vpn`, the launch warnings, docs): it has not been tried on a real PC yet.
- Terminals no longer show a second copy of the agent's screen at the bottom when another viewer (the web UI, a
  terminal on the PC) joins or types: with conpty.dll the session is resized only when the size really changes, and a
  viewer that only looks leaves the size to the one in use until it types.
- The memory governor no longer writes a broken sample when a process ends while it is being read (it logged "bad
  sample" and skipped that round).

## 1.10.0

- The web UI starts with every sandbox when `web.enabled` is on (before, nothing started it, so nothing answered on its
  port), and the new `web.openOnLaunch` opens it in your browser already signed in.
- Boot fixes: the firewall rule that limits the terminal channel to this PC was never created (its program path was a
  short 8.3 name netsh cannot resolve); it is now made from the full path, retried, and a missing protection shows in
  the boot summary. App shortcuts failed whenever there were two or more (Windows PowerShell 5.1 passed the list as one
  object). Node is copied from this PC when the version matches before nvm is tried; copies that robocopy cannot finish
  are retried; claude-mem saves skip files the agent removes mid-copy and never copy SQLite journals.
- A compiler paused by the memory governor is always resumed, also when the governor itself is killed mid-pause.

- One shared core for the command line, the menu and the web UI (`src/app`, docs/design/shared-core.md): status,
  sessions, restart, stop, show/hide and settings are each written once and drawn by all three. The web UI moved from
  Bootstrap to Mantine, with the menu's sections down the left, and gained the Sandbox and Settings pages (change or
  reset any setting; secrets show as `***`).
- New: `sandbox config reset <setting>` and `sandbox config list [--json]`.
- Heavy load slows builds down instead of closing the sandbox (docs/troubleshooting.md): memory sizing also respects
  this PC's commit limit, everything the agents start shares one job object with a memory limit
  (`sandbox.agentMemoryHeadroomMb`), a governor in the sandbox lowers the priority of compilers and pauses the biggest
  one for a few seconds when memory runs low (`sandbox.pressureResponse`), the background sync asks the sandbox to
  slow down when this PC itself runs low on memory or CPU, and cargo jobs fit the memory. With vGPU on the sandbox
  runs gentler (CPU cap 15 points lower, earlier thresholds, at most max(2, cores / 4) compilers at once). The PC watchdog also watches the disk queue. doctor checks the PC's paging file and warns about vGPU.
- `sandbox logs --crash` prints the last crash report, now with the freeze gap, blue-screen codes, WHEA and
  resource-exhaustion events, crash dumps, this PC's memory log and whether vGPU was on.

## 1.9.0

Everything new here is opt-in; with the defaults a sandbox starts exactly as before (a test compares the files
byte for byte).

- Sandbox engines: Windows Sandbox now runs behind an engine layer, so other engines can plug in. `sandbox engine`
  shows the engine in use and what each can do; `sandbox engine check hcs` lists what this PC lacks for the HCS engine,
  with the exact commands, and changes nothing.
- **Contained storage (beta)**, `storage.contained: vhdx` / `sandbox storage contained on|off|status`: the sandbox's
  tools, logins, logs, databases and caches live in one disk image per data set instead of loose folders, mounted on a
  private folder only while a sandbox runs (one Windows permission prompt). Doctor finds and fixes a mount left behind.
  Not yet tried on a real PC: run `scripts/experiments/Test-ContainedStorage.ps1` first.
- **HCS engine (alpha)**, `sandbox.engine: hcs`: the base for headless agents in a Hyper-V isolated Server Core
  container whose storage disk is attached to the VM, never mounted on your PC. Its documents are checked against
  Microsoft's published HCS schema, and its helper only ever touches compute systems and disks this tool made. Starting
  it is not enabled yet.
- Fixes: the HCS helper refused nothing by id before (it now acts only on systems this tool owns), and HCS error codes
  are reported with Microsoft's own wording.

## 1.8.0

- The menu is fast while agents work: nothing it draws or a key does waits for Windows any more (the process list is
  read in the background; a key used to take one to two seconds on a busy PC), only changed lines are redrawn, slow
  screens show "Loading…" and keep your place. Maintenance > Health runs its checks when you ask (Enter).
- `sandbox config export` / `import` (and Settings > General): share your settings as a file. Only what differs from
  the defaults; never secrets, the data folder or paths of this PC; an import shows what changes and asks first.
- The menu remembers the last section, category and search between runs.
- Apps > Request an app… (key `r`) opens a prefilled request on GitHub.
- VPN: your own WireGuard file (`vpn.provider: wireguard-file`), checked like the OpenVPN one (no scripts), its keys
  handed to the sandbox only through the one-shot file. Not yet tried on a real PC.
- Antivirus false positives: the installer no longer makes a Start menu shortcut (Malwarebytes reported it as
  "Trojan.Loader"; `-StartMenuShortcut` makes one anyway) and removes the old one. HostTools.exe has a plain name and
  full file details (publisher, product, description, version).
- `scripts/experiments/`: two read-only or self-cleaning probes to run on a PC before contained storage and an HCS
  engine are built (see docs/roadmap.md).

## 1.7.1

- Codex could not run any command ("CryptUnprotectData", "please restore the workspace runner"): its own command
  sandbox keeps local users' passwords sealed to the sandbox that created them, and every sandbox is a new machine.
  Those files are now removed at each boot (harness `bootReset`) and Codex sets its sandbox up again.
- Copying text from an agent's session: the agent's own copy now reaches the clipboard in the sandbox's terminal, and
  in `sandbox attach` while `sandbox.clipboard` is on. Clipboard reads stay blocked. To select with the mouse while an
  agent has it, hold Shift while you drag.

## 1.7.0

VPN (NordVPN first; built and tested in a sandbox, still to be tried on a real PC: [docs/vpn.md](docs/vpn.md))

- NordVPN inside the sandbox only, your PC's own connection untouched: sign in to your Nord account on the website
  with your normal login once, copy its service credentials, and `sandbox vpn login` keeps them encrypted on this PC.
  Each sandbox picks a NordVPN server, connects with OpenVPN and, with the kill switch on (the default), has no
  internet when the tunnel is down. `sandbox vpn status` and Settings > Network show it. Your own `.ovpn` works too
  (`vpn.provider: openvpn-file`).

Credentials

- Saved logins (every agent) are encrypted at rest with Windows DPAPI for your user; older saved logins are encrypted
  the first time they are read.
- Agent API keys (`environment`), a copied Claude login and the VPN login never go into launch folders,
  `session.json` or the folder other users may write to: the sandbox reads them once from a file it deletes.
- Secret settings print as `***` in `config`, the menu and every `--json` output. A proxy with a password in its
  address is refused.

Install copies and folder permissions

- `sandbox doctor` lists every `sandbox`, `agent-sandbox` and `claude-sbx` on the PATH, says which runs and how to remove each other one. `sandbox --version` says where it runs from (`--version --short` is the plain number). A copy that is not the installed one says so once per version.
- `npm run install:global` refuses while a managed install exists (`-- --force` to override). The installer refuses a just-you install next to an everyone install and offers to remove an older per-user install and `C:\Scripts\agent-sandbox`.
- Sharing finds the all-users install from any copy, and a launch says so when sharing is on but there is no such install.
- A launch with sharing off skips the permission step when the sharing group has no entry on your folders. Repair makes a data folder with files private without the 30 second limit, and says it can take minutes.

## 1.6.0

Fixes
- An all-users install could not start a sandbox when your storage held many files: every launch rewrote folder
  permissions over everything inside it and stopped after two minutes with "Could not change the folder permissions
  ... ETIMEDOUT". A launch now writes only the entries that change, on those folders alone, and takes under a second.
  The installer no longer rewrites the permissions of `%ProgramData%\AgentSandbox` when they are already right.
- Starting an agent from another project folder in the running sandbox failed with "the running sandbox works on ...
  and Windows Sandbox cannot add folders while it runs", even for a folder in one of its roots, when another copy or
  version of `sandbox` had started it. The sandbox's projects are now read from any version and rebuilt from its
  launch folder when needed.
- A launch can no longer hang without a word: time limits on the Windows tools it runs, a check that Windows Sandbox
  really started, and a clear message when the sandbox never reports in.
- Codex starts: its databases live on the sandbox's own disk (SQLite cannot run on a mapped folder) and are saved,
  also while Codex runs.
- Every new terminal tab has the right PATH (PowerShell, pwsh, cmd, Git Bash), every configured agent works by name in
  any tab, and an agent that is not installed yet installs itself the first time you type it.
- A failed update or install puts the previous version back and turns automatic updates off (you are told once).

New
- Your data folder: new installs keep it in `%ProgramData%\AgentSandbox\users\<you>`, readable only by you, for both
  kinds of install. Existing data stays where it is; you are offered a move (size, time, a warning when it is big)
  after an upgrade or a switch of install type, in Settings > General (with a folder browser) and with
  `sandbox storage move`. Older versions still find it after a move.
- The menu: navigation on the left as a tree, Agents (start, add your own, make default, remove), Settings in 8
  categories, inputs that fit each setting (choices, number ranges, folder pickers, list editors).
- The command line: help grouped by topic, "did you mean", pickers when an argument is missing, confirmations before
  anything is deleted, `sandbox config get/set`, `--agent` (`--harness` still works).
- `sandbox doctor` and `sandbox repair`: live grouped output, 31 checks (most can fix what they find), a repair log,
  and `doctor --fix`.
- `claudeProfile.sharePluginsAcrossAccounts` (off by default): Claude plugins follow you to your other data sets.
- `sandbox web` (beta, off by default): your sessions in a browser on this PC, with a live terminal.

## 1.5.0

- The installer asks "Just me" or "Everyone on this PC", and installs side by side versions with a private Node.js and
  commands that read two pointer files. It replaces npm and 1.x installs, brings your settings up to date, and can be
  run with options or uninstalled (`-Uninstall`, `-RemoveData`). Releases list a `SHA256SUMS` file and the package
  carries its dependencies.
- `sandbox update` checks, installs, and rolls back versions, and `--auto on|off` switches automatic updates (a
  scheduled task for everyone, a daily check at command start for one user). The Maintenance tab has an Updates row.
- Other Windows users of an all-users install can use the sandbox you started when `sharing.otherUsers` is on:
  `status`, `sessions`, `attach`, `exec`, `db` work for them, `stop` needs the owner's name typed, and the rest is the
  owner's alone. Their own logins and agent environment are never sent into your sandbox.
- `sandbox migrate` brings your saved settings up to date after an upgrade, with a backup. A storage folder an old
  `config init` wrote into your config no longer overrides the shared folder of an all-users install.
- A new menu: the areas are tabs along the top, every command has its own screen, and Settings keeps unsaved changes
  until you save (Ctrl+S) or discard them.
- Saved logins for every agent, not just Claude: Codex, Gemini, OpenCode, Qwen, Copilot, Kilo, Amp, Cline, Continue,
  Kimi, Reasonix, CodeWhale, Aider and the rest. `sandbox accounts --agent <name>` and the Accounts tab.
- Any agent can join a running sandbox, from any project folder. When the sandbox lacks something the project needs:
  Restart (the open sessions come back and continue their conversations), Continue without it, or Cancel.
- `sandbox resume` reopens the sessions of the last sandbox, each in its own conversation. `resume.sessions` and
  `resume.restartAfterCrash` choose what happens after a crash or restart.
- Every boot tool can be `true`, `false` or `"auto"` (installed when the project uses it): Bun, uv, gh, pwsh, VS Code
  and the rest.
- Optional reverse-engineering tools in `apps.install`: REA (Reverse Engineer Anything), Ghidra, x64dbg, ILSpy,
  dnSpyEx, Detect It Easy, PE-bear, Cutter, radare2 and JADX.
- `sandbox host <agent>` runs an agent on this PC (not sandboxed) while your agent commands are forwarded to the
  sandbox.

## 1.4.3

- Rust builds on the GNU host link with lld, and only a few links run at once across the sandbox. This uses much less
  memory.
- Crash reports: the next launch says why the last sandbox ended. Reports are kept in `<storage>\logs\crashes` for
  crashes inside the sandbox and for this PC's blue screens.
- A memory log every 5 seconds while memory is high, and `memory-pressure.txt` (ok, high or critical) inside the sandbox.
- `claude` is on PATH in new terminal tabs. `py`, `pip` and `python3` work in Git Bash.

## 1.4.2

- Mapped folders appear where you asked: at the PC path or at the guest path you give.
- Joining a running sandbox asks first. A project that needs stricter settings is refused with the reason. A project
  that needs something the sandbox lacks gets Continue anyway, Restart with them, or Cancel.
- The background watcher never outlives the sandbox. The installer stops watchers left by older versions.

## 1.4.1

- A project's folders outside it (game installs and similar): `projects.allowOutsideMappings` ("ask", true or false).
  A guest path can be left out, and `sandbox config check` previews every folder.
- A project keeps the same path in the sandbox whichever project starts it, so git worktrees keep working.
- Joining a running sandbox that lacks what the project needs (vGPU, folders, memory) offers Continue anyway, Restart
  with them, or Cancel.
- First start: a heads-up with the download size, live progress, "still working" messages and "Ready in ...".
- Agent sessions: the mouse wheel and clicks reach the agent again, and split key sequences no longer leave stray letters.

## 1.4.0

Also contains 1.3, listed below.

- Audit log (optional): programs started in the sandbox, files changed, sessions and repo-guard findings. Kept for a set
  number of days and size-capped. Read it with `sandbox audit`.
- Containment without admin: programs and scripts the sandbox writes into a project get the "downloaded from the
  internet" mark (`storage.markSandboxFiles`). A warning when the persisted data passes `storage.warnDataGb`.
- Agents left overnight: the PC stays awake while a sandbox runs (`sandbox.keepAwake`). A warning when Windows Update
  waits to restart. The next launch says why the last sandbox ended.
- Windows inside the sandbox crashed under heavy parallel builds. Fixed with a fixed-size paging file
  (`sandbox.pageFileMb`), a memory log in `C:\AgentData\logs` (size-capped), and fewer cargo jobs per agent by default.
- A project's looser request (vGPU and similar) can be allowed once, for that project only. With vGPU, Vulkan runs on
  the GPU.
- The CPU cap and paging file helpers are small C# files with readable scripts around them.

### 1.3 (released inside 1.4.0)

- Git-ignored files and folders (node_modules, .env, build output) stay out of the sandbox (`workspaceFilter`). The
  sandbox works on a copy kept in step both ways, and the real `.git` is mapped beside it.
- A project asking for something only you can allow (vGPU and similar) is told at launch, with how to allow it.
- Rust: `CARGO_TARGET_DIR` per checkout, so git worktrees of several agents no longer share one target folder. GNU
  defaults that fit Windows (fewer jobs, line-table debug info).
- Git in the sandbox uses `core.autocrlf=input`, so checkouts made inside keep LF line endings.
- claude-mem keeps a few dated backups instead of replacing its only copy. The `py` launcher is next to `python`.
- Network settings: allow only some hosts (proxy and firewall), blocked hosts, the LAN block, DNS, an upstream proxy,
  and port forwarding from the PC into the sandbox.
- Security sweep: history syncs back for this project only, with no other projects' transcripts. Sandbox text is shown
  without escape codes everywhere. Attach connects only to the sandbox's own address.

## 1.2.0

- A full-screen menu (`sandbox` with no arguments): categories, search, command forms that show the live command line,
  and running sessions to attach to.
- A settings editor in the menu, with two tabs: All projects and This project. It shows value, default and source for
  each setting, and has editors for lists, maps, folders and agents.
- An apps catalogue of 60 apps and command-line tools, by category, installed portably. Your own programs can be added
  (`apps.custom`).
- VS Code set up for the sandbox's tools, with the extensions for the languages the project uses.
- Windows Terminal: new tabs open in the project folder.
- Agent sessions use Microsoft's newer pseudo console: no garbled screen after resizing, real scrollback, and late
  viewers get a replay.
- Security: the attach output filter was rewritten (it closed an OSC 52 clipboard bypass). Project files cannot map
  folders outside the project. The repo guard covers agent and editor files, submodules and more git keys.

## 1.1.0

- The sandbox's CPU is capped at 80 % by default, and its RAM share at 80 % by default.
- Several projects in one sandbox: join a running sandbox from another project folder, start several agents at once
  (`--session`), and restart to add projects when needed.
- Agent commands (Beta): typing `claude`, `codex` and similar on the PC starts them in a hidden sandbox.
- Command-line polish: progress lines, `NO_COLOR`, clearer prompts and option checks, and a global `--config`.
- `downloads.requireChecksum`. The installer refuses a release package with no listed SHA-256, unless
  `WDS_ALLOW_UNVERIFIED=1` is set.

## 1.0.5

- Databases start on demand: `sbx-db`, `sandbox db`, and `--database` at launch.
- Published to npm: the first version from the PC, then every release from CI.

## 1.0.4

- MSVC is installed without its installer, when `toolchains.msvc.acceptLicense` is on. PowerShell 7, command-line tools
  (`gh`, `zstd`, `openssl`), software Vulkan, and mirrored paths for game projects (`guestWorkspace: "mirror"`).
- The Node install uses a temp folder on the data disk, which fixes failed installs.

## 1.0.3

- A settings screen in the menu.
- `attach.auto` and `attach.autoHide` settings.

## 1.0.2

- Only what the project needs is installed: toolchains are detected from the project's files on the PC.
- `sandbox attach`, `sessions` and `status` also work inside a sandbox.
- Safer deletes: nothing can reach a profile, a drive or Windows.
- `sandbox claude` and `claude-sandbox` are the names to use; `claude-sbx` is the old name.

## 1.0.1

- Install commands that work, a short README with a docs folder, and CLAUDE.md for agents.
- `sandbox data` shows disk usage per drive.
- Fixes from review of the host and sandbox code, with fewer lookups at each boot.

## 1.0.0

- The first release of the npm package: a `sandbox` command with sessions, attach, toolchains, and sync of your Claude
  history between the sandbox and the PC.
