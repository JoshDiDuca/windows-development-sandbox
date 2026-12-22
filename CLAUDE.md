# windows-development-sandbox: notes for agents

A CLI (`sandbox`) that starts a disposable Windows Sandbox for a project, with or without an AI agent. You usually work
on it inside a sandbox it made: only this repo and `C:\AgentData` survive the wipe, so put behaviour in code, never in
this machine. User docs: README.md, docs/. Tests, build, code layout, coding standard, recipes, releases:
docs/development.md. Designs: docs/design/.

## Workflow
- Work in a worktree under this repo only: `git worktree add .worktrees/<name> -b <branch> master` (ignored by git).
  Never create folders elsewhere in `C:\Projects\AgentProjects`. Once merged, remove it; delete its `node_modules`
  throttled, not in one burst.
- The repo is on a mapped share: no bulk deletes or copies, no parallel `npm ci`/`npm install`. Builds and tests take a
  heavy-I/O slot first: `mkdir "%TEMP%\wsbx-heavy-1.lock"` (or `-2.lock`; if both exist, wait), `rmdir` it when done.
  A lock older than 60 minutes is stale: take it over. The test runner and the npm, pnpm, yarn and bun install verbs take
  their own slot, so never take one by hand for them; after taking a slot by hand, `export WSBX_HEAVY_SLOT=<folder>`.
- Commit every finished change and bump the version (patch for fixes, minor for features) in `package.json`,
  `package-lock.json`, the three `native/csharp/*/AssemblyInfo.cs` and `CHANGELOG.md`. No bump for doc-only changes.
  CI releases when the version on master changes.
- No AI attribution in commits or PRs: no `Co-Authored-By`, no "Generated with".

## Before you say it is done
- `npm run build` (tsc + esbuild bundle + schemas). Commit changed `schemas/*.json`.
- Run the affected suites: `npm test -- --affected` (it always adds `layout` and the guard suites; on master it
  compares with origin/master, and for an integration use `--base origin/master`). The full `npm test` runs once per
  integration or release. Gate on the text `ALL TESTS PASSED`, not the exit code. Live suites (ConPTY, daemon, git
  shim) can flake under load: run once more before calling a failure real. A suite that runs a bundle (`runBin`,
  `runGuest`, `dist/runtime/*.js`) must list it in `runsEntries`; the `test-runner` suite fails when it does not.
- `npm run lint` (ESLint, including the layer boundaries) and `npm run format:check` pass.
- New setting or command: docs updated, and `config.example.json` equals `DEFAULTS` (the `config` suite checks).
- Add tests only for critical, security-relevant or tricky logic, never for wording or trivial wiring. No `spawnSync`
  loops or fixed sleeps in tests: poll with a deadline (`t.waitFor`).

## Hard rules
- **Features are written once in `src/app`; surfaces only render.** Define each operation, query or view in
  `src/app/features/<area>`; the CLI, menu and web UI draw its Page through the registry with no logic of their own,
  and the web draws every Page with one renderer (docs/design/shared-core.md, web-ui-standard.md). The kernel and
  `*.def.ts` stay pure (the web bundle imports them). The `app` suite fails when an operation is not reachable on every
  surface and declares no exemption.
- **Never on a real PC.** The self-test refuses to run outside a Windows Sandbox or GitHub Actions. Tests use only temp
  folders they create: never the real `~/.agent-sandbox`, registry, PATH, profile or global git config. Never read, set
  or override HOME / USERPROFILE (`$home` in PowerShell): pass explicit paths.
- **The guest is hostile.** Host code never executes guest data, never follows links under the data folder
  (`assertNoLinks`), keeps its own state outside it, validates everything read from `run/` with zod, prints guest text
  through `safeText`, and reads workspace files with bounded effort (no unbounded regexes).
- **No secrets in files the guest keeps.** `session.json`, the launch folder and `<data>\run` never hold an API key, an
  agent `environment` value, a login or the VPN login: those go in `<data>\secrets\<id>.json` (`writeSecrets`), which
  the guest reads and deletes. Saved logins are sealed with `SecretStore`. Schema fields holding secrets use `secret()`.
