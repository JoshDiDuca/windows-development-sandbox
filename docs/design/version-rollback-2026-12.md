# Version rollback, downgrade and rescue (2026-12-21)

Status: plan, not built. Branch `fix/version-rollback`, worktree `.worktrees/rollback`. Ships as **1.39.0** (minor: new
commands), after the 1.38.1 memory-cap hotfix (`docs/design/fix-vgpu-memory-cap-2026-12.md`). This plan does not
touch `src/host/launch/wsb-file.ts`.

What the owner reported after updating the PC to 1.38.0 and finding that no sandbox would start:
- "the downgrade/rollback didn't work";
- "installing 1.37 didn't even work, it still launched as 1.38";
- they want a downgrade command that works however broken the installed version is, keeps settings intact in both
  directions, and lets them pick a version from a list.

## 1. Causes

### C1 (proven): 1.37.0 has the same launch bug as 1.38.0, so going back to it changes nothing
The memory-cap regression is commit `d80bd5b` ("Memory protection only at the very edge"). It changed `residentCapMb`
from `totalMb / 4` to `totalMb / 8`.
- `git merge-base --is-ancestor d80bd5b <release commit>`:
  - 1.36.0 (`d375d82`) does not contain it;
  - 1.37.0 (`3741a0e`) and 1.38.0 (`ba0d4c6`) do.
- `git show 3741a0e:src/host/launch/wsb-file.ts:47` reads `Math.floor(totalMb / 8)`. `d375d82` reads `/ 4`.
- `git diff --stat 3741a0e ba0d4c6 -- src/host/launch src/host/memory src/core` is empty. Between 1.37.0 and 1.38.0
  nothing changed in launch, memory or settings.

1.37.0 therefore writes the same `MemoryInMB` (45056 on this PC) and fails with the same Hyper-V events (3275, 3122,
12050). Both owner reports fit this:
- `sandbox update --rollback` went to 1.37.0 (the version 1.38.0 replaced: 1.37.0 was released at 19:54 and 1.38.0 at
  20:45 the same day) and still failed;
- the installer with `-Version 1.37.0` installed 1.37.0, and the launch failed exactly as 1.38.0 did.

**The last good release is 1.36.0**, until 1.38.1 ships. The config workaround (`sandbox.maxMemoryMb` 43008) is
already in place, so any version launches on this PC today.

C1 explains the symptoms. The defects below are real too, and each can make a rollback or downgrade fail or fail to
stick. The design fixes all of them.

### D1: `--rollback` only knows a version that the TS updater replaced
- `Updater.rollback()` (`src/host/update/updater.ts:112-129`) reads `update-state.json` `previous`.
- Only `Updater.finish()` (`updater.ts:329-342`) writes it. `scripts/install.ps1` never writes `update-state.json`
  (grep: no match).
- So after an upgrade through the installer one-liner, `--rollback` says "There is no earlier version to go back to",
  even though the installer kept the old folder (`install.ps1:702-705`).

### D2: Nothing keeps a downgrade or rollback in place
- `decideUpdate` (`src/host/update/decision.ts:36-46`) installs any release newer than the current one. It has no
  notion of "held".
- Neither `rollback()` nor the installer's `-Version` turns automatic updates off. The installer copies
  `autoUpdate` from the old `install.json` (`install.ps1:833`).
- Per-user installs: `updatesBeforeCommand` (`src/cli/commands/maintenance/update.ts:25`) spawns
  `update --unattended` on the first command once `lastCheck` is more than 24 h old. The installer never sets
  `lastCheck`.
- All-users installs: the scheduled task runs daily at 03:00 (`src/host/install/scheduled-task.ts:1`).
- Either way, a downgraded PC moves itself back to the newest release.

### D3: The web UI server of the version you left keeps running
- The installer's `Stop-Watchers` (`install.ps1:243-250`) stops only `_watch` processes, and `rollback()` stops
  nothing.
- A `_web` server started by 1.38.0 keeps running from `versions\1.38.0`. Every sandbox launched from the web page
  is a 1.38.0 launch.
- It is replaced only when someone runs `sandbox web` (`currentServer`, `src/app/features/web/web.run.ts:24-34`).
- The same server keeps `versions\1.38.0` files open.

### D4: Rollback runs inside the broken version
- `sandbox update --rollback` is the installed version's own JS (`src/cli/index.ts:118-119`).
- It survives a broken config, but not a version that crashes on import, a damaged `versions\x` folder or a broken
  pointer.
- The only way out then is the full installer, and that needs the network. It also repeats the edition, hardware and
  feature checks and the questions. It has no list and no "pick one".

### D5: An older version refuses settings a newer one wrote
- Every settings schema is `z.strictObject` (`src/core/schema/*.ts`). `validateConfig` (`src/core/config/loader.ts:73-77`)
  fails the whole start on an unrecognized key.
