# windows-development-sandbox: notes for agents

A CLI (`sandbox`) that starts a disposable Windows Sandbox for a project, with or without an AI agent.
Look things up when needed: tests, code layout, coding standard, recipes, releases, traps in docs/development.md;
designs in docs/design/; user docs in docs/README.md. What to improve next: docs/backlog.md.

## Your environment
- You usually work inside a sandbox this tool made. Only this repo and `C:\AgentData` survive closing it: put
  behaviour in code, never in this machine.
- The repo is on a mapped share: slow, no symlinks or junctions, no rename-over, no SQLite WAL. Never bulk delete or
  copy in one burst, and never run two `npm ci` / `npm install` at once.
- Commands that control a sandbox from outside (`launch`, `attach`, `exec`, `stop` ...) fail here on purpose
  (`requireOnPc`). Test with unit tests, `--help`, `config`, `data`, `doctor`, `db`. Docker and LocalDB cannot run here.
- `'tsc' is not recognized` means PATH is over 8191 characters: drop duplicate and missing folders in your shell only.
- Crash reports and logs from the PC: `C:\AgentLaunch\pc-logs` (read-only, never commit them).

## Workflow
1. `git worktree add .worktrees/<name> -b <branch> master`. Only there, never elsewhere in `C:\Projects\AgentProjects`.
   No `npm install` needed unless dependencies change: it uses the main checkout's `node_modules`.
2. Take a heavy-I/O slot for builds: `mkdir "%TEMP%\wsbx-heavy-1.lock"` (or `-2.lock`; both taken: wait), then set
   `WSBX_HEAVY_SLOT` to that folder. `rmdir` it after. Tests take their own with `SANDBOX_TEST_SLOT=1`. Never remove
   another's lock unless it is over 60 minutes old.
3. Check, all must pass:
   - `npm run build` (commit changed `schemas/*.json`), `npm run lint`, `npm run format:check`
   - `npm test -- --affected` (`--base origin/master` for an integration); the full `npm test` once per integration or
     release. Gate on the text `ALL TESTS PASSED`, not the exit code. Live suites can flake: re-run alone once.
4. Commit each finished change with a `CHANGELOG.md` entry and a version bump (patch: fix, minor: feature, none: docs
   only). `npm version patch --no-git-tag-version` sets every version file and dates `## Unreleased`.
5. Merge, then remove the worktree; delete its `node_modules` in small batches with pauses.

- **Push only when the owner says so.** A new version on master releases itself. `npm run release:*` also pushes.
- **No AI attribution** in commits or PRs: no `Co-Authored-By`, no "Generated with".
- **Save tokens:** search first, then read only the lines you need. `docs/design/` and files like `PtyHost.cs` are huge:
  never read them whole.
- **Never wait blind:** give every wait a deadline, and check the process is still alive.
- Stop only processes you started. Never delete work that is not in master without asking.

## Hard rules
**Security**
- **No cheap fixes: fix the root cause, cleanly.** First prove the cause (a log, a measurement, a reproduction), then
  change the rule or design that is wrong. A longer timeout, a retry, a faster poll, a lower limit, a swallowed error or
  a revert is not a fix. If the root cause is out of reach (a Windows bug), design it out of the way. Telling agents
  to avoid something is a mitigation, not a fix: the owner does not want those. Not proven yet? Say "likely", never
  "fixed".
- **Before calling any fix done, answer three questions, and put the answers in your report:** Am I fixing this properly?
  Is it at the root cause? Does the result differ from a normal Windows environment? What works on normal Windows must
  work the same in the sandbox: refusing, limiting or warning is not a fix. Any difference left is named to the owner.
- **Crashes, freezes, lost work and broken basics are P0**: top of docs/backlog.md at once, and the next thing picked
  up. They stay P0 until the root cause is fixed.
- **The guest is hostile.** Host code never executes guest data, never follows links under the data folder
  (`assertNoLinks`), keeps its own state outside it, checks everything from `run/` with zod, prints guest text through
  `safeText`, and reads workspace files with bounded effort (no unbounded regexes).