- **A repo's `.sandbox-config.json` is untrusted.** It needs a hash approval and may only tighten protections
  (`NEVER_LOOSER` in `core/local-config/overrides.ts`). Never add storage, executables, secrets or host folders to
  `LocalOverrides`. Machine-wide protections (`core/local-config/policy.ts`) are never loosened.
- **Import boundaries** are checked on the build output by the `layout` suite (`src/selftest/layout.test.ts`): host,
  cli, core, sync and shared import no guest file; guest code imports no host, cli, sync or app file, and from core only
`PORTABLE_CORE`; no test
  loads `guest/runtime/session.ts` or `log.ts` (side effects on import). A guest file that tests rely on goes in
  `PURE_GUEST` there, not in this file.
- **Boot tasks and the daemon never block.** ESLint refuses spawnSync, execSync, execFileSync, cpSync and the sync
  wrappers in `src/guest`; `BLOCKING_DEBT` in `eslint.config.mjs` only shrinks.
- **Never spawn programs by bare name**: `SYSTEM.*` (`shared/system.ts`) or absolute paths (the cwd is often the
  workspace).
- **No PowerShell or C# inside TypeScript strings.** Scripts are `.ps1` files run by path with parameters (JSON via a
  temp file, `scriptArgs`); C# lives in `.cs` files.
- **C# 5 only**: csc helpers build with `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`; Add-Type files must
  load in powershell.exe 5.1.
- **Host Node may be 22.0.0** (CI tests it): no APIs or dependencies that need newer (hence commander 14,
  @inquirer/prompts 7).
- Inside a sandbox, commands that control one from outside (`launch`, `attach`, `exec`, `stop` ...) fail on purpose
  (`requireOnPc`). Test CLI behaviour with unit tests, `--help`, `config`, `data`, `doctor` and `db`.

## Layout and code (full map: docs/development.md#code-layout)
- `src/app` shared core (no printing), `src/cli` the only code that prints, `src/core` schemas, config, detection,
  `src/shared` host and guest, `src/host` the PC, `src/guest` the sandbox (bundled into `dist/runtime`), `sandbox/`
  copied into each launch folder, `native/` PC helpers, `web/` the web UI, `src/selftest` one suite per area.
- Folders have an `index.ts` barrel: import other folders' barrels, your own siblings directly. Guest code imports
  files directly, except the `guest/toolchains`, `guest/databases` and `guest/apps` barrels.
- "The project this folder is in" comes only from `locateHere` / `joinHere` (`cli/commands/projects/here.ts`).
- Coding standard: docs/development.md#coding-standard. In short: classes for stateful things, `function` declarations
  with return types, `interface`/`type`/`readonly`, no `enum`/`namespace`/`public`, zod for every shape read from disk
  (`JsonFile`, `readValid`), `fail(message, fix)` for errors the user can act on, an empty `catch` says why.
- Recipes (boot tasks and pools, settings, toolchains, several projects, databases): docs/development.md#recipes.

## Gotchas
- Mapped folders refuse rename-over, and SQLite WAL cannot map its shared memory there: keep databases on local disk.
- Git Bash's rm, mv, rmdir and sed -i work on mapped folders with MSYS runtime 3.6+ (`uname -r`; the boot replaces an
  older Git). With an older one, use the Edit tool and PowerShell's Remove-Item/Move-Item. Moving a folder from local
  disk onto the share works with Git Bash `mv` but PowerShell's Move-Item fails there (Access denied): use `mv`/robocopy.
- Backslash escapes get eaten in shell heredocs, `node -e` and template literals: write TypeScript with Edit/Write.
- SQL Server LocalDB and Docker cannot run in Windows Sandbox.
- More traps already handled in code (postgres, Volta, ACLs, CI steps): docs/development.md#traps-handled-in-code.
  Read it before touching those areas.