- Concrete case: 1.37.0 added `git.attribution` (`git diff d375d82 ba0d4c6 -- src/core/schema/sandbox.ts`). If
  `config.json` sets it, every command of 1.36.0 except `update` and `repair` fails with
  `config.json is not valid: Unrecognized key`.
- `editConfigText` (`src/app/features/settings/settings-file.ts:27-45`) refuses any `config set` in that version for
  the same reason.

### D6: Older versions rewrite the install's state files without keys they do not know
- `InstallRecordSchema` and `StateSchema` are plain `z.object`, which strips unknown keys.
- `JsonFile.update` writes the parsed value back (`src/shared/io/json-file.ts:21-23`).
- So a new key added to `install.json` or `update-state.json` (a hold flag, a history) is erased the first time an
  older version writes the file.
- New state must therefore live in **new files** that old versions never open.

### D7: No list and no exact version in the CLI
- `ReleaseSource` has only `latest()` (`src/host/update/release-source.ts:26-29`). `sandbox update` cannot install a
  chosen version.

### Release assets (checked with `gh release list` / `gh release view`)
- 52 releases, from v1.0.0 to v1.38.0.
- Every release checked (1.27.0, 1.31.5, 1.36.0, 1.37.0, 1.38.0) carries `windows-development-sandbox-x.y.z.tgz`,
  `windows-development-sandbox.tgz`, `install.ps1` and `SHA256SUMS`, all with API `digest` values.
- Not every number was released: 1.32.x, 1.33.x and 1.35.0 do not exist. The list must come from GitHub, never from a
  numeric range.
- The managed layout and `--version --short` arrived in 1.5 and 1.7 (`git describe --contains 8be33935` and
  `5cf1e8dc`). The installer refuses anything that cannot print `--version --short`, so **1.7.0 is the oldest
  installable version** (`$OldestInstallable`).

### What the owner can run on the PC to confirm (PowerShell, read-only)
```powershell
# Which sandbox runs, and from where
Get-Command sandbox -All | Select-Object Source
sandbox --version
# Each managed install: pointer, versions kept, record, update state
foreach ($r in "$env:LOCALAPPDATA\WindowsDevelopmentSandbox", "$env:ProgramFiles\WindowsDevelopmentSandbox") {
  if (Test-Path $r) { "== $r"; Get-Content "$r\active-version"; Get-ChildItem "$r\versions" -Name
    Get-Content "$r\install.json"; Get-Content "$r\update-state.json" -ErrorAction SilentlyContinue } }
# Program processes still running, and from which version folder (a _web here is D3)
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -match 'WindowsDevelopmentSandbox' | Select-Object ProcessId, CommandLine
# The automatic-update task of an all-users install (D2)
Get-ScheduledTask -TaskPath '\WindowsDevelopmentSandbox\' -ErrorAction SilentlyContinue | Select-Object TaskName, State
# The memory each recent launch asked for: 45056 under 1.37.0 and 1.38.0 (C1); use your storage folder
Get-ChildItem 'F:\AgentSandbox\users\launches' -Directory | Sort-Object LastWriteTime | Select-Object -Last 4 | ForEach-Object { Select-String -Path "$($_.FullName)\*.wsb" -Pattern 'MemoryInMB' }
# Settings an older version would refuse (D5)
Select-String -Path "$env:USERPROFILE\.agent-sandbox\config.json" -Pattern 'attribution'
```

## 2. For people stuck on 1.38.0 today (works now, before 1.39.0)
The installer of 1.38.0 already installs an exact version and verifies it. Two things are needed: pick 1.36.0, not
1.37.0, and keep it in place.

```powershell
& ([scriptblock]::Create((irm https://github.com/JoshDiDuca/windows-development-sandbox/releases/latest/download/install.ps1))) -Version 1.36.0 -NoAutoUpdate
```
Add `-Scope AllUsers` in an admin PowerShell for an install for everyone.
- `-NoAutoUpdate` writes `autoUpdate: false`, which every version honours. For all users it also removes the task.
- Then stop a 1.38.0 web server if one runs: `sandbox web stop`.
- If `config.json` sets `git.attribution`, remove that line for 1.36.0 (D5). Keep a copy; put it back after upgrading.
- Once 1.38.1 is out, upgrade back with `sandbox update` and turn updates on again with `sandbox update --auto on`.

After 1.38.1 is released, `releases/latest/download/install.ps1` installs 1.38.1, which fixes C1. Everything else in
this plan arrives with 1.39.0 and its installer. From then on, the same one-liner with `-Version`, `-Pick` or
`-Rollback` is the documented way out for anyone, whatever version they have.

## 3. Design