- **No secrets in files the guest keeps** (`session.json`, the launch folder, `<data>\run`): no API key, agent
  `environment` value, login or VPN login. They go in `<data>\secrets\<id>.json` (`writeSecrets`), which the guest reads
  and deletes. Saved logins use `SecretStore`; secret schema fields use `secret()`.
- **A repo's `.sandbox-config.json` is untrusted.** It needs a hash approval and may only tighten (`NEVER_LOOSER`).
  Never add storage, executables, secrets or host folders to `LocalOverrides`. Never loosen machine-wide protections
  (`core/local-config/policy.ts`).
- **Never spawn by bare name**: use `SYSTEM.*` (`shared/system.ts`) or absolute paths.
- **Tests never touch a real PC.** They use only temp folders they create: never the real `~/.agent-sandbox`, registry,
  PATH, profile or global git config. Never read or set HOME / USERPROFILE (`$home`): pass explicit paths.

**Architecture**
- **Features are written once in `src/app/features/<area>`.** The CLI, menu and web UI only render its Pages, with no
  logic of their own (docs/design/shared-core.md, web-ui-standard.md). The kernel and `*.def.ts` stay pure. The `app`
  suite fails when an operation is missing from a surface without an exemption.
- **Host and guest never import each other.** Guest code imports no host, cli, sync or app file, and from core only
  `PORTABLE_CORE`. No test loads `guest/runtime/session.ts` or `log.ts`. Guest files that tests use go in `PURE_GUEST`.
  The `layout` suite checks this.
- **Boot tasks and the daemon never block**: no sync process or copy calls in `src/guest`. `BLOCKING_DEBT` in
  `eslint.config.mjs` only shrinks.

**Languages**
- No PowerShell or C# inside TypeScript strings: `.ps1` files run by path (`scriptArgs`), C# in `.cs` files.
- C# 5 only (csc v4.0.30319); Add-Type files must load in PowerShell 5.1.
- Host code must run on Node 22.0.0: no newer APIs or dependencies (hence commander 14, @inquirer/prompts 7).

## Code
- Where things go: `src/app` shared core (never prints), `src/cli` the only code that prints, `src/core` schemas, config
  and detection, `src/shared` host and guest, `src/host` the PC, `src/guest` the sandbox (bundled to `dist/runtime`),
  `sandbox/` copied into each launch, `native/` PC helpers, `web/` the web UI, `src/selftest` one suite per area.
- Import other folders through their `index.ts`, siblings directly. Guest code imports files directly, except the
  `guest/toolchains`, `guest/databases` and `guest/apps` barrels.
- Classes for stateful things, `function` declarations with return types, `readonly`; no `enum`, `namespace` or
  `public`. Zod for every shape read from disk (`JsonFile`, `readValid`). `fail(message, fix)` for errors the user can
  act on. An empty `catch` says why.
- "The project this folder is in" comes only from `locateHere` / `joinHere` (`cli/commands/projects/here.ts`).
- New setting or command: update the docs, and keep `config.example.json` equal to `DEFAULTS`.
- Tests: only critical, security or tricky logic, never wording or plain wiring. No fixed sleeps or `spawnSync` loops:
  poll with `t.waitFor`. A suite that runs a bundle (`runBin`, `runGuest`, `dist/runtime/*.js`) lists it in
  `runsEntries`.

## Gotchas
- Shells eat backslash escapes in heredocs, `node -e` and template literals: write TypeScript with Edit/Write.
- Git Bash `rm`, `mv` and `sed -i` need MSYS runtime 3.6+ on the share (`uname -r`); otherwise use Edit and PowerShell.
  To move a folder from local disk onto the share, use `mv` or robocopy: `Move-Item` fails.
- Read "Traps handled in code" in docs/development.md before touching postgres, Volta, ACLs or CI steps.
