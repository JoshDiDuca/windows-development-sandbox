# Backlog: stable, fast, cheap to work on

Work that keeps the sandbox standing and makes this repo quicker, cheaper and calmer to work on. Product features are in [roadmap.md](roadmap.md).

- **P0 comes before everything.** A crash, a freeze, lost work or a broken basic (terminal, clipboard, builds) goes to
  the top the moment it is seen and is the next thing picked up, ahead of features and releases in progress. It stays
  P0 until the root cause is proven and fixed. A mitigation does not close it or lower it.
- **Pick from the top.** One item per branch. Only open work is listed, with no status notes: the branch that ships an
  item deletes it here (the changelog keeps the history).
- **Measure before and after**, and put both numbers in the commit.
- Numbers below: 2026-12-22, a sandbox with 32 cores and 42 GB. *Est.* means not measured yet.
- Size: S under an hour, M a few hours, L a day or more (agent time).

## 0. P0: now

| # | Size | Do | Why | Done when |
|---|---|---|---|---|
| P0-3 | S | **Long Git Bash commands: confirm the launcher (`sandbox/bash-launcher`) with a real one, then close the ways past it.** Proven: Git Bash started by a Windows program with 26,600 characters hangs, also in a plain Windows Sandbox; 8,000 is fine; a native program takes 29,000; behind the launcher the real bash and its forks have about 190 characters (short test lines, low border). Open: no long command has gone through it yet; which step in bash hangs, and why the shares then stop. The ways past it (a Git Bash that starts `bash`, `sh` or another MSYS program with a long argument, git aliases, VS Code's terminal, a Windows program started from Git Bash) now meet the repaired runtime (`sandbox/git-runtime`): forks get at most 8,190 characters. Still with the whole line (up to about 30,000 characters): the first start of each such program. It is the same Windows call as a fork, and no long one was ever run from inside Git Bash, so whether it can hang is open. Not covered: a sandbox whose local copy of Git failed, another Git version than 2.56.1, and an MSYS2 or Git that somebody installs in the sandbox | Every freeze followed a long command (17 of 17) | Commands of 26,600 and 29,000 characters run in a real sandbox while the shares answer, and nothing starts an MSYS program with a long line |
| P0-2 | S | **Unreal links onto the workspace: prove the new link shim in a real build.** Run one UnrealBuildTool build of a project on the share, once with UBA and once with `-NoUBA`, and check its `.dll`, `.lib`, `.exp` and `.pdb` for zeros | The cause is fixed and shown with UbaCli (builds-all-languages 3.1c), but no real UnrealBuildTool run has used the new shim yet | Both builds link without error 9666 or `[NoUba]` retries, and no output is zeros |
| P0-1 | L | **The sandbox freezes: its mapped folders stop answering.** Prove what hangs (evidence: `.worktrees/notes/freeze-2026-12-22.md`), then fix that cause, or design the hot work off the shares if it is a Windows bug | Twice on 2026-12-22 (12:33:55 on 1.38, 13:32:31 on 1.42.1): every agent and session lost, with healthy memory, disk and share latency seconds before | The cause is proven, and the work that froze it (parallel git, greps, builds, Unreal, 10 or more agents) runs for days with no limit on agents and no freeze |

## 1. Crashes and stalls

From the review of 2026-12-22. That day a sandbox froze for 18 minutes before it ended, and nobody was told.

| # | Size | Do | Why | Done when |
|---|---|---|---|---|
| R16 | S | **A heavy slot always has an owner.** Agents take slots only through a command that records the owner's process, so a dead owner's slot is free at once; `scripts/test.mjs` and CLAUDE.md use only that (R4 builds the same helper) | A slot made by hand (`mkdir wsbx-heavy-N.lock`) names no owner, so one left behind blocks half of all builds and tests for an hour. On 2026-12-23 at 23:30 every agent queued on the other slot, one of them for 5 minutes with the CPU at 1 % | A slot whose owner is killed is taken by the next waiter at once, and no instruction says to `mkdir` a lock |
| R3 | S | Read the daemon's block lines after a day of use and give a name to whatever still shows as `unnamed work` | 261 blocks in one 23-hour boot, 48.7 s the longest, none with a cause; the lines name their work now, not proven on a real day | A day's log has no `unnamed work` |
| R14 | M | **Start the daemon's programs off its loop, without leaking handles between them.** A worker thread of its own (branch `perf/program-starter`) is not enough: Windows gives every inheritable handle to whichever child starts at that moment, so a ptyhost got the write end of another program's stdout pipe and that program's `close` came only when the session ended (37 of 40 rounds late, 0 of 40 on one thread). Either every start of the process goes through one place, or each start passes its own handle list (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`). Settling on `exit` instead of `close` is no fix | `spawn` holds the daemon's loop for as long as `CreateProcess` takes, seconds on a busy sandbox | No start blocks the loop, and a test that starts a long-lived child beside 40 piped ones sees every `close` on time |
| R15 | M | **Fewer program starts for the attribution hook, and husky covered.** Today: a global `core.hooksPath` with a script under every hook name, and a repo with its own `core.hooksPath` (husky) keeps its gap. A right design covers every Git (GitHub Desktop and a kept Visual Studio bring older ones), covers husky, runs our check once, and starts fewer than today's 12 hook scripts. A hook in the configuration (Git 2.54, branch `perf/one-commit-hook`) does not by itself: older Gits ignore it, and beside `core.hooksPath` our check ran twice. To weigh: our own local Git copy has its own `etc/gitconfig`, so settings can differ between it and other Gits (today `GIT_CONFIG_SYSTEM` points every Git at the kept one's) | Measured: `core.hooksPath` 12 hook scripts, 14 git processes, 881 ms a commit; configuration hook alone 1, 2, 285 ms; both, median 1167 ms against 987 ms on master (10 alternating rounds) | All four hold, and a commit is not slower than today |
| R4 | M | One heavy-slot helper on two named mutexes (`slot.exe run -- <command>`), replacing the lock folders in `scripts/test.mjs`, `HeavySlot.cs` and `heavy-slot.ts` | Three copies of the rules; taking over a stale slot can let two in; all of them poll | 20 contenders never exceed 2 holders; a killed holder frees its slot at once |
| R6 | M | The C: guard names the writer: free space from the governor's 2-second sample; under 3 GB, tell the agents which folder grows; trim regenerable caches, largest first, never one in use | C: fell to 145 MB while the guard removed five empty folders | A test volume that fills up gives a notice naming the writer |
| R8 | M | Reproduce the freeze: one worktree, `npm test` with recursive greps, the freeze recorder on | The trigger is unknown; load is not proven to be the cause | It is reproduced, or an hour of it runs clean |
| R9 | S | Fallback console: put its conhost in a kill-on-close job (`PtyHost.cs`) | A ptyhost killed in mid-output leaves a conhost running (only without conpty) | No conhost left after 50 kills |
| R10 | S | **Priority P1, the owner decides:** the "from the internet" mark for programs in every mapped project, not only the launch folder | `saveMarkedProjects` gets the launch folder only, so a program planted in another mapped project can run on the PC without a warning | The owner said yes or no; on yes, projects mapped at launch and joined later are marked too |
| R11 | M | **Headroom stops every session at once, up to 15 s.** Find what blocks its one process. From its log of 2026-12-22: 281 of 13,605 requests were held over 1 s before leaving, and 126 times it logged nothing for over 1 s while requests waited. Seen with lossy compression; `--lossless` leaves out the retrieval work that ran around some of the stops, which is no proof. A second proxy under load (16 clients) never stopped longer than 0.6 s | All sessions freeze together; the add-on saves about 1 % | The blocking call is named and gone, or a week of logs with `--lossless` shows no stop over 1 s |
| R13 | M | **Agents' scratch files are gone after a restart.** Proposal: the daemon mirrors only Claude's `scratchpad` folders, one way, to `C:\AgentData\state\scratch\<project>\<boot>` (async copies, changed files only, no links followed, at most 1 MB a file and 50 MB a boot, kept 7 days). The session-start note names the last boot's folder. Not `CLAUDE_CODE_TMPDIR` on the share: that moves every temp file there, and every command's output with it. Owner decides first: scratch files can hold private data, and this keeps them on the PC | A crash loses test rigs and notes that took an agent hours | After a killed sandbox, the next agent finds the earlier scratch files; command speed unchanged |