### 3.1 One rescue path: the signed installer, kept next to the shims
**Choice: `scripts/install.ps1` is the rescue tool.**
- It ships inside every package from 1.39.0, as `scripts/install.ps1` in `package.json` `files`.
- The installer and the updater copy it to `<root>\rescue\install.ps1`.
- `<root>\bin\sandbox-rescue.cmd` runs it with `-Rescue`.

Why this one:
- It already does everything a rescue needs, in Windows PowerShell 5.1 with no Node and no program JS: verified
  download (API digest, else SHA256SUMS), unpacking, the start check, shims, pointer switch with restore on failure,
  and PATH. A second tool would be a second copy of that logic, drifting.
- It is the same file as the release one-liner. "Installer `-Version`" and "rescue" are one code path, tested once,
  and the one-liner keeps working for people who have no rescue copy yet.
- It lives outside `versions\`. No version's JS loads, so a crashing version, a missing folder or a damaged pointer
  cannot stop it.
- A separate `.cmd` survives a downgrade made by an older installer:
  - old installers delete only exact-text shims of removed commands and `^@"..cmd" %*$` 1.x wrappers
    (`install.ps1:499-504, 664-673`), and the rescue `.cmd` matches neither;
  - old installers do not delete `rescue\`.

  A `--rescue` flag in `sandbox.cmd` would be lost, because older installers rewrite that shim.

Rules for the copy:
- Only a copy whose generation is the same or newer replaces the rescue copy.
  - The script carries a line `# rescue-generation: 1`. Raise it whenever the rescue behaviour changes.
  - Downgrading to a version that ships an older generation keeps the newer rescue copy.
  - Versions up to 1.38.x ship none.
- The source is always `versions\<x>\package\scripts\install.ps1` of a version that was just verified (tarball
  SHA-256). It never comes from the network on its own, and never from the data folder.
- `sandbox-rescue.cmd` is fixed text (CRLF, ASCII). Its generator in TS and in PS must match, and a self-test compares
  them (like `Get-ShimText`):
  ```
  @echo off
  rem Generated by windows-development-sandbox. Picks, installs or rolls back a version without running the installed one.
  "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\rescue\install.ps1" -Rescue %*
  ```
- `-Uninstall` adds `rescue` and `hold.json` to its list of names to remove (`install.ps1:332`, `868`).

### 3.2 New files in the install root (old versions never open them, D6)
| File | Schema (zod in TS, same keys in PS) | Written by |
|---|---|---|
| `<root>\hold.json` | `{ version: x.y.z, autoUpdateBefore: boolean, at: ISO, reason: 'downgrade' \| 'rollback', settingsAside: string \| null }` | a switch to a version older than the newest release; removed on a switch to the newest |
| `<root>\rescue\install.ps1` | (the script) | installer, updater (generation rule) |
| `<root>\bin\sandbox-rescue.cmd` | fixed text | installer, updater |

The installer now also writes `update-state.json` `previous = <old>` after a successful switch between two different
versions. It reads the file with `ConvertFrom-Json`, sets the key with `Add-Member -Force` and writes it with
`Write-JsonAtomic`, so other keys stay. This fixes D1 for installer upgrades. `rollback()` also works without it
(3.5).

### 3.3 Version switching that sticks
The order of every switch, in PS (installer or rescue) and in TS (`Updater`):
1. **Lock.** TS takes `UpdateLock`. The installer takes the same lock file `<root>\update.lock`: if one exists and is
   younger than 15 minutes, it stops with "An update is running right now. Try again in a minute." Check how
   `update-lock.ts` writes the file and use the same format.
2. **Snapshot settings** (3.6).
3. **Get the target.**
   - If `versions\<v>\package\package.json` exists and `node <entry> --version --short` prints `v`, use it as it is:
     offline, no download.
   - Otherwise download and verify as today.
   - `-Reinstall` forces a download.
   - Same-version reinstall keeps today's move-aside logic (`install.ps1:636-642`).
