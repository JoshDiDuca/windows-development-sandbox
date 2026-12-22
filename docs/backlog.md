# Backlog: faster development

Work that makes this repo quicker, cheaper and calmer to work on. Product features are in [roadmap.md](roadmap.md).

- **Pick from the top.** One item per branch. Delete the item when it ships (the changelog keeps the history).
- **Measure before and after**, and put both numbers in the commit.
- Numbers below: 2026-12-22, a sandbox with 32 cores and 42 GB. *Est.* means not measured yet.
- Size: S under an hour, M a few hours, L a day or more (agent time).

## 1. Waiting on tests

A full run takes 260 s. The pool lanes finish at 102 s; everyone then waits for the live lane, which runs 18 suites one
at a time.

| # | Size | Do | Why | Done when |
|---|---|---|---|---|
| T1 | M | Split the live lane into 2-3 lanes (`runner/lanes.ts`). First list which live suites share a port, named job, pipe or temp name; those stay together | The live lane is 60 % of the wait. *Est.* 260 s to about 130 s | Full run under 140 s, 5 runs in a row with no new flakes |
| T2 | M | Cut `live-terminal` (97 s, 56 checks) into 3 suites by section | It is the longest suite, so it caps T1 | No live suite over 40 s, same checks |
| T3 | S | Find why `git-gc` takes 51 s for 10 checks; use a smaller repo or run its cases at once | Second longest suite | Under 15 s, same checks |
| T4 | L | Make `--affected` narrow: import the file, not the barrel, in tests and hot modules | 296 of 958 source files each trigger over half of the suites. A log-rotation change runs 86 of 101 | Under 100 files trigger half the suites |
| T5 | S | Remember a pass by git tree hash; `npm test` on the same tree says so and stops (`--force` runs it) | 1.42.1 ran nearly every suite 3 times before release | A second run on an unchanged tree takes seconds. Never used by CI |
| T6 | S | Print progress every 30 s: suites left, slowest one running, time left | Agents and people cannot tell slow from stuck | A silent run never lasts over 30 s |

## 2. Dead processes and stuck waits

| # | Size | Do | Why | Done when |
|---|---|---|---|---|
| P1 | M | Run each test lane in its own kill-on-close job (**in progress**, 1.42.2) | About one console was left behind per test run | A full run leaves no new process |
| P2 | M | Say who holds a folder open (Restart Manager or handle list), read-only, in `sandbox doctor` | 5 empty worktree folders could not be deleted, and nothing could say why | It names the process and pid |
| P3 | S | A wait that ends: a helper that waits for a pid **or** a result, and reports "died without a result" | Agents have waited hours on a process that was already gone | Used by the test runner and named in CLAUDE.md |
| P4 | S | Note the first failure of a flaky suite in the log (**in progress**, 1.42.2) | `live-terminal` failed once in 1.42.0 and the reason was lost | The log holds both attempts |

Rule for all of these: end only what we started, by job or by recorded pid and start time. Never by name.

## 3. Tokens

| # | Size | Do | Why | Done when |
|---|---|---|---|---|
| K1 | S | Move shipped plans to `docs/design/done/` with a one-line index | `docs/design` is 1.16 MB (*est.* 290,000 tokens), mostly finished work that searches still hit | Only open designs stay in `docs/design/` |
| K2 | M | Split the largest files by job: `PtyHost.cs` (104 KB), `app.test.ts` (85 KB), `remote.test.ts` (67 KB), `heavy-load.test.ts` (66 KB) | One full read costs *est.* 16,000 to 26,000 tokens; `PtyHost.cs` changed 13 times in two weeks | None over 40 KB, no behaviour change |
| K3 | S | A `--brief` test output: failures, the summary's failed rows and the last line only | Agents read about 100 summary rows to learn "passed" | A passing run prints under 10 lines |
| K4 | S | Trim `roadmap.md`: drop "Recently shipped" (it stops at 1.17.0) | Stale, and the changelog has it | The roadmap lists open work only |

## 4. Areas of the sandbox to target

Where time or trouble keeps showing up. Measure first, then add a numbered item.

- **Mapped share:** the slowest part of every build, install and delete. Keep outputs on local disk.
- **Boot:** `boot.ts` is the most changed product file (19 times in two weeks). Check start time before and after.
- **PATH length:** 13,660 characters in a long-running sandbox; cmd.exe stops at 8,191. Fixed for new sandboxes in
  1.41.0: confirm it stays short after a day of use.
- **Headroom:** two logs of 34 and 37 MB before 1.42.1 capped them. Confirm the cap in a new sandbox.
- **Terminal host (`PtyHost.cs`):** consoles left behind, resize and replay. Every change needs the live suites.
- **Memory under load:** `MemGov.cs` and launch sizing. A crash here loses every session.

## 5. Needs a real PC (the owner)

- Fresh 1.42 sandbox: boot time with background ngen (`sandbox.nativeImages`), and helper calls under 60 ms.
- Build one real project per language on 1.41 or later (.NET and npm/pnpm first).
- Update, `sandbox --version`, and going back a version from the web UI.
- Ctrl+C in Claude: twice shows the y/n question, and again exits.