## 2. Waiting on tests

A full run takes 260 s. The pool lanes finish at 102 s; everyone then waits for the live lane, which runs 18 suites one
at a time.

| # | Size | Do | Why | Done when |
|---|---|---|---|---|
| T3 | S | Find why `git-gc` takes 51 s for 10 checks; use a smaller repo or run its cases at once | Second longest suite; it took 206 s and failed once under load | Under 15 s, same checks |
| T1 | M | Split the live lane into 2-3 lanes (`runner/lanes.ts`). First list which live suites share a port, named job, pipe or temp name; those stay together | The live lane is 60 % of the wait. *Est.* 260 s to about 130 s | Full run under 140 s, 5 runs in a row with no new flakes |
| T2 | M | Cut `live-terminal` (97 s, 56 checks) into 3 suites by section | It is the longest suite, so it caps T1 | No live suite over 40 s, same checks |
| T4 | L | Make `--affected` narrow: import the file, not the barrel, in tests and hot modules | 296 of 958 source files each trigger over half of the suites. A log-rotation change runs 86 of 101 | Under 100 files trigger half the suites |
| T5 | S | Remember a pass by git tree hash; `npm test` on the same tree says so and stops (`--force` runs it) | 1.42.1 ran nearly every suite 3 times before release | A second run on an unchanged tree takes seconds. Never used by CI |
| T6 | S | Print progress every 30 s: suites left, slowest one running, time left | Agents and people cannot tell slow from stuck | A silent run never lasts over 30 s |
| T7 | S | List the suites that needed a re-run in every release's log; one that repeats blocks the next release until it is fixed | A live suite that fails and then passes alone counts as passed, which can hide a real fault | The release log names them |