4. **Start check.** The `--version --short` direct check (exists).
5. **Stop the program's background processes that run another version** (D3). PS: `Stop-ProgramProcesses` replaces
   `Stop-Watchers`.
   - Match `node.exe` processes whose CommandLine contains `<root>\versions\` and is not the target version.
   - `_web`: stop it always, and print `Stopped the web UI (it ran 1.38.0).`
   - `_watch`: stop it only when no Windows Sandbox runs (today's rule).
   - TS: after the pointers move, `updates.run.ts` calls a new `stopOtherWebServer(ctx, version)` in
     `src/app/features/web/web.run.ts`. That function stops a running server whose `state.version !== version`
     (factor it out of `currentServer`).
6. **Shims, then pointers.** `active-node` and then `active-version`, each atomic (exists). The folder in use is never
   renamed: only the two pointer files change.
7. **Shim check.** `sandbox.cmd --version --short` (exists). On failure, restore as today.
8. **Hold or release.**
   - Target older than the newest release (taken from the list, or from `releases/latest` when no list was fetched):
     - write `hold.json`, with `autoUpdateBefore` = the current `install.json` `autoUpdate`. If `hold.json` already
       exists, keep its `autoUpdateBefore`.
     - set `install.json` `autoUpdate` false. Every version since 1.7 honours that field.
     - all-users: remove the scheduled task. PS: the target's `set-update-task.ps1 -Remove`, as `Disable-AutoUpdate`
       does. TS: `UpdateTask.remove()`.
   - Target equal to or newer than the newest release:
     - delete `hold.json`;
     - set `autoUpdate` back to `autoUpdateBefore`, unless `-AutoUpdate`/`-NoAutoUpdate` was given;
     - all-users with updates back on: register the task (`& $cli update --auto on`, as `install.ps1:841-845` does).
   - Newest release unknown (offline): a target older than the current version is held, and anything else leaves the
     hold as it is.
9. **Retention.** Keep the new version, the one left, and `update-state.json` `previous` as it was before this run.
   Delete other `x.y.z` folders only when no sandbox runs, in `install.ps1:703-705` and in `Updater.finish`.
10. **Settings probe** after a switch to an older version (3.6).
11. **Rescue copy** (3.1).

Automatic updates respect the hold. `decideUpdate` gets `held: string | null` and `explicit: boolean`, and a new
`SkipReason 'held'`: `if (input.held && !input.explicit) return skip('held')`. The rules for who may end a hold:
- `UpdateService.run()` passes `explicit = !unattended`.
- The scheduled task and the CLI-start check run `--unattended`, so they never end a hold.
- A typed `sandbox update` does end it: typing it is the decision. Its confirm says so (3.4).

### 3.4 CLI, menu and web (shared core in `src/app/features/updates`)
**New query `updates.versions`** (`versions.def.ts` / `versions.run.ts`): the CLI `sandbox versions`, a menu and web
page, and the input of the pick.
- Output: `{ rows: { version, date: string | null, current, installed, previous, newest }[], held: string | null,
  error: string | null, offline: boolean }`.
- Source: `GithubReleases.list()` (3.5) merged with `layout.installedVersions()`. Versions below 1.7.0 are dropped.
  Offline: installed ones only, and `offline: true`.

Rendered `sandbox versions`:
```
Versions
  1.38.1  2026-12-22  newest
  1.38.0  2026-12-20  installed, running
  1.37.0  2026-12-20  installed, previous
  1.36.0  2026-12-20
  1.34.0  2026-12-16
  1.31.5  2026-11-28
  ...
Held at 1.38.0: automatic updates are off until you update.
```
Offline:
```
Versions (GitHub could not be reached: installed ones only)
  1.38.0  installed, running
  1.37.0  installed, previous
```

**`updates.update` gains two inputs**, in `updates.def.ts`:
- `version: z.string().regex(/^\d+\.\d+\.\d+$/).optional()`, as `--version <x.y.z>`;
- `pick: z.boolean().default(false)`, as `--pick`.

`updateWith` in `updates.run.ts` handles them:
- `--pick`: `io.choose` over the `updates.versions` rows. Each label is `1.36.0  2026-12-20`, and the hint is the row's
  marks. The default selection is `previous`. Then it goes on as `--version`.
- `--version x`: `io.confirm` (danger; `implied` only on the command line, like today's update), then
  `service.install(x)`.

  Title: `Install 1.36.0 (older than 1.38.0)?`, with one of these lines:
  - "Automatic updates stay off until you update.";
  - "You are on the newest version again; automatic updates go back on." (when it ends a hold).
- `--rollback`: `previous` as in 3.5. The confirm is unchanged, and the line becomes
  `Went back to 1.37.0. Automatic updates are off until you update.`
- Plain `sandbox update` while held: the confirm adds the line `Ends the hold at 1.37.0.` After the install, the line
  is "Installed 1.38.1; automatic updates are on again." when `autoUpdateBefore` was true.
- Errors use `fail(message, fix)`:
  - `1.35.0 was never released.` / fix: `sandbox versions lists the ones there are.`
  - `1.6.0 is too old to install this way (1.7.0 or newer).`
  - `GitHub lists no SHA-256 for 1.20.0, so it is not installed.` / fix: the existing `WDS_ALLOW_UNVERIFIED`
    sentence, for the installer only. The TS updater never installs unverified.
  - `This install is for everyone on this PC, so changing it needs admin rights.` (exists)

Rendered `sandbox update --version 1.36.0`:
```
Installing 1.36.0 (older than 1.38.0)
✓ Downloaded and checked (SHA-256)
✓ 1.36.0 starts
Stopped the web UI (it ran 1.38.0).
1.36.0 does not know a setting in config.json: git.attribution.
? Use the settings you had with 1.36.0 (saved 2026-12-19)? Yours are kept for when you update.  (Y/n)
Now on 1.36.0. Automatic updates are off until you update.
```

**Menu and web:** extend `updatesPage` in `updates.def.ts`.
- A new row `Versions` in "This program": hint `pick one`, `Enter lists them.`, primary = open the `updates.versions`
  view.
- The versions view: one row per version, with the marks as hint. Enter installs that one:
  `action(runUpdate, { version })`, label `Install 1.36.0`, verb `install`, danger. The running version's row has no
  action.
- A row `Held at 1.37.0` (tone warn, description `Automatic updates are off until you update.`) appears when held.
  Enter = `action(runUpdate, {})`.
- The existing `Previous version` row now also shows when `previous` comes from the installed folders (3.5).
- Register the view in `src/app/registry.ts` like `updatesView`, and add both to the `app` suite's reachability
  (no exemption needed). Add `versions` to `COMMANDS`/`cli/manifest.ts` through the definition's `cli` block, group
  `Health`.
- Status: `UpdatesStatusSchema` gains `held: z.string().nullable()` and `rescue: z.boolean()` (the rescue copy
  exists). `sandbox doctor` (install-state) reports a missing rescue copy as a warning: `No rescue copy in <root>\rescue.`

**`sandbox-rescue`** (PS; text kept as plain as the CLI's). With no arguments in a terminal:
```
sandbox-rescue (just you, C:\Users\Admin\AppData\Local\WindowsDevelopmentSandbox)
Running 1.38.0. Held: no.

  1) 1.37.0  2026-12-20  installed, previous
  2) 1.38.1  2026-12-22  newest
  3) 1.38.0  2026-12-20  installed, running
  4) 1.36.0  2026-12-20
  5) 1.34.0  2026-12-16
  ... (up to 30; type a version number for an older one)

