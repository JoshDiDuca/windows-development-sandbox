# Usability and correctness round, December 2026 (plan)

Planned on master 1.35.0 (145d75c). Four work packages (Q1-Q4), each for one Sonnet agent in its own git worktree and
branch. Every item below was checked against the current code (file:line as of 145d75c); line numbers drift a little
as you edit, so search for the quoted text. Follow this plan literally: where it says what to write, write that.

Read the repo's `CLAUDE.md` in full before you start (hard rules, layout, coding standard, gotchas) and
`docs/design/shared-core.md` (features are written once in `src/app`; surfaces only render).

## 0. Rules for every package

- **Own only your files.** Each package lists the files it may edit or create. The four lists are disjoint. If a fix
  seems to need a file another package owns, stop and write it in your report as "left for <package>"; do not edit it.
- **Do not edit** `CHANGELOG.md`, the `version` in `package.json`, any `AssemblyInfo.cs`, `web/**`, `src/shared/web/**`,
  `src/selftest/index.ts` (except Q4, which owns it). Put a one-line changelog suggestion in your report instead.
- **Tests go in the suites your package owns** (listed per package). Never add a new suite file (that needs
  `selftest/index.ts`), except Q4.
- **Done means:** `npm run build` passes (commit regenerated `schemas/*.json`); `npm test` prints `ALL TESTS PASSED`
  (gate on the text; run a live-test failure once more before calling it real); `npm run lint` and
  `npm run format:check` pass. Quick loop: `npm test -- <your suites>,app,layout`.
- **Look at what you changed on screen.** The CLI entry that runs is `node dist/bin/sandbox.js` (NOT
  `dist/cli/index.js`, which only exports and prints nothing). Inside this sandbox `launch`, `attach`, `exec`, `stop`
  refuse on purpose; check those with unit tests. `doctor` inside a sandbox takes its short in-sandbox branch.
- **Messages:** short plain English, `fail(message, fix)` for anything the user can act on, no jargon, no `sbx-*`
  command hints, no "run this command" hint spam. Guest text always through `safeText` / `plainText`.
- One commit per package on branch `qol/<slug>`, message `QoL Qn: <summary>` ending with the attribution lines your
  coordinator gives you. Do not push, do not merge, do not bump the version.
- **Merge order** (for the coordinator): Q1 before Q4 (Q4's acceptance grep expects Q1's manifest change, see Q4.6).
  Q2 and Q3 merge in any order.

## 1. Already fixed since the audit (do not redo)