## 3. Dead processes and stuck waits

| # | Size | Do | Why | Done when |
|---|---|---|---|---|
| P1 | M | Say who holds a folder open (Restart Manager or handle list), read-only, in `sandbox doctor` | 5 empty worktree folders could not be deleted, and nothing could say why | It names the process and pid |
| P2 | S | A wait that ends: a helper that waits for a pid **or** a result, and reports "died without a result" | Agents have waited hours on a process that was already gone | Used by the test runner and named in CLAUDE.md |

Rule for all of these: end only what we started, by job or by recorded pid and start time. Never by name.

## 4. Tokens

| # | Size | Do | Why | Done when |
|---|---|---|---|---|
| K1 | S | Move shipped plans to `docs/design/done/` with a one-line index, and drop "Recently shipped" from `roadmap.md` (it stops at 1.17.0) | `docs/design` is 1.16 MB (*est.* 290,000 tokens), mostly finished work that searches still hit | Only open designs stay in `docs/design/` |
| K2 | M | Split the largest files by job: `PtyHost.cs` (104 KB), `app.test.ts` (85 KB), `remote.test.ts` (67 KB), `heavy-load.test.ts` (66 KB) | One full read costs *est.* 16,000 to 26,000 tokens; `PtyHost.cs` changed 13 times in two weeks | None over 40 KB, no behaviour change |
| K3 | S | A `--brief` test output: failures, the summary's failed rows and the last line only | Agents read about 100 summary rows to learn "passed" | A passing run prints under 10 lines |

## 5. Areas of the sandbox to target

Where time or trouble keeps showing up. Measure first, then add a numbered item.

- **Mapped share:** the slowest part of every build, install and delete. Keep outputs on local disk.
- **Boot:** `boot.ts` is the most changed product file (19 times in two weeks). Check start time before and after.
- **PATH length:** 13,660 characters in a long-running sandbox; cmd.exe stops at 8,191. Fixed for new sandboxes in
  1.41.0: confirm it stays short after a day of use.
- **Headroom:** two logs of 34 and 37 MB before 1.42.1 capped them. Confirm the cap in a new sandbox.
- **Terminal host (`PtyHost.cs`):** consoles left behind, resize and replay. Every change needs the live suites.
- **Memory under load:** `MemGov.cs` and launch sizing. A crash here loses every session.

## 6. Needs a real PC (the owner)

- Fresh 1.42 sandbox: boot time with background ngen (`sandbox.nativeImages`), and helper calls under 60 ms.
- Build one real project per language on 1.41 or later (.NET and npm/pnpm first).
- Update, `sandbox --version`, and going back a version from the web UI.
- Ctrl+C in Claude: twice shows the y/n question, and again exits.

## 7. Saved Claude logins

| # | Size | Do | Why | Done when |
|---|---|---|---|---|
| L1 | M | The guest notices a `/login` in the main Claude by itself and moves an open `claude-<main login>` tab back to its own login | That tab runs on the new account until the next PC pass, up to about 1 minute | A `/login` in the main Claude never changes the account of a `claude-<name>` tab |
| L2 | M | At a launch, the other data sets' logins are handled right from the first one | As in 1.44.0; it heals only when that data set is launched | A first launch with several data sets leaves every one's main login right |
| L3 | S | A failed take-over of the logins at boot is reported to the PC and sent again, not only logged | The PC counts it as sent, so the `claude-<name>` commands are missing until the next change | After a failed boot take-over the commands appear without a change on the PC |
| L4 | S | Saving `home` after `/login` renames the `kept-N` the PC already made for it | The login is left under two names (works, clutter only) | After `/login` and `save home` the list has no `kept-N` for that account |