Install which? [1]
```
After the choice, it follows the steps of 3.3. Each step prints one line in the installer's `OK` / `WARNING` /
`PROBLEM` style. It ends with `Now on 1.37.0. Automatic updates are off until you update.`
- Flags:
  - `-List` prints the list and stops;
  - `-Version x.y.z` installs that one with no question;
  - `-Rollback` = `previous`, and with none recorded the newest installed version below the current one; offline when
    that version is installed;
  - `-Reinstall` downloads again;
  - `-Yes` skips the settings question and takes the default.
- Without a terminal and without `-Version`/`-Rollback`/`-List`, it prints `Say which version with -Version x.y.z,
  or -List.` and exits 1.
- Exit codes: 0 done, 1 failed or nothing chosen, 2 needs admin (same as `set-update-task.ps1`).

### 3.5 TS changes, file by file
- `src/host/update/release-source.ts`
  - Add `ReleaseEntry { version; date: string | null }` and `ReleaseSource.list(): Promise<ReleaseEntry[]>`, plus
    `byVersion(v): Promise<ReleaseInfo | null>`.
  - `GithubReleases.list`:
    - `fetchJson('https://api.github.com/repos/<repo>/releases?per_page=100')`;
    - keep releases that are not draft or prerelease and that have the `TARBALL` asset;
    - date = `published_at`;
    - on HTTP 403/429, fall back to `parseReleaseTags` over `https://github.com/<repo>/releases` (dates null).
  - `byVersion`: `releases/tags/v<v>`. The sha256 comes from the asset digest, else SHA256SUMS (reuse `checksumFrom`
    with the tag's assets). On 403/429, fall back to `githubAssetFromPage` for that tag (extend it to take a tag).
  - `FolderFeed`: `feed.json` may hold `releases: [{version, file, sha256, date?}]` next to the current single entry.
    `list()` and `byVersion` read it (tests).
- `src/host/update/hold.ts` (new): `HoldFile(root)` with `read(): Hold | null`, `set(hold)`, `clear()`, a zod schema,
  `JsonFile`. Export it from the `host/update` barrel.
- `src/host/update/decision.ts`: `held`, `explicit` and `'held'` as in 3.3. Older-version installs bypass
  `decideUpdate`: they are explicit by definition.
- `src/host/update/updater.ts`:
  - `install()` becomes `installRelease(release, current, node, sandboxRunning, { allowOlder })`. `run()` calls it
    with `allowOlder: false`, and a new `installVersion(release, sandboxRunning)` with `allowOlder: true`.
  - If `versions\<v>` is already there and its start check passes, skip the download and move straight to shims and
    pointers. A leftover folder that fails the check is not deleted when it is the current or the previous version:
    `fail` with `1.37.0 in <root>\versions is damaged.` / `sandbox-rescue -Version 1.37.0 -Reinstall downloads it
    again.`
  - `rollback()`:
    - target = `state.previous`, else the highest of `layout.installedVersions()` below `current`;
    - run `checkEntry(target, node)` before switching, and `checkShim(target)` after;
    - on a failed shim check, restore `current`.
  - After every successful switch: apply the hold rules of 3.3 step 8 (the newest release comes from a `latest()`
    call that may fail: then the offline rule) and copy the rescue script (`src/host/install/rescue.ts`, new).
  - `finish()`: keep `state.previous` too (3.3 step 9).
- `src/host/install/rescue.ts` (new):
  - `rescueGeneration(text): number | null` (pure);
  - `installRescue(layout, version)`, which copies `packageDir(version)\scripts\install.ps1` to `<root>\rescue\` when
    the generation is the same or newer, then writes `bin\sandbox-rescue.cmd` from `rescueShimText()`. It writes
    atomically (`writeFileAtomic`) and refuses links (`assertNoLinks`).
- `src/host/install/shims.ts`: `rescueShimText()`. The same text as `Get-RescueShimText` in install.ps1.
- `src/cli/services/update-service.ts`:
  - `install(version)` (lock, `assertCanWrite`, `byVersion`, `Updater.installVersion`), `versions()`;
  - `status()` adds `held` and `rescue`;
  - `run()` passes `held` / `explicit`;
  - `autoUpdateDue()` is false while held.
- Settings: `src/host/install/settings-snapshot.ts` (new), see 3.6.
- `src/core/config/loader.ts`: unknown-key tolerance, see 3.6.
- `package.json` `files`: add `scripts/install.ps1`. Check that `npm pack --dry-run` lists it.

### 3.6 Settings across versions
Scope: the user folder (`userDir()`: `AGENT_SANDBOX_HOME`, else `<profile>\.agent-sandbox`), meaning `config.json` and
`migrations.json`.
- The machine `config.json` is admin-owned and rarely changes. Leave it alone and only report a probe failure that
  points at it.
- The storage root (data sets, accounts, `SecretStore` files, launches) is never copied, moved or read by any of
  this. Secrets keep working because their files and DPAPI scope do not depend on the program version
  (`src/host/secrets/secret-store.ts`, unchanged since 1.36.0).

**Snapshot before every switch** (PS and TS, same layout):
- Copy to `<userDir>\backups\versions\<from>-to-<to>-<yyyyMMddHHmmss>\`: `config.json`, `migrations.json` and
  `manifest.json` (`{ from, to, at, files: [...] }`).
- Refuse links: in PS check `ReparsePoint`; in TS use `assertNoLinks`.
- Keep the 20 newest snapshot folders, and delete older ones only inside `backups\versions` (`Remove-Inside`,
  `safeRemove`).
- PS takes `-UserDir` (tests pass a temp folder). Without it, the default is
  `$env:AGENT_SANDBOX_HOME`, else `Join-Path ([Environment]::GetFolderPath('UserProfile')) '.agent-sandbox'`. An
  all-users rescue run by an admin snapshots only that admin's folder; say so in docs/install.md.

**Probe after a switch to an older version:**
- Run `& $nodeExe <target entry> config path` and capture stdout and stderr. In TS, use `spawnSync` with a 60 s
  timeout, the way `checkEntry` does.
- Exit 0 means the settings load. Done.
- Non-zero, with output that contains `is not valid`: the target refuses the settings.
  - Print the lines that start with `  - ` (the target's own `describeIssues` lines, through `safeText` in TS).
  - Then offer, in this order:
    1. **A snapshot taken when that version was left** exists: the newest `backups\versions\<target>-to-*`.
       - Ask: `Use the settings you had with 1.36.0 (saved <date>)? Yours are kept for when you update.` (default yes).
       - Yes: copy the current `config.json` to `<that snapshot>\config.newer.json`, copy the snapshot's
         `config.json` into place, and set `hold.json` `settingsAside` = the path of `config.newer.json`.
    2. **No snapshot:**
       - Ask: `Set your config.json aside while 1.36.0 runs? It uses the default settings until you update.`
         (default yes).
       - Yes: move `config.json` to `<the new snapshot>\config.newer.json` and set `settingsAside`.
    3. **No** (or no terminal without `-Yes`): change nothing and print
       `1.36.0 will refuse your settings until you remove: git.attribution.`
- Re-run the probe after 1 or 2. If it still fails, put the file back and print the same refusal line.

**Upgrading back (ending a hold, 3.3 step 8):** when `hold.json` has `settingsAside`:
- If the current `config.json` has the same SHA-256 as the copy put in place (record the hash in `hold.json` as
  `settingsPutHash`), nothing changed under the old version: restore `config.newer.json` over it.
- If it differs, the owner changed settings while on the old version. Keep it, and print:
  `Your settings from before the downgrade are in <path>; config.json has the ones you changed since.`
- Settings are never deleted.

**Tolerance from 1.39.0 on** (so later downgrades between 1.39+ versions need none of the above):
- `validateConfig` in `src/core/config/loader.ts`: when `safeParse` fails, look at the issues.
  - If every issue is `code === 'unrecognized_keys'`, remove those keys from the merged object (`issue.path` plus each
    of `issue.keys`), validate again, and return the config together with `ignored: string[]` (dotted paths).
  - Any other issue fails as today.
- `LoadedConfig` gains `ignoredKeys: readonly string[]` (machine and user files).
- The CLI prints `c.dim('config.json has settings this version does not know (' + list + '); they are kept and
  ignored.')` once per command start, in `cli/index.ts` after `createContext`, and never for `_web`/`_watch`/`--short`.
- The file is never rewritten to drop them.
- `editConfigText` applies the same tolerance to keys outside the one being edited, so `config set` works in an older
  version and keeps the unknown keys in the file.
- `sandbox config check` and `doctor` list them as a warning.
- **Not** for `.sandbox-config.json` (`LocalOverridesSchema` stays strict: untrusted, may only tighten).
- Migrations need no change. An older version's `MIGRATIONS` is a prefix of the newer list, and `migrations.json` only
  grows, so going back runs nothing.
  - `MigrationMarker.setVersion` writes the older `lastVersion`. The next newer start sees `versionChanged()` and
    checks again, and every migration is idempotent and gated by `applies()`.
  - `versionChanged()` compares for inequality (`migrate-service.ts:39-41`), so this already holds.

## 4. Tests (only the critical logic; poll with `t.waitFor`, no fixed sleeps; temp folders only)
- **`update` suite** (`src/selftest/update.test.ts`):
  - `decideUpdate`: `held` skips unattended runs, `explicit` passes.
  - `Updater.installVersion` of an older version from a `FolderFeed` with `releases[]`: pointers moved, hold written,
    `install.json` `autoUpdate` false, `autoUpdateBefore` kept on a second downgrade, previous kept by `finish`.
  - Installing the newest clears the hold and restores `autoUpdate`.
  - `rollback()` with no `state.previous` picks the highest installed version below the current one. A target that
    fails `checkEntry` leaves the pointers untouched.
  - An installed target is switched with no download (the feed file removed: still succeeds).
  - `GithubReleases.list` parsing from a fixture JSON (drafts, prereleases, no-tarball releases dropped; below 1.7.0
    dropped). Use the existing fixture style; no network.
- **`install` suite** (`src/selftest/install.test.ts`):
  - `rescueShimText()` equals the installer's `-PrintShim rescue` output (extend `-PrintShim` with a `rescue` kind).
  - `rescueGeneration` and the never-downgrade rule of `installRescue`.
  - **Rescue end to end** on a throwaway root under the test's temp folder:
    - Layout: `node\v0.0.0\node.exe` (hard link to `process.execPath`, copy when the link fails), plus
      `versions\9.0.1` and `versions\9.0.2`. Each is a tiny package with `package.json` (`name`, `version`, `bin`)
      and `dist\bin\sandbox.js` that prints its version for `--version --short` and exits 0 for `config path`.
    - Run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\install.ps1 -Rescue -Version 9.0.1 -Yes
      -UserDir <temp>\user` with `WDS_INSTALL_ROOT=<temp root>` and a new `WDS_RELEASES_FILE=<fixture>` that lists
      9.0.1 and 9.0.2.
    - Assert: `active-version` = 9.0.1; `hold.json` present; `install.json` `autoUpdate` false; a snapshot folder with
      `config.json`.
    - Then `-Version 9.0.2`: the hold is cleared, `autoUpdate` is restored and the folders are kept.
    - `WDS_RELEASES_FILE` is read only when `WDS_INSTALL_ROOT` is set too. It only lists versions; downloads stay
      verified.
  - Probe refusal: the 9.0.1 stub exits 1 with `config.json is not valid:\n  - git: Unrecognized key: "attribution"`
    for `config path`. With a snapshot present, the snapshot's `config.json` is put in place and `config.newer.json`
    saved. The upgrade back restores it when unchanged, and keeps both when changed.
  - These spawn PowerShell: mark the test heavy the way the suite's existing PowerShell tests are.
- **`config` suite**: tolerance. A user file with an unknown key loads, and `ignoredKeys` lists it. An unknown key
  together with a wrong type still fails. `editConfigText` keeps an unknown key. `LocalOverridesSchema` still rejects
  unknown keys.
- **`app` suite**: `updates.versions` and the new inputs are reachable on every surface (automatic once registered).
- **`layout`**: no new imports across boundaries (`host/install/rescue.ts` imports only core/shared).
- Not tested: wording, the menu rows, CI.

## 5. Order of commits (each builds, lints, and passes its suites)
1. `install.ps1`: `-List`, `-Pick`, `-Rollback`, `-Rescue`, `-Reinstall`, `-Yes`, `-UserDir`; offline switch to an
   installed version; `Stop-ProgramProcesses`; the lock; writing `update-state.json` `previous`; retention of 3;
   `hold.json`; settings snapshot, probe and set-aside; rescue copy and `sandbox-rescue.cmd`; `-Uninstall` names; the
   `# rescue-generation: 1` line; `$OldestInstallable = '1.7.0'`. Header comment and `docs/install.md` table rows.
   Install-suite tests.
2. `package.json` `files` + `scripts/install.ps1`; `host/install/rescue.ts`, `rescueShimText`; install-suite tests.
3. `host/update`: `hold.ts`, `decision.ts` (held), `release-source.ts` (`list`, `byVersion`, feed `releases`),
   `updater.ts` (`installVersion`, offline switch, rollback fallback, hold rules, rescue copy, retention);
   update-suite tests.
4. `src/host/install/settings-snapshot.ts` (snapshot, probe, set-aside, restore on release), used by the updater;
   update-suite tests for the round trip.
5. `core/config/loader.ts` tolerance, `LoadedConfig.ignoredKeys`, the start line, `editConfigText`, `config check`
   warning; config-suite tests.
6. `src/app/features/updates`: `updates.versions` query and view, `version`/`pick` inputs, held/rescue status, page
   rows; `web.run.ts` `stopOtherWebServer`; registry; `cli/manifest.ts` via the definition; `docs/commands.md`
   (`sandbox versions`, `update --version`, `--pick`), `docs/install.md` ("Rolling back, or installing an older
   version": rewrite around `sandbox versions`, `sandbox update --version`, `sandbox-rescue`, the hold and how it ends,
   settings snapshots), `README.md` one line if it lists update commands.
7. Version bump to 1.39.0 in `package.json`, `package-lock.json`, the three `native/csharp/*/AssemblyInfo.cs`,
   `CHANGELOG.md` (state plainly: 1.37.0 has the 1.38.0 launch bug; 1.36.0 or 1.38.1 are the safe targets). Then
   `npm run build` (commit `schemas/*.json`), `npm test -- --affected`, `npm run lint`, `npm run format:check`; the
   full `npm test` once before merging (gate on `ALL TESTS PASSED`).

Repo rules that apply throughout:
- No PowerShell or C# in TS strings: the installer is run by path with parameters.
- Spawn by absolute path (`SYSTEM.powershell()`, the private `node.exe`).
- Windows PowerShell 5.1 syntax in install.ps1: no `??`, no ternary, and a loop for JSON arrays (`install.ps1:517`).
- `fail(message, fix)` for every user-facing error.
- Guest text through `safeText`.
- No AI attribution in commits.

## 6. Acceptance checks the owner runs on the PC (after 1.39.0 is released)
Start from the broken state: 1.38.0 active and `sandbox.maxMemoryMb` back at 46000, so a launch fails. Note
`Get-FileHash "$env:USERPROFILE\.agent-sandbox\config.json"` first.
1. `sandbox-rescue -List`: the releases appear, 1.38.0 is marked running, and 1.37.0 installed/previous if kept.
2. Simulate "the installed version cannot start": rename `versions\1.38.0\package\dist\bin\sandbox.js` to
   `sandbox.js.off` (put it back after the check). `sandbox --version` now fails.
3. `sandbox-rescue -Version 1.36.0`. This prints the steps, possibly the settings question if `git.attribution` is
   set, and `Now on 1.36.0. Automatic updates are off until you update.`
4. Open a new terminal. `sandbox --version` prints `1.36.0 (just you, ...)`. `Get-Content <root>\install.json` shows
   `"autoUpdate": false`. `<root>\hold.json` exists. No `node.exe` from `versions\1.38.0` is running (the
   process query of section 1).
5. `sandbox launch` (or the menu) starts a sandbox. The boot says nothing about 1.38. Close it.
6. Run any `sandbox` command again the next day, or set `update-state.json` `lastCheck` 2 days back: it is still
   1.36.0 (the hold works).
7. Put `sandbox.js` back. `sandbox update --pick` and choose 1.37.0. This tests downgrade-to-downgrade and
   `previous`. Then `sandbox update --rollback` goes back to 1.36.0.
8. `sandbox update` installs the newest (1.39.0). The confirm says it ends the hold. Afterwards `sandbox --version`
   prints the newest, `hold.json` is gone, and `autoUpdate` is back to what it was before step 3.
9. The settings are intact:
   - the `config.json` hash equals the one noted at the start, or, if the settings question was answered yes in
     step 3, the file is restored to it;
   - `sandbox config show` lists the same values;
   - sign-ins still work: `sandbox account` shows them signed in.
10. A launch on the newest version works (with 1.38.1's memory fix inside).
11. The one-liner path still works with no rescue copy: delete `<root>\rescue` and run the `-Version 1.36.0`
    one-liner of section 2. Then restore with `sandbox update`.