| Audit item | Fixed in |
| --- | --- |
| 1.1 web terminal fails after 1 MiB (replay in small frames, reconnect once) | 1.32.0, 7569ad3 |
| 1.3 / 15.4 auto memory sized from free RAM; 32 GB default | 1.31.3, 073d201 |
| 3.2 A-C last-resort limit, level rule, "protection is off" said everywhere | 1.32.0, a9d3022 |
| 3.2 D pagefile auto, then leaves room for Rust builds | 1.31.3; 1.32.0, 44713f8 |
| 5.4 / 03.3 process list "unknown" stops launch, repair, clean-ups | 1.32.0, 7569ad3 |
| 5.4 / 06.6 stale watcher pid file | 1.32.0, 7569ad3 |
| 5.4 / 03.4 / 05.2 launch lock per data folder | 1.32.0, 449afc9 |
| 02.2 / 03.19 settings saves atomic and locked | 1.32.0, 449afc9 |
| 5.5 / 01.3 default access owner; view role reads status pages only; per-person socket limits | 1.33.0, 0032b75 |
| 01.1 long error messages cut to the wire limit | 1.33.0, 0032b75 |
| 1.8 / 04.1 detach returns to the menu; 04.11 dead sessions shown ended; 04.16 restart acts on highlighted session | 1.33.0, 0032b75 |
| 6.1 (critical) / 06.3 `.gitignore` from the view never reaches the PC; deletions to a trash; mass-delete stop | 1.33.0, c08486f |
| 5.3 / 10.1 / 10.2 `safeRemove` checks every component for links; bounded readers for `run\` files | 1.33.0, c08486f |
| 15b.1 docs say git readonly/none is a wrapper, not a wall (owner answer 10.8: docs now; the wall is a proposal, section 3) | 1.33.0 |
| Section 4 boot speed (Claude settings copy, Epic/DirectX in background, honest step times, async toolchains, lint rule against blocking calls) | 1.33.0-1.35.0 |
| 7 "migrate.test.ts writes the real machine config" | 1.35.0, 7098d70 |
| 9 / 6.6 / 15.1 stubs: Dart, Kotlin, Godot finished (WP2-WP4 of `no-stubs.md`) | 1.34.0, e87bded 8acb94a 77f6de8 |
| Unity Hub dead download address | 1.35.0, 3ca2b3c |
| 02.2 web UI calls recover (no replay of failed calls, back-off) | 1.31.4 |

Still open from `no-stubs.md`: WP1 (remove Android, Flutter, React Native, four sign-ins) and WP5 (delete the
readiness gate). They are package Q4 here.

---

## 2. Work packages

| Package | Branch | Goal | Roots it owns |
| --- | --- | --- | --- |
| Q1 | `qol/cli-truth` | Every command does what its help and docs say, exits with an honest code, and never prints or keeps what it should not | `src/cli/{index,report,history}.ts`, `src/cli/manifest.ts`, `src/cli/operations/`, `src/cli/output/print.ts`, `src/cli/commands/{repair,sessions,launch}/` (named files), settings share/run/def, sandbox.def, docs commands/configuration/install, README |
| Q2 | `qol/menu-keys` | The menu never loses your terminal, your edits or your keys: restore on exit, paste, small windows, Ctrl+C, danger dialogs, readable errors, `logs --follow` | `src/cli/tui/**`, `src/cli/menu/{menu,io-menu,shell}.ts`, `src/cli/menu/pages/list-page.ts`, `src/cli/commands/maintenance/logs.ts`, `src/cli/services/logs-service.ts` |
| Q3 | `qol/core-correct` | The shared core checks what it is given and says the truth: answers, agent names, declines, update texts and the newest version, web note, health text, data clean, number ranges | `src/app/kernel/{io,schema-node,fields}.ts`, `src/app/features/{agents,access,updates,web,health,data}/` (named files), `src/cli/services/update-service.ts` |
| Q4 | `qol/no-stubs` | No stub features: Android, Flutter, React Native and the keystore/Play/Expo/App Store sign-ins removed, old settings files keep loading, the readiness gate deleted | schema/defaults/detect for toolchains and accounts, `src/shared/accounts`, `src/shared/apps`, `src/shared/readiness.ts`, the stub guest/host files, settings categories/rows, services def/run, migrate, the affected docs and suites |

Shared files: only **Q4** touches `src/core/schema/**`, `src/core/config/defaults.ts` and `config.example.json`
(removals). No other package adds settings.

---

## Q1 - `qol/cli-truth`: commands say the truth

**Goal.** Every command line does what `--help` and `docs/commands.md` say, exits non-zero when something is wrong, and
never prints guest text raw or keeps secrets in its history.

**Files Q1 owns (edit only these):**
- `src/app/features/sandbox/sandbox.def.ts`
- `src/app/features/settings/settings.def.ts`, `settings-share.ts`, `settings.run.ts`
- `src/cli/manifest.ts`, `src/cli/index.ts`, `src/cli/report.ts`, `src/cli/history.ts`
- `src/cli/operations/input-exempt.ts` (new), `src/cli/operations/index.ts` (barrel: add the export)
- `src/cli/output/print.ts`
- `src/cli/commands/repair/run.ts`, `src/cli/commands/repair/printer.ts`
- `src/cli/commands/sessions/exec.ts`
- `src/cli/commands/launch/running.ts`, `src/cli/commands/launch/launch.ts`
- `package.json` (`engines.node` only), `README.md`, `docs/install.md`, `docs/commands.md`, `docs/configuration.md`
- Tests: `src/selftest/cli.test.ts`, `src/selftest/config.test.ts`, `src/selftest/repair.test.ts`

### Q1.1 `sandbox cleanup` has no `--service` and no `--yes` (bug)

- Today: `src/app/features/sandbox/sandbox.def.ts:151-167`, `cli: { name: 'cleanup', group: 'Sessions' }`. The input
  has `service`, and the run (`sandbox.run.ts:100-105`) asks a confirm whose no-terminal text says "Add --yes to answer
  yes." `node dist/bin/sandbox.js cleanup --help` shows only `-h`. `docs/commands.md:98` documents
  `sandbox cleanup [--service] [--yes]`.
- Write: `cli: { name: 'cleanup', group: 'Sessions', flags: { service: { flag: '--service' } }, yes: 'do not ask before closing them' }`.
- Check: `node dist/bin/sandbox.js cleanup --help` lists `--service` (with the schema's describe text) and `-y, --yes`.

### Q1.2 `config set / reset / list` cannot reach a project's file (missing input)

- Today: `settings.def.ts:75` (`settings.list`), `:114` (`settings.set`), `:128` (`settings.reset`) take
  `scope: ScopeSchema.default('user')` (`'user' | 'project'`), but their hints (`:77`, `:120`, `:131`) have no flag,
  and the hand-written `config` command (`src/cli/manifest.ts:543-575`) has no option. The menu and web can edit this
  folder's `.sandbox-config.json`; the command line cannot.
- Write in `settings.def.ts`, on each of the three hints: `flags: { scope: { flag: '--scope', value: 'user|project' } }`.
- Write in `manifest.ts` `config` options (after `--workspace`):
  `text('--scope', 'user|project', "(set, reset, list) your settings (user, the default) or this folder's .sandbox-config.json (project)", { when: ['set', 'reset', 'list'] })`.
  Check the `text()` helper (`manifest.ts:91`) accepts `when` as an array (`OptionSpecSchema`, line 13); if `when`
  only takes one string, use the same form the `key` argument uses (line 558).
- The value is checked by zod (`ScopeSchema`): `--scope foo` must fail with the schema's message. Do not add a second
  check.
- Example to add to the `config` examples: `'sandbox config set sandbox.headless true --scope project'`.
- Docs: `docs/commands.md:228-229` rows become `sandbox config get|set|reset <setting> [value] [--scope project]` and
  `sandbox config list [--scope project] [--json]`, with "`--scope project` reads or changes this folder's
  `.sandbox-config.json` (it then needs your approval again, like any change to that file)." Check that last claim in
  `src/core/local-config/trust.ts` (approval is a hash of the file bytes) before writing it; if a changed file does not
  need approval again, leave the clause out.

### Q1.3 A guard: every input field of a command is reachable from the command line

- Today nothing catches Q1.1. Running a scan over `DEFINITIONS` (a scratch script did) finds these fields with no
  positional and no flag: `sandbox.cleanUp.service`, `settings.{set,reset,list}.scope`, `accounts.service.import.file`,
  `storage.show.measure`, `vpn.status.tunnel`.
- New file `src/cli/operations/input-exempt.ts`:
  ```ts
  // Input fields of a command that the command line deliberately does not take, each with why (cli.test.ts checks
  // that every other field is a positional or a flag).
  /** definition id -> field -> why the command line does not take it. */
  export const CLI_INPUT_EXEMPT: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    'accounts.service.import': { file: 'the menu and the web ask for a file; the command line takes --from' },
    'storage.show': { measure: 'the command line always measures (the default)' },
    'vpn.status': { tunnel: 'the command line always asks the running sandbox (the default)' },
  };
  ```
  Export it from `src/cli/operations/index.ts`.
- Test in `cli.test.ts` (section 'manifest and parser'): for every `d` of `DEFINITIONS` (from
  `../app/features/defs.js`) with `d.cli`, take the input object's keys (use the same helper `src/cli/operations/spec.ts`
  uses to read fields, `inputField`, or the zod object's `.shape`), and assert
  `keys.filter(k => !(d.cli.positional ?? []).includes(k) && !(k in (d.cli.flags ?? {})) && !(CLI_INPUT_EXEMPT[d.id]?.[k]))`
  is `[]` for all of them (one `t.equal` over the joined list `id.field`, expected `[]`, message
  "every command input is a positional, a flag or exempt with a reason"). Also assert every `CLI_INPUT_EXEMPT` entry
  names a real definition and field (no stale exemptions).

### Q1.4 `doctor` exits 0 when it finds problems (03.26)

- Today: `src/cli/commands/repair/run.ts:25-48` `runDoctor` always `return 0` (also with `--json`); `runRepair`
  (`:52-75`) returns `report.summary.needsYou ? 1 : 0`.
- Write a pure exported helper in `run.ts`: `export function healthExitCode(summary: Summary): number { return summary.needsYou ? 1 : 0; }`
  (import `Summary` from `./types.js`); use it in both commands, for the JSON and the printed paths. The in-sandbox
  branch (`insideSandbox()`) keeps `return 0`.
- Test (`repair.test.ts`): `healthExitCode` with `needsYou: 0` is 0, with `needsYou: 2` is 1.
- Docs: `docs/commands.md:199`, append to the doctor row: "Exits 1 when something needs you (like `repair`)."

### Q1.5 Repair prints a false safety promise; doctor prints guest text raw (03.14, 03.15)

- Today: `src/cli/commands/repair/printer.ts:114` always prints "Nothing is deleted except leftovers; your settings,
  logins and projects are never removed." Repair can restore `config.json` from a backup, remove the update task,
  rewrite folder permissions. And `result()` / `fixed()` / `plan()` / `summary()` (`:81-130`) write `r.detail`,
  `r.means`, `r.fix`, `r.plan`, `r.lines`, `r.error`, `r.applied.done` as they are; some come from file and folder
  names the guest made (`checks/data.ts:138`).
- Write: delete the sentence at `:114`; in its place print nothing (each numbered line already says what changes).
- Write: a module function `const clean = (text: string): string => safeText(text);` (import `safeText` from
  `../../../core/util/index.js`) and wrap every one of those fields where it is written (not the whole `out.write`:
  `clearLive` writes `\r\x1b[2K` on purpose, which `safeText` would strip).
- Test (`repair.test.ts`): a `HealthPrinter` with a collecting `Out` and `animate=false`, `result()` of a needs-you
  result whose `detail` is `'bad\x1b]0;title\x07name'` and `lines: ['\x1b[2Jx']`: the output has no `\x1b]` and no
  `\x1b[2J`. `plan([...])` output does not contain "never removed".

### Q1.6 An uncaught background error ends a command with exit code 0 (03.17)

- Today: `src/cli/index.ts:134-147` installs `unhandledRejection` / `uncaughtException` handlers that call
  `recordUnexpected` (`src/cli/report.ts:17-41`), print "(kept running)" and never set an exit code; `main(...).then`
  then sets `process.exitCode = code` (0).
- Write in `report.ts`: a module-level `let unexpectedSeen = false;` set to `true` in `recordUnexpected`, and
  `export function sawUnexpected(): boolean { return unexpectedSeen; }`.
- Write in `index.ts` `run()`: `const KEEPS_RUNNING = new Set(['menu', '_web', '_watch']);` and the command name as
  `const first = argv.find((a) => !a.startsWith('-'))` (no arguments and no preset = the menu). In the `.then` branch:
  `process.exitCode = code === 0 && sawUnexpected() && !preset?.harness && !KEEPS_RUNNING.has(first ?? 'menu') ? 1 : code;`
  (an agent launch with attach is long-lived like the menu: it keeps its code). Same rule in the error branch is not
  needed (it is already non-zero).
- In `recordUnexpected`, the line written to the log file has `process.argv.slice(2).join(' ')` (`report.ts:24`):
  replace with only the command word, `process.argv[2] ?? 'menu'` (the full line can hold secrets, see Q1.7).
- Test (`cli.test.ts`): `recordUnexpected(new Error('x'), 'test')` makes `sawUnexpected()` true. (Do not test
  `run()`; it installs process handlers.)

### Q1.7 `history.json` keeps full command lines, agent arguments and `exec` commands (03.18)

- Today: `src/cli/index.ts:94-97,130` record `withoutConfig(typed)` (all of argv, including `exec -- curl -H
  "Authorization: ..."`, agent arguments, `account login ...`); `src/cli/history.ts:20-31` keeps 10 entries.
- Write in `history.ts`:
  ```ts
  /** Commands whose arguments can hold a secret or a private command line: never kept. */
  const NEVER_KEPT = new Set(['exec', 'account', 'vpn', 'github', 'remote', 'config']);
  /** What history keeps of a command line: nothing for NEVER_KEPT, and never what goes to the agent or the program. */
  export function historyArgv(argv: readonly string[], passthrough: readonly string[]): string[] | null
  ```
  Rules: `null` when `argv[0]` is in `NEVER_KEPT` or `HIDDEN`; otherwise drop the last `passthrough.length` items
  (the agent's own arguments are always the trailing operands, `cli/args.ts:275`), then cut at the first `'--'`.
  `recordHistory(argv)` keeps its signature; callers in `index.ts` pass `historyArgv(withoutConfig(typed), options.passthrough)`
  and skip the call on `null`. For `repair` (`index.ts:113`) the passthrough is `[]`.
- Existing files keep old entries; on read, drop entries whose `argv[0]` is in `NEVER_KEPT` (filter inside
  `readHistory`), so an old `exec ...` line is never offered again and is gone at the next write.
- Tests (`cli.test.ts`, next to the existing `recordHistory` checks): `historyArgv(['exec','--','curl','-H','x'], ['curl','-H','x'])`
  is `null`; `historyArgv(['launch','--harness','claude','--resume','abc'], ['--resume','abc'])` is
  `['launch','--harness','claude']`; `historyArgv(['status'], [])` is `['status']`.
- Docs: none (history is internal).

### Q1.8 `exec` looks hung and hides why a timed-out command failed (03.24)

- Today: `src/cli/commands/sessions/exec.ts:40-49` waits for `channel.exec` with no progress line;
  `printExecResult` (`:14-18`) prints `result.message` only when there was no output at all.
- Write: in `exec()`, when not `--json` and stderr is a TTY, wrap the call:
  `await working('Running ' + shorten(command.join(' '), 60) + ' in the sandbox', () => channel.exec(...))`
  (`working` is in `../../output/index.js`; check its signature `working(message, work, enabled)` at
  `src/cli/output/progress.ts:91` and that it clears its line before returning, so the command's output starts on a
  clean line). Use `shorten` from `../../output/index.js`.
- Write: in `printExecResult`, print `safeText(result.message)` to stderr whenever `!result.ok && result.message`, after
  the output (not only when the output was empty).
- Test: none possible here (needs a sandbox); say so in the report.

### Q1.9 Launch messages: a `sbx-shell` hint and 200-character sentences (03.37)

- Today: `src/cli/commands/launch/running.ts:282-293` prints one sentence with "(sbx-shell <name> opens a terminal
  there inside)" and "Start an agent in it with sandbox claude (or sandbox <agent>); stop it with sandbox stop.";
  `launch.ts:497-501` prints "Sandbox ready. Its window has a terminal in <dir>; from here: sandbox exec -- <command>,
  sandbox stop."
- Write `running.ts` (exact lines, `console.log` each):
  - `'A sandbox is already running' + (shown ? '; its window is in front now.' : '.')`
  - when `joined.spec`: `'This folder is in it as ' + joined.guestDir + '.'`
  - nothing else (no command hints).
- Write `launch.ts`: `'Sandbox ready. Its window has a terminal in ' + config.guestWorkspace + '.'`
- Check `src/selftest/` for tests matching the old text (`grep -rn "sbx-shell\|from here: sandbox exec" src/selftest`)
  and update those in suites Q1 owns; if one is in a suite Q1 does not own, report it.

### Q1.10 `table()` breaks alignment with colour and prints cells raw (03.31)

- Today: `src/cli/output/print.ts:7-19` pads with `.length` (colour codes count) and prints cells as they are; the
  launch summary prints `.sandbox-config.json` labels through it.
- Write: `tableLines` runs every cell through `safeText` (from `../../core/util/index.js`) first; the visible width of a
  cell is `stripAnsi(cell).length` (`stripAnsi` from `./colors.js`; wide characters are out of scope); column widths
  are the largest visible width; every cell but the last is followed by `' '.repeat(widths[i] + 2 - visible)`. Write
  it with plain loops; drop the `lodash` import if nothing else in the file uses it.
- Test (`cli.test.ts`): `tableLines([[c.red('ab'), 'x'], ['abcd', 'y']])` gives two lines whose `stripAnsi` forms have
  `x` and `y` at the same column; a cell `'a\x1b]0;t\x07b'` comes out without `\x1b]`.

### Q1.11 Settings import hides long values and treats a protection change like any other (02.3)

- Today: `src/app/features/settings/settings-share.ts:159-163` `show()` cuts every value to 60 characters, so a long
  command or host list is shown by its start only; `settings.run.ts:198-225` asks one yes for all changes, and
  `--yes` skips even that. The repo's rule for project files ("may only tighten protections", `NEVER_LOOSER`) is not
  applied to an imported file.
- Write in `settings-share.ts`:
  - `show()`: no cut. `JSON.stringify(value)`; when longer than 500 characters, the first 497 then `'...' + ' (' + text.length + ' characters)'`.
  - `export function loosening(plan: ImportPlan, current: Config): DiffLine[]`: the lines of `plan.lines` whose key
    (joined with `.`) is one of `loosenedRequests(current, overrides).map(r => r.key)`, where `overrides` is an object
    built from `plan.changes` with `_.set({}, c.key, c.value)` for each change. Also count as loosening any changed key
    that starts with `sharing.` or `web.remote.` (they let other people in). Import `loosenedRequests` from
    `../../../core/local-config/index.js` (check it is exported there; it is defined in `overrides.ts:115`). Check the
    `Overrides` type it takes accepts the built object; if not, cast with a one-line comment why it is safe (only
    `_.has` / `_.get` read it).
- Write in `settings.run.ts` `importConfigRun` (this replaces the `diffText` loop and the confirm at `:212-220`):
  - `const risky = loosening(plan, freshConfig(ctx))` (compute it before logging anything); log the other lines with
    the existing "This would change ..." heading, counting only them.
  - The existing confirm stays for the other changes, with the title `'Change ' + plural(n - risky.length, 'setting') + ' like this?'`
    (`plural` from `../../kernel/index.js`); skip this confirm when `n - risky.length === 0`. List the risky lines
    only in the second group below (not in the first `diffText` listing).
  - Then, when `risky.length`: `io.log('These loosen a protection you have on:', 'warn')`, each risky line through
    `diffText` and `safeText`, and a second confirm `{ title: 'Also change ' + plural(risky.length, 'protection') + '?', yes: 'Loosen', danger: true, skipWithYes: true, noTerminal: { message: 'Protections were not changed.', fix: 'Run the import in a terminal to answer.' } }`.
    `skipWithYes` makes `--yes` answer no without asking (`src/app/kernel/io.ts:31`).
  - Apply only what was accepted: build a filtered `ImportPlan` (`changes` and `lines` without the declined group)
    and pass it to `applyImport`. If nothing was accepted, `cancelled('Nothing was changed.')`.
  - The result message stays; when risky ones were skipped add `' Protections not changed: ' + keys.join(', ') + '.'`.
- Tests (`config.test.ts`, near the existing `planImport` checks): a plan from `{"readOnly": false}` over a config with
  `readOnly: true` has one `loosening` line; `{"sandbox": {"memoryMb": 4096}}` has none; `diffText` of a 2,000-char
  string value contains `(2002 characters)` (JSON quotes count) and is under 560 characters. A run test with `fakeIO`
  (`src/app/kernel/io.ts:189`): answers `[true, false]` on a file that changes `sandbox.memoryMb` and `readOnly`
  applies only `sandbox.memoryMb` (use a temp config file; see how the existing import tests build their context).
- Docs: `docs/configuration.md:19`, the sentence becomes: "`sandbox config import team.json` shows each change
  (`sandbox.memoryMb: 8192 -> 4096`) and asks; a change that loosens one of your protections (the ones a project file
  may only tighten, other users' access) is listed apart and asked about on its own, and `--yes` never makes it."

### Q1.12 The `account` help lists sign-ins that do not exist (Q4 removes them)

- Today: `src/cli/manifest.ts:325` hard-codes "epic, steam, unity, cfx, keystore, play, expo, appstore, perplexity,
  comet or perplexityapp"; `src/app/features/accounts/services.def.ts:12-13` has the same list as `SERVICE_NAMES_TEXT`.
- Write: `description: 'account name, or the service (status, import, login, logout): ' + SERVICE_NAMES_TEXT`, imported
  from `../app/features/accounts/services.def.js` (direct file import: `manifest.ts` must stay free of Node-heavy code;
  `services.def.ts` is a pure `*.def.ts`). Q4 then changes only `SERVICE_NAMES_TEXT`.

### Q1.13 Docs and `engines` say Node 20; Node 22.0.0 is what is tested (15.2)

- Today: `package.json:10-11` `"node": ">=20"`, `README.md:34` "With Node.js 20+", `docs/install.md:163` "needs Node.js
  20+". CLAUDE.md: host Node may be 22.0.0 (CI builds on the official 22.0.0 zip).
- Write: `"node": ">=22"`, "Node.js 22+" in both docs. Touch nothing else in `package.json`.
- Also fix `docs/configuration.md:393` now (the stubs are already hidden from Accounts today, so the line is wrong
  today): "Service sign-ins (Epic, Steam, Unity, a FiveM server key, Perplexity) are in Accounts too:".

### Q1 acceptance

- `node dist/bin/sandbox.js cleanup --help` shows `--service` and `-y, --yes`.
- `node dist/bin/sandbox.js config --help` shows `--scope <user|project>`; `config list --scope project --json` runs
  and prints this folder's settings; `config set x y --scope foo` fails with the schema's message.
- `node dist/bin/sandbox.js doctor; echo $?` inside this sandbox prints 0 (in-sandbox branch); the unit test covers
  the PC branch.
- `node dist/bin/sandbox.js account --help` reads the same as before (until Q4 changes the list).
- `npm test -- cli,config,repair,app,layout` passes.

**Pitfalls.** `settings.def.ts` is imported by the web bundle (pure, no Node built-ins): only add hint fields. The
`app` suite checks every operation reaches every surface; a new flag changes nothing there. `manifest.ts` is parsed by
zod at load (`COMMANDS`): a typo in an option spec fails every command, so run `--help` after each edit.

---

## Q2 - `qol/menu-keys`: the menu keeps your terminal, edits and keys

**Goal.** Whatever happens (a crash, a closed tab, a paste, a small window, Ctrl+C), the menu restores the terminal,
asks before throwing edits away, never runs a dangerous action by a stray key, and shows the whole error.

**Files Q2 owns (edit only these):**
- `src/cli/tui/**` (all of it: `terminal.ts`, `frame.ts`, `app.ts`, `screen.ts`, `text.ts`, `dialogs/*`, `list/*`,
  `index.ts`)
- `src/cli/menu/menu.ts`, `src/cli/menu/io-menu.ts`, `src/cli/menu/shell.ts`, `src/cli/menu/pages/list-page.ts`
- `src/cli/commands/maintenance/logs.ts`, `src/cli/services/logs-service.ts`
- Tests: `src/selftest/menu.test.ts` only (put `tui` tests there too; `cli.test.ts` belongs to Q1)

### Q2.1 The terminal is not restored when the process ends badly (04.6)

- Today: `src/cli/tui/terminal.ts:78-101` restores the screen only in `stop()`. Closing the window, `taskkill`, or a
  throw outside the show loop leaves the alternate screen, a hidden cursor and raw mode.
- Write in `Terminal`:
  - `private readonly onExit = (): void => this.restoreNow();` and `private restoreNow(): void` that writes
    `'\x1b[0m\x1b[?25h\x1b[?2004l\x1b[?1049l'` with `fs.writeSync(1, ...)` (stdout writes are async on Windows and an
    `exit` handler cannot wait; import `node:fs`), then `if (this.stdin.isTTY) this.stdin.setRawMode(false)`, all
    inside `try { } catch { /* the terminal is already gone */ }`.
  - `private readonly onSignal = (): void => { this.restoreNow(); process.exit(130); };`
  - `start()`: `process.once('exit', this.onExit)` and `process.on(sig, this.onSignal)` for `'SIGHUP'`, `'SIGBREAK'`,
    `'SIGTERM'` (Windows sends SIGHUP when the console closes and SIGBREAK on Ctrl+Break; SIGTERM is harmless).
  - `stop()`: remove all four listeners (`process.off`).
  - Only the stdout the Terminal was built with is a real fd 1 in the menu; when `this.stdout !== process.stdout`
    (tests), `restoreNow` writes with `this.stdout.write` instead of `fs.writeSync`.
- Test (`menu.test.ts`): a `Terminal` over fake streams (see how `menu.test.ts` builds one today; search `new Terminal(`):
  after `start()`, `process.listenerCount('SIGHUP')` grew by one; after `stop()` it is back.

### Q2.2 Bracketed paste: a multi-line paste submits dialogs and leaks keys (04.13)

- Today: `terminal.ts:137-155` passes each pasted character as a key; `start()` never turns on bracketed paste, so
  `paste-start`/`paste-end` (handled at `:139`) never arrive; a newline in a paste is Enter, and the rest of the paste
  becomes shortcuts on the next screen (`d`, `x`, `y`, digits).
- Write:
  - `Key` gets `pasted?: string` (the whole pasted text). Doc comment: "Text pasted in one go (bracketed paste): only
    text fields use it; `text` is empty so no screen reads it as shortcuts."
  - `start()` writes `'\x1b[?2004h'` with the other start codes; `stop()` writes `'\x1b[?2004l'`.
  - `push()`: a `private pasting: string[] | null = null`. On `key.name === 'paste-start'` set `[]` and return. While
    `pasting` is not null: on `paste-end`, deliver one event `{ name: 'paste', text: '', ctrl: false, meta: false,
    shift: false, pasted: pasting.join('') }` (to `waiting` or the queue, as any key) and set `pasting = null`;
    otherwise append `str ?? ''` (for `return`/`enter` append `'\n'`) and return. Cap the buffer at 64 KiB (drop the
    rest; a paste is never a reason to grow memory without a limit).
  - `TextScreen.handle` (`dialogs/text-screen.ts:86-132`): `if (key.pasted !== undefined)` insert it exactly like
    typed text (reuse the existing filter at `:124-130`: it already strips `\r\n` and the marker codes); never submit.
  - `PathPickerScreen` (`dialogs/path-picker.ts`, its text input near `:399-431`): the same, for the path field.
  - Every other screen ignores a key named `'paste'` (nothing to write: no handler matches it; check `ListScreen`'s
    search does not read `key.text` from it - it is `''`).
- Tests (`menu.test.ts`): push `paste-start`, `'a'`, `return`, `'b'`, `paste-end` through a fake stdin (or call the
  key handler the way existing tests do): one key arrives with `pasted === 'a\nb'` and `text === ''`. A `TextScreen`
  given that key has value `'ab'` and does not finish.

### Q2.3 Small windows corrupt the screen (04.7); piped stdout gets escape codes (04.24)

- Today: `terminal.ts:62-67` clamps `width` to at least 40 and `height` to at least 12 even when the window is smaller,
  so rows wrap and overwrite; `interactive` (`:69-71`) checks only stdin.
- Write:
  - `get tooSmall(): boolean { return (this.stdout.columns ?? 80) < 40 || (this.stdout.rows ?? 30) < 12; }`
  - `render(lines)`: when `tooSmall`, draw exactly one row instead: `'\x1b[H\x1b[2J' + Text.fit('Window too small for the menu (needs 40 x 12).', Math.max(1, (this.stdout.columns ?? 80) - 1))`
    and set `this.frame = []` (so the next normal render repaints everything). Keys keep working.
  - `interactive`: `Boolean(this.stdin.isTTY && this.stdout.isTTY)`. The message at `menu/menu.ts:140-142` stays.
- Test (`menu.test.ts`): a fake stdout with `columns: 30, rows: 10`: `render([...])` writes the "too small" line and
  nothing from the lines given.

### Q2.4 Danger confirmations start on Yes and take type-ahead (04.28); LF Enter does nothing (04.36)

- Today: `dialogs/confirm-screen.ts:19-22` `this.yes = o.initial ?? true` also for `danger`; keys typed before the
  dialog opened (`terminal.queue`) answer it. `App.ask` (`tui/app.ts:103-116`) already starts danger on Cancel.
  A terminal that sends LF for Enter gets `key.name === 'enter'`, which no screen handles.
- Write: `this.yes = o.initial ?? !o.danger;`. `Terminal.drainKeys(): void { this.queue = []; }`; `App.confirm(o)`
  and `App.ask(..., danger=true)` call `this.terminal.drainKeys()` before `show` when `o.danger` / `danger`.
  In `Terminal.push`, normalise: `name: key?.name === 'enter' ? 'return' : (key?.name ?? '')` (outside a paste).
- Tests (`menu.test.ts`): `new ConfirmScreen({ path: [], question: 'q', danger: true }).handle({ name: 'return', ... })`
  is `{ done: false }`; without `danger` it is `{ done: true }`.

### Q2.5 Ctrl+C throws away unsaved Settings and Apps changes (04.5); Ctrl+C in an operation's question (04.21)

- Today: `Esc` with unsaved changes opens "Unsaved changes" (`menu/shell.ts:258-280`), but Ctrl+C rejects the key read
  in `App.show` (`tui/app.ts:58-96`), which leaves the menu with 130 (`menu/menu.ts:158-160`) and the `Draft` is lost.
  In `io-menu.ts:212-219` a Ctrl+C inside a question becomes a red "✘ Ctrl+C" notice (it is not a `UserError`), and
  the menu stays.
- Write:
  - `tui/screen.ts`: `Screen<T>` gets an optional `interrupt?(): Step<T> | Promise<Step<T>>;` with the comment "Ctrl+C
    while this screen is shown: undefined keeps it open, `{ done }` ends it, a throw leaves (the default when absent)."
  - `App.show`: wrap `const step = await screen.handle(await this.terminal.key());` in `try`; in `catch (e)`: if `e` is
    not an `ExitRequested` (check `e instanceof ExitRequested || (e instanceof Error && e.name === 'ExitPromptError')`)
    or `!screen.interrupt`, rethrow; else `const step = await screen.interrupt(); if (step) return step.done; continue;`.
    A Ctrl+C inside `interrupt()` itself propagates (it is outside the `try`), which is the "second Ctrl+C leaves".
  - `Shell` (`menu/shell.ts`): `interrupt(): Promise<Step<ShellExit>> | Step<ShellExit>` -> when `this.draft.count() === 0`
    `throw new ExitRequested()`; otherwise `return this.leave()` (the existing dialog; its "Cancel" keeps the menu).
  - `io-menu.ts` `run()` catch: first line `if (e instanceof ExitRequested || (e instanceof Error && e.name === 'ExitPromptError')) throw e;`
    (as `list-page.ts:245` does). Import `ExitRequested` from `../tui/index.js`.
- Tests (`menu.test.ts`): a screen with `interrupt` returning `{ done: 'kept' }`, shown by an `App` over a fake terminal
  that delivers Ctrl+C: `show` resolves `'kept'`. A screen without `interrupt`: `show` rejects with `ExitRequested`.

### Q2.6 An error notice and its fix are one line and get cut (04.14)

- Today: `menu/io-menu.ts:212-218` returns `problem.message + '  ' + problem.fix` as one notice; `Frame.render`
  (`tui/frame.ts:57`) truncates the notice to one row, so the fix (the part that says what to do) is cut first.
- Write in `io-menu.ts` (both the `user`/`invalid` branch and the `bug` branch): build the plain text
  `problem.message + (problem.fix ? '  ' + problem.fix : '')`; when `Text.width(that) > this.app.terminal.width - 3`,
  first show `await this.app.message({ path: [...where], title: problem.message, lines: problem.fix ? ['Fix: ' + problem.fix] : [], tone: 'error' })`
  and then return the short notice `Theme.error(Theme.glyph.cross + ' ' + problem.message)` (truncated by the frame as
  today). When it fits, return today's notice. `offerFix` (`:180-187`) is unchanged and still comes first.
- `MessageScreen` (`dialogs/message-screen.ts:25-27`) wraps only lines without colour codes; the lines given here are
  plain, so they wrap. Do not change the wrapping rule.
- Test (`menu.test.ts`): `MessageScreen` render of a 300-character plain line at width 60 gives more than one body row.

### Q2.7 A failed load looks like "nothing here" (04.9); search dropped after an action (04.29)

- Today: `menu/pages/list-page.ts:180-188` `loadData` catches and `say()`s the error, which `ListScreen` clears on the
  next key (`tui/list/list-screen.ts:372`); the page shows its empty model ("No sessions") as if that were true.
  After an action, `handle()` (`:236-260`) rebuilds without the search text, so a filtered list comes back unfiltered.
- Write:
  - `tui/list/list-types.ts` `ListOptions`: `stickyNotice?: string` ("Shown whenever no other notice is: a problem
    that lasts, like a page that could not load."). `ListScreen.render` returns `notice: this.notice ?? this.o.stickyNotice`.
  - `ListPage`: `private loadError: string | undefined`. In `loadData`: on success `this.loadError = undefined`; on
    failure `this.loadError = Theme.error(Theme.glyph.cross + ' Could not load this page: ' + errMsg(e) + ' (open it again to retry)')`
    and drop the `say()` call. `rebuild()` passes `stickyNotice: this.loadError` to `build`.
    Check every subclass's `build` forwards unknown `ListOptions` fields (they call `this.options()`; if `build` builds
    `ListOptions` by hand, add the field where it is assembled in `list-page.ts`, not in each page).
  - `handle()`: `this.rebuild(outcome.focus ?? here, outcome.notice)` also keeps the search: before rebuilding, set
    `this.pendingQuery ??= this.list?.searchText || undefined` (the field `rebuildLate` already uses at `:198`), and
    make sure `rebuild` passes `startQuery: this.pendingQuery` then clears it (check how `pendingQuery` reaches
    `startQuery` today and reuse that path).
- Tests (`menu.test.ts`): a `ListScreen` with `stickyNotice: 'x'` and no notice renders notice `'x'`; after a key it
  still renders `'x'`.

### Q2.8 Running a command from the menu wipes your scrollback (04.23); `pressAnyKey` without a terminal (04.37)

- Today: `menu/menu.ts:171,186` write `'\x1b[2J\x1b[3J\x1b[H'` (3J erases the scrollback of the normal screen, which
  held everything from before `sandbox`); `pressAnyKey` (`:215-229`) calls `setRawMode` with no TTY check and never
  settles if stdin ends.
- Write: both writes become `'\n'` + the same muted header line (no clear at all: the alternate screen already hid the
  menu). `pressAnyKey`: `if (!stdin.isTTY) { process.stdout.write('\n'); return resolve(); }`; add `stdin.once('end', ...)`
  that resolves, and remove both listeners when either fires.

### Q2.9 `logs --follow` dies with Ctrl+C in the menu, never notices a new log, leaks a handle (04.4, 03.23, 04.33)

- Today: `src/cli/commands/maintenance/logs.ts:26-33` loops for ever on the file it first found; run from the menu
  (key `f`), Ctrl+C raises SIGINT with no handler and ends the whole program. `src/cli/services/logs-service.ts:77-86`
  opens the file and leaks the handle if `readSync` throws, and once the file shrinks (`size < from`) it returns `null`
  for ever.
- Write `logs-service.ts` `read()`: `try { ... } finally { fs.closeSync(fd) }`; when `from > size` (the log was cut or
  replaced) read from 0 (`start = 0`, not the "last part" rule that `from === 0` means).
- Write `logs.ts` follow loop:
  - Before the loop: `let stop = false; const onInt = (): void => { stop = true; }; process.on('SIGINT', onInt);` and a
    `try { ... } finally { process.off('SIGINT', onInt); }` around it. The sleep becomes a 1 s wait that ends early
    when `stop` is set (a small loop of 100 ms `sleep`s is fine). After the loop print `'\n(stopped following)'` to
    stderr and return 0.
  - Every 5th tick, `readQuery(listLogs, ctx)`; when its newest file (`files[0].name`) is not `tail.name`, print
    `'\n== ' + files[0].path + ' ==\n'` and continue from 0 on that file.
  - A thrown `readQuery` (the file was deleted by `data clean logs`) is caught: print `'(the log is gone; waiting for a new one)'`
    once to stderr and keep looping (reset `tail.next` to 0).
  - Change the "(following; Ctrl+C to stop)" line only if it is still true (it is).
- Test (`menu.test.ts`): `LogsService.read` on a temp file of 100 bytes with `from: 200` returns the whole file. (Build
  a minimal context the way the existing `LogsService` callers in tests do; if none exists, test a small exported pure
  helper `readStart(size, from, firstBytes): number` that you add to `logs-service.ts` and use in `read()`.)

### Q2 acceptance

- Run the menu (`node dist/bin/sandbox.js`) in Windows Terminal: paste two lines into a text field (Settings > any
  text setting): one line appears, the dialog stays. Shrink the window under 40 columns: the one-line message shows;
  widen it: the menu is back. Change a setting, press Ctrl+C: the Unsaved changes dialog opens; Ctrl+C again leaves.
  Close the terminal tab while the menu runs and open a new one: nothing to check there, but `taskkill /pid` of a
  menu from another tab leaves that tab usable (cursor visible).
- Maintenance > Logs > follow (`f`), Ctrl+C: back to "Press any key for the menu".
- `npm test -- menu,cli,app` passes (`cli` is Q1's suite but it imports `tui`: it must still pass unchanged).

**Pitfalls.** `cli.test.ts` already tests `Frame`, `ListScreen` and `TextScreen` (`cli.test.ts:18`): do not break
their expectations; add your tests in `menu.test.ts`. `menu-perf.test.ts` times redraws: keep `render` allocation-free
on the normal path. `ExitRequested.name` is `'ExitPromptError'` on purpose (`terminal.ts:18-23`): check by both class
and name. Do not change `ESCAPE_TIMEOUT_MS`.

---

## Q3 - `qol/core-correct`: the shared core checks and tells the truth

**Goal.** Answers from any surface are checked against what was offered, agent names cannot collide with JavaScript's
own names, a declined question is "cancelled" everywhere, and the update, web, health and data texts say what really
happens.

**Files Q3 owns (edit only these):**
- `src/app/kernel/io.ts`, `src/app/kernel/schema-node.ts`, `src/app/kernel/fields.ts`
- `src/app/features/agents/agent-entry.ts`, `agents.run.ts`, `env.run.ts`
- `src/app/features/access/access.run.ts`
- `src/app/features/updates/updates.run.ts`, `updates.def.ts`
- `src/app/features/web/web.def.ts`
- `src/app/features/health/health.def.ts`, `health.run.ts`
- `src/app/features/data/data.run.ts`
- `src/cli/services/update-service.ts`
- Tests: `src/selftest/app.test.ts`, `src/selftest/health.test.ts`, `src/selftest/update-service.test.ts`

### Q3.1 Answers are not checked against the choices offered (01.6)

- Today: `src/app/kernel/io.ts:165-176` `ioFromAsker` returns whatever the asker returns. The web sends answers over
  RPC (checked only for type by `ANSWER_SCHEMAS`, `:120-127`), so a `choose` answer that was never offered, or a
  checklist with extra values, reaches the run.
- Write in `ioFromAsker`:
  - `choose: async (q) => { const a = await asker({ ...q, kind: 'choose' }); if (a !== undefined && !q.choices.some((c) => c.value === a)) fail('That answer is not one of the choices.'); return a; }`
  - `checklist`: the same for every value of the array (`'That answer has a value that is not one of the choices.'`).
  - Import `fail` from `../../core/util/errors.js` (the kernel may import `core/util/errors`; check the existing
    imports in `errors.ts:5` for the exact path).
  - The typed confirmation (`typed`) cannot be checked here (the answer is a boolean): add one line to the
    `ConfirmQuestionSchema.typed` comment: "Each surface checks the typed word itself; the answer is only yes or no."
- Tests (`app.test.ts`): `fakeIO(['nope']).io.choose({ title: 't', choices: [{ value: 'a', label: 'A' }] })` rejects with
  that message; `fakeIO(['a'])` resolves `'a'`; `fakeIO([undefined])` resolves `undefined`; checklist `['a','z']`
  rejects.

### Q3.2 Agent names like `constructor` pass and then break (01.12)

- Today: `agents/agent-entry.ts:60` (`!(n in DEFAULTS.harnesses)`), `agents.run.ts:189` and `:201`, `env.run.ts:29`
  use `in`, which walks the prototype: `'constructor' in {}` is true. `RESERVED` (`agent-entry.ts:11`) lacks those
  names.
- Write: replace each `x in obj` above with `Object.hasOwn(obj, x)` (Node 22 has it; `tsconfig` lib must include
  `es2022`: check, and if it does not, use `Object.prototype.hasOwnProperty.call(obj, x)`). Search the three files for
  any other ` in ` on `harnesses` and change those too.
- Write: `agentNameProblem` refuses `Object.getOwnPropertyNames(Object.prototype)` names (case-insensitive) with the
  same message as `RESERVED` ("<name> is taken by the sandbox; choose another name."). Do it with a module constant
  `const PROTOTYPE_NAMES = new Set(Object.getOwnPropertyNames(Object.prototype).map((n) => n.toLowerCase()));`. Note
  `NameSchema` already refuses `__proto__`? Check; the set covers it either way.
- Tests (`app.test.ts`, next to the existing `agentNameProblem` checks): `agentNameProblem('constructor', [])` and
  `('toString', [])` are strings; `addedAgents(['constructor'])` is `['constructor']`.

### Q3.3 Declining in Access succeeds instead of "cancelled" (01.14)

- Today: `access/access.run.ts:109` (`revokeAllAccessRun`) and `:142` (`lanOffRun`) `return { message: 'Nothing changed.' }`
  on a "no": the CLI exits 0, the web shows a green toast. Every other feature uses `cancelled()`.
- Write: `if (!ok) cancelled();` in both (import `cancelled` from `../../kernel/index.js`; check the output schema
  still type-checks: the early return is gone).
- Test (`app.test.ts`): if a test of these runs exists (search `revokeAllAccess`), assert it rejects with `Cancelled`
  on a `false` answer; otherwise add one only if the run can be called without a real access store (it calls
  `requireOnPc('web')` first, which fails inside a sandbox: then skip the test and say so in the report).

### Q3.4 Update texts contradict each other; the web can never show the newest version (02.6, 02.7)

- The truth (checked): `src/host/update/decision.ts:33-36` installs while a sandbox runs ("each version has its own
  folder ... old versions are only removed when no sandbox runs"); `updater.ts:330-334` keeps old versions while one
  runs.
- Today, wrong: `updates.run.ts:2-3` header ("no install while a sandbox runs"), `:66` confirm line "Nothing is
  installed while a Windows Sandbox runs.", `update-service.ts` comment on `run()` "(never while a sandbox runs)".
- Write: header line 2-3 "The installer's own safety (rollback on failure; old versions kept while a sandbox runs)
  stays in host/update."; the confirm line becomes "A running sandbox keeps the version it started with until it
  restarts."; the `run()` comment "Installs the newest version if there is one (a running sandbox keeps its version).
  null: another update is running." `updates.run.ts:127` ("Waiting for no sandbox to run") is about agent updates:
  leave it.
- Today, missing: the shared view builds `updatesPage(status, null)` (`updates.def.ts:250`), so the web shows "Newest
  version: not looked yet" and "Check now" for ever; only the menu passes a version it remembers
  (`menu/pages/maintenance-page.ts:147`).
- Write:
  - `update-service.ts`: a user-level file `path.join(this.options.userDir ?? userDir(), 'update-check.json')` with
    `z.object({ version: z.string(), at: z.string() })` read and written with `JsonFile` (`src/shared/io`). Use the
    same `userDir` the "already told you" marker uses (`SeenSchema`, `:71`; find where its file is placed and put this
    one beside it). `check()`: when `available && latest`, write `{ version: latest.version, at: now }`; otherwise
    remove the file if it exists (`fs.rmSync(file, { force: true })`). Change the `check()` doc comment to "Asks the
    source what is newest and remembers a newer version for the Updates page (nothing else changes)."
  - `UpdateService.lastFound(): string | null`: the remembered version when it is still newer than the installed one
    (`compareVersions(found, current) > 0`, `compareVersions` is already imported), else null.
  - `updates.def.ts` `UpdatesStatusSchema`: add `latest: z.string().nullable().describe('A newer version the last check found')`.
    `updatesPage(s, latest)`: use `latest ?? s.latest` where it reads `latest` (`:145-151`). The view stays
    `updatesPage(status, null)`.
  - `updates.run.ts` `updatesStatusRun` (`:138`): fill `latest: service.lastFound()` (null for an npm install or when
    the status could not be read). Find every place that builds an `UpdatesStatus` (search `UpdatesStatusSchema` and
    `npmCommand:` under `src/app` and `src/cli`; the menu's maintenance page may build one): every one needs the new
    field; if one is in a file Q3 does not own, make the field `.default(null)` instead of required, and report it.
- Tests (`update-service.test.ts`, which already builds `UpdateService` with fakes): with a fake source returning a newer
  release and a temp `userDir`, `check()` then `lastFound()` gives that version; with the same version as installed,
  `lastFound()` is null and the file is gone. (`app.test.ts`): `updatesPage({...status, latest: '9.9.9'}, null)` has
  an action labelled `Install 9.9.9`.

### Q3.5 The Web page says "Loopback only" while LAN mode is on (02.17)

- Today: `web/web.def.ts:119` always notes "Loopback only, behind a token. Open signs you in." even when the `lan` row
  (`:100-115`) says "On your network".
- Write: `notes: [{ text: o.lanAddress ? 'This PC and paired devices on your network, behind a token. Open signs you in.' : 'This PC only, behind a token. Open signs you in.', tone: 'muted' as const }]`.
- Test (`app.test.ts`): the web page built with and without `lanAddress` has the two notes.

### Q3.6 `health.check` says it changes nothing; repair keeps an old setup result (02.18)

- Today: `health/health.def.ts:164` summary "(changes nothing)" while every check saves `health/last.json`;
  `health.run.ts:234` repair passes `setup: previous?.setup ?? null`, so after a repair the page shows the setup block
  of an older check (or none).
- Write: summary `'check this PC, the install, your settings and the sandbox (only saves this report)'`; repair passes
  `setup: setupOf(ctx)` like the check does (`:223`), and the `previous` variable goes if nothing else uses it.
- Test (`health.test.ts`): if the suite runs `repairHealthRun` with fakes, assert the saved `setup` is fresh; otherwise
  only the text (the `app` suite's surface checks still pass).

### Q3.7 `data clean` says "do(es) not exist" and loses what it did remove (01.22)

- Today: `data/data.run.ts:92` "... do(es) not exist."; `:114-118` a partial failure throws "Could not remove
  everything: ..." and the bytes already freed are never said.
- Write: `:92` -> `'Nothing to remove: ' + names + (plan.targets.length === 1 ? ' does not exist.' : ' do not exist.')`.
  On failure: `fail('Could not remove ' + outcome.failed.join('; ') + '.', 'Freed ' + humanBytes(outcome.freedBytes) + ' of the rest. Close programs using those folders and run the same command again.')`.
- Test (`app.test.ts`): only if a `cleanData` run test exists; otherwise none (it deletes real folders).

### Q3.8 New list or map entries start at -Infinity (01.16)

- Today: `kernel/schema-node.ts:79-84` `min`/`max` return zod's raw bounds (`-Infinity`, `±MAX_SAFE_INTEGER` when none);
  `initial()` (`:203`) uses `this.min ?? 0`, so a new number entry starts at `-Infinity` (JSON `null`, then invalid)
  or -9007199254740991. `fields.ts:122` has the right test (`isLimit`) but only `fieldOf` uses it.
- Write: move `isLimit` into `schema-node.ts` (exported, same body and comment) and make the getters
  `get min(): number | undefined { const v = this.inner.minValue ?? undefined; return isLimit(v) ? v : undefined; }`
  (same for `max`). `fields.ts` imports `isLimit` from `./schema-node.js` and keeps its two uses (now redundant but
  harmless; remove them if the tests still pass, which is cleaner).
- Test (`app.test.ts`): `new SchemaNode(z.number()).initial()` is `0`; `new SchemaNode(z.number().int().min(5)).initial()`
  is `5`; `new SchemaNode(z.number()).min` is `undefined`. (Check how tests build a `SchemaNode`: `cli.test.ts:17`
  imports it from `../app/kernel/index.js`.)

### Q3 acceptance

- `npm test -- app,health,update-service,menu,cli,layout` passes (menu and cli render these views).
- `node dist/bin/sandbox.js update --check` (managed or npm install: whatever this sandbox has) still prints one line.
- Read the Updates page in the menu (Maintenance > Updates) and the Web page (Maintenance > Web UI): texts as above.

**Pitfalls.** `*.def.ts` files are imported by the web bundle: no Node built-ins, no lodash (`updates.def.ts`,
`web.def.ts`, `health.def.ts` stay pure). `src/app` importing `src/cli/services` is an existing debt (audit 6.1), not
yours to fix; do not add new imports from `src/cli` into `src/app`. The `app` suite fails if a definition's output
changes without the surfaces following: run it after Q3.4.

---

## Q4 - `qol/no-stubs`: no stub features

**Goal.** The owner's answer 10.9: "There should not be stub features." Remove Android SDK, Flutter, React Native and
the keystore / Google Play / Expo / App Store Connect sign-ins (they never worked), keep old settings files loading,
and delete the readiness gate.

**The spec is `docs/design/no-stubs.md`: do WP1 (section 4), then WP5, with section 3 ("Removed settings keep loading")
as part of WP1.** Follow it literally, with the changes below (they replace the matching parts of no-stubs.md).

**Outside the usual roots, on purpose.** This package must delete and edit guest and host files the other planner's
packages may also touch: `src/guest/toolchains/plan.ts`, `src/guest/toolchains/mobile/*`,
`src/guest/toolchains/native/vs-request.ts`, `src/guest/devtools/{android,devtool,registry}.ts`,
`src/guest/accounts/{adapter,adapters}.ts` and `kinds/{keystore,play,expo,appstore}.ts`, `src/guest/boot/boot.ts`
(comment only), `src/guest/entries/tool.ts` (comment only), `src/host/accounts/**`, `src/host/launch/hints/{index,android,mobile}.ts`.
**Coordinator: no other package of this round may edit these files**; if the performance planner's packages need
`plan.ts` or `boot.ts`, merge Q4 first and rebase them (Q4's edits there are deletions of whole step blocks and one
comment line).

**Files Q4 owns:** everything no-stubs.md WP1 and WP5 name, plus `src/core/config/retired.ts` (new),
`src/core/config/loader.ts`, `src/core/local-config/overrides.ts` (or `file.ts`, wherever the `.sandbox-config.json`
object is parsed), `src/host/migrate/registry.ts`, `src/host/migrate/migrations/retired-settings.ts` (new),
`src/app/features/accounts/services.def.ts` and `services.run.ts`, `src/app/features/settings/categories.def.ts` and
`settings-rows.ts`, `src/shared/readiness.ts` (delete), `src/guest/toolchains/not-yet.ts` (delete),
`docs/README.md`, `docs/toolchains.md`, `docs/accounts.md`, `docs/security.md`, `docs/unity.md`, `docs/android.md`
and `docs/mobile.md` (delete), `docs/design/gamedev-platforms.md`, `docs/design/work-plan-2026-11.md`,
`docs/design/no-stubs.md` (status line), and the test files: `src/selftest/index.ts`, `android.test.ts` and
`mobile.test.ts` (delete), `agents-web.test.ts`, `fivem.test.ts`, `menu-coverage.test.ts`, `menu-screens.ts`,
`pc-installs.test.ts`, `persisted-installs.test.ts`, `service-accounts.test.ts`, `support/unity-sample.ts`,
`toolchains.test.ts`, `unity.test.ts`, `migrate.test.ts`, `layout.test.ts`.
Not yours: `docs/configuration.md` and `src/cli/manifest.ts` (Q1 fixes their lines, see Q4.6), `config.test.ts` (Q1).

### Q4.1 Where removed settings are dropped: one place (replaces no-stubs.md section 3, step 2 and 3)

- `src/core/config/retired.ts` exactly as no-stubs.md section 3.1 says (`RETIRED_SETTINGS`, `dropRetired`). The
  list: `toolchains.android`, `toolchains.flutter`, `toolchains.reactNative`, `accounts.keystore`, `accounts.play`,
  `accounts.expo`, `accounts.appstore`.
- Call `dropRetired` **inside `mergeConfig`** (`src/core/config/loader.ts:62`): `mergeConfig(base, extra)` merges
  `dropRetired(extra)`. Every settings file read goes through it (checked: `loader.ts:44` machine config, `:95` user
  file, `settings/settings-file.ts:42` `config set`, `settings/settings-share.ts:145` import, `repair/checks/settings.ts:23,108`),
  so none of those files needs an edit (several belong to Q1).
- The `.sandbox-config.json` parser does not use `mergeConfig`: in `src/core/local-config/overrides.ts:14`
  `LocalOverridesSchema.safeParse(dropRetired(data))`. The approval hash is taken over the file bytes
  (`trust.ts`): check that and do not hash the dropped object.
- The migration as no-stubs.md 3.4, `introducedIn: '1.36.0'`.
- Tests (all in `migrate.test.ts`, not `config.test.ts`): no-stubs.md 3.5, plus: `mergeConfig(DEFAULTS, { toolchains: { android: { enabled: true } } })`
  validates with `ConfigSchema`.

### Q4.2 Line references that moved since no-stubs.md was written

- `src/guest/toolchains/plan.ts` (145d75c): imports at `:41-42` (`setupAndroid`, `setupFlutter`; find
  `setupReactNative`), `const android` at `:64`, the comment at `:65`, steps "Android SDK" `:170-173`, `after: ['Visual
  Studio', 'Android SDK']` at `:183` (Unity), "Flutter" `:201-204`, "React Native" `:208-211`. Godot's step: check its
  `after` list for `'Android SDK'` too.
- `src/shared/readiness.ts` today lists only `toolchains: ['android', 'flutter', 'reactNative']` and the four kinds
  (Godot and Dart were removed when they shipped). After WP1 it is empty, so do WP5 in the same branch: delete it and
  every `isToolchainReady` / `isKindReady` use (`src/app/features/accounts/services.run.ts`,
  `src/app/features/settings/settings-rows.ts`, `src/core/detect/toolchains.ts:108`) and the test hacks no-stubs.md WP5
  lists.
- `ServiceRow.ready` (WP5): `web/` is off limits this round. If `web/` reads `ready`, keep the field and always set it
  to `true`, with the comment "Every kind is ready; kept for the web page, which still reads it." Search
  `web/src` for `ready` (read only) before deciding.

### Q4.3 The account names text (shared with Q1)

- `src/app/features/accounts/services.def.ts:12-13`: build `SERVICE_NAMES_TEXT` from `SERVICE_KINDS` so it cannot
  drift: `SERVICE_KINDS.slice(0, -1).join(', ') + ' or ' + SERVICE_KINDS[SERVICE_KINDS.length - 1]` (check
  `SERVICE_KINDS`' order gives "epic, steam, unity, cfx, perplexity, comet or perplexityapp"; if not, keep a literal).
  `src/cli/manifest.ts:325` is Q1's (Q1.12 makes it use this constant).

### Q4.4 Guard tests (WP5)

- In `layout.test.ts`: no file under `src/` outside `src/selftest/` contains `notAvailableYet`, `not available yet`
  or `in a later version` (read the files with `fs`, bounded to `.ts`); every key of `AUTO_TOOLCHAINS` (or the
  toolchain keys with an `enabled` field) maps to a step name of `plan()` through a small name table in the test.
  `src/cli/commands/launch/launch.ts:199` has a comment "not available yet" about engines: that file is Q1's. Exclude
  comments from the scan (lines whose trimmed text starts with `//` or `*`), or exclude that one file with a reason in
  the test.

### Q4.5 Docs

- As no-stubs.md WP1 "Docs", except `docs/configuration.md:393` (Q1.13 fixes it). Delete `docs/android.md` and
  `docs/mobile.md`; check nothing else links them (`grep -rn "android.md\|mobile.md" docs README.md`) and fix the
  links in files you own; report any in files you do not own.
- `docs/design/no-stubs.md`: first line under the title: "Status: done (WP2-WP4 in 1.34.0; WP1 and WP5 in 1.36.0)."

### Q4.6 Acceptance

- no-stubs.md section 5, with `node dist/bin/sandbox.js` instead of `node dist/cli/index.js`.
- The grep for `keystore|appstore|expo|'play'` in `src/` finds only `src/cli/manifest.ts:325` until Q1 is merged; after
  Q1 it finds nothing (that is why Q1 merges first).
- `npm test` full run prints `ALL TESTS PASSED` (this package touches many suites).

**Pitfalls.** As no-stubs.md WP1. Also: `OFF_IS_SAFER` (`core/local-config/overrides.ts:66-76`) is built from
`SERVICE_KINDS` and `LICENSED_TOOLCHAINS`; removing kinds and `'android'` shrinks `NEVER_LOOSER` by itself (Q1.11 uses
`loosenedRequests`, which follows). The `app` suite counts operations per surface; removing kinds removes no
operation.

---

## 3. Proposals, not built

Each needs the owner's go-ahead or another package's files; none is in this round.

1. **Other-user web sign-in with a username and password** (owner answer 10.7: "a basic users table with a username
   and password, remove the windows bullshit"). Still not built: today `web.remote.windowsSignIn` + the pipe helper
   (`src/host/remote/gate.ts`, `windows-helper.ts`). Sketch: `web.remote.users` becomes `{ name, role }` entries;
   passwords live in `SecretStore` as scrypt hashes (`node:crypto` `scrypt`, 16-byte salt, N=2^15), set with
   `sandbox web user add <name> [--role view|control]` (asks the password twice) and the Access page; the sign-in
   page gets a name + password form that sets the existing session cookie; per-caller failure counter; the Windows
   helper, its pipe and `windowsSignIn` are removed with a migration. Needs `web/**` (sign-in page), so it waits for
   the phone branches to merge. One package for one Sonnet agent plus an Opus security review.
2. **Core owns launch, repair and "this folder"** (audit 6.1): 50 imports from `src/app` into `src/cli` remain
   (`app/context.ts`, most `*.run.ts`). Move `Context`, `requireOnPc`, the services and `locateHere` into `src/app`,
   then the repair engine, then launch as an operation; add the lint rule `src/app` may not import `src/cli`. Touches
   every package's files: do it alone, after this round.
3. **Settings on the web act on the web server's start folder** (02.1): `settingsFiles` uses `hereDir(ctx)`; the web
   needs a project picker for "This project". Needs `web/**`.
4. **One sandbox identity behind the engine** (6.2, `SandboxRef`), the precondition for WSL (1.6) and several
   sandboxes (1.7).
5. **Cancelling operations and one run at a time** (01.7): `signal` in the run context, `exclusive` on `defineOperation`.
6. **Agent environment secrets sealed** (01.13): `secret: true` variables go to `SecretStore`, the config keeps a
   reference. Changes where your settings live; ask first.
7. **A real wall for git readonly/none** (owner answer 10.8 "you decide"): map `.git` read-only (readonly) or leave it
   out of the mapping (none), which the workspace view already can. It is launch/guest work for the other planner's
   round; recommended.
8. **Exit codes 2 (usage) and 130 (cancelled)** (03.27): scripts could tell them apart; changes what scripts see today.
9. **Menu data loads in parallel, cached for a few seconds; async folder measuring** (04.2, 04.8): performance, the
   other planner's area.
10. **Bug details kept with an error id** (01.4): the web RPC (`src/host/web/rpc.ts`) logs the stack under
    `<storage>\logs` and the message carries a short id.
11. **Typed confirmations checked by the server** (01.6, the part Q3.1 cannot do): the answer carries the typed word;
    needs a protocol change in `web/**`.
12. **Doc truth pass**: `docs/design/memory-gate.md` says "Status: planned" for built code; `troubleshooting.md` (57 KB)
    explains defects that are now fixed. A Haiku docs pass after this round.
