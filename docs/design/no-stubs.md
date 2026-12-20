# No stub features (plan)

Status: done (WP2-WP4 in 1.34.0; WP1 and WP5 in 1.36.0).

Audit 2026-11-18, top problem #20 and section 6.6 (appendix 10.19, 15.1): settings, docs and commands offer features
whose code only logs "not available yet". The owner: "There should not be stub features, can you fix them?"

This plan lists every stub (verified in the code on branch `feat/no-stubs`, 1.32.0), decides FINISH or REMOVE for
each, and cuts the work into packages for one Sonnet agent each. Follow it literally; where it says "check", read the
file before editing. Read the repo's `CLAUDE.md` first (hard rules, layout, coding standard).

## 1. The stubs

| # | Feature | What it claims | What it really does | Evidence |
| --- | --- | --- | --- | --- |
| S1 | `toolchains.android` (+ `sbx-android`) | Android SDK, platforms, NDK, CMake, licences, `sbx-android` for devices | Logs "Android SDK: not available yet"; `ensureAndroidSdk` throws; `parseRepository` returns `[]`; `sbx-android` prints "not available yet" and exits 1 | `src/guest/toolchains/mobile/android.ts:22-37`, `mobile/android-repo.ts:13-15`, `src/guest/devtools/android.ts:7`, `src/host/launch/hints/android.ts:7-9` (returns `{}`) |
| S2 | `toolchains.flutter` | Flutter from releases_windows.json, precache, Windows desktop | Logs "Flutter: not available yet" | `src/guest/toolchains/mobile/flutter.ts:8-10`, `hints/mobile.ts:7-9` |
| S3 | `toolchains.dart` | Dart SDK from dart-archive with SHA-256 | Logs "Dart: not available yet" | `src/guest/toolchains/mobile/dart.ts:7-9` |
| S4 | `toolchains.reactNative` | Android SDK + JDK, `eas-cli` | Logs "React Native: not available yet" | `src/guest/toolchains/mobile/react-native.ts:8-10` |
| S5 | `toolchains.godot` | Godot official builds (SHA-512), .NET build, export templates | Logs "Godot: not available yet" | `src/guest/toolchains/engines/godot.ts:9-11`, `hints/engines.ts:7-9` |
| S6 | `toolchains.java.kotlin` | kotlinc from JetBrains' releases | Logs "Kotlin: not available yet" (not in `NOT_READY`, so not even hidden: `config set toolchains.java.kotlin true` gives nothing) | `src/guest/toolchains/languages/kotlin.ts:7-9`, `plan.ts:151` |
| S7 | sign-in `keystore` | Android upload keystore for Gradle | Host `fromFile` fails "comes in a later version"; guest adapter returns "not available yet" | `src/host/accounts/kinds/keystore.ts:6-8`, `src/guest/accounts/kinds/keystore.ts:8-10`, `src/host/accounts/source.ts:73-78` |
| S8 | sign-in `play` | Google Play service account | same | `host/accounts/kinds/play.ts`, `guest/accounts/kinds/play.ts` |
| S9 | sign-in `expo` | `EXPO_TOKEN` for eas-cli | same | `host/accounts/kinds/expo.ts`, `guest/accounts/kinds/expo.ts` |
| S10 | sign-in `appstore` | App Store Connect `.p8` | same | `host/accounts/kinds/appstore.ts`, `guest/accounts/kinds/appstore.ts` |
| S11 | Mobile apps catalogue | "Android Studio (~3 GB)" | Empty list | `src/shared/apps/catalogue-mobile.ts:5` |

How they are hidden today: `src/shared/readiness.ts:4-9` (`NOT_READY`) hides S1-S5 from settings rows
(`src/app/features/settings/settings-rows.ts:41`), makes "auto" say "coming in a later version"
(`src/core/detect/toolchains.ts:108`) and hides S7-S10 from the Accounts list (`src/app/features/accounts/services.run.ts:76,93`).
Still exposed: the schema (`src/core/schema/toolchains.ts:191-309,357-359`, `src/core/schema/accounts.ts:31-34`),
`DEFAULTS` (`src/core/config/defaults.ts:120,130-141,154`), `config.example.json`, `schemas/*.json`, `sandbox config set`,
`sandbox account import keystore ...` (`src/cli/manifest.ts:325`, `src/app/features/accounts/services.def.ts:12-13`), and
the docs (`docs/toolchains.md:84,107,113-120`, `docs/accounts.md:14-22,32,54`, `docs/android.md`, `docs/mobile.md` (empty
headings), `docs/game-engines.md:1,4,112-114`, `docs/README.md:16,21-22`, `docs/security.md:168-169,186`,
`docs/configuration.md:393`).

Not stubs (checked, out of scope): the HCS engine (`sandbox.engine: "hcs"`) is described as "(alpha) ... starting it is
not enabled yet" in its setting text and fails clearly at launch; `storage.contained` is marked "(beta)". Both say what
they are; leave them. The `godot` app in the apps catalogue (`src/shared/apps/catalogue.ts:530-538`) works.

## 2. Decisions

| # | Decision | Why (one line) |
| --- | --- | --- |
| S1 Android SDK + `sbx-android` | REMOVE | Large (repository XML, sdkmanager, licences, NDK, device bridge) and of doubtful use without an emulator; Unity installs its own Android module. |
| S2 Flutter | REMOVE | Flutter projects with plugins need symlinks (`windows/flutter/ephemeral/.plugin_symlinks`), which the mapped workspace refuses; without Android it is little more than a 1 GB download. |
| S3 Dart | FINISH | Small: one zip with a published SHA-256, same shape as Go. |
| S4 React Native | REMOVE | Without the Android SDK it is only `eas-cli`, which `toolchains.node.globalPackages` already gives. |
| S5 Godot | FINISH | Medium, useful for game work (project-pinned version, .NET build, templates); the official builds publish SHA512-SUMS. |
| S6 Kotlin | FINISH | Small: one GitHub release zip whose API digest gives the SHA-256. |
| S7 keystore, S8 play | REMOVE | They serve only the removed Android toolchain. |
| S9 expo, S10 appstore | REMOVE | They serve only the removed React Native / Flutter toolchains (iOS cannot build on Windows anyway). |
| S11 Mobile apps | REMOVE | An empty catalogue file. |

When this plan is done, `src/shared/readiness.ts` and `src/guest/toolchains/not-yet.ts` are gone, and nothing in
`src/` says "not available yet" or "later version" about a feature.

## 3. Removed settings keep loading

Every config is a zod `strictObject` (`src/core/schema/config.ts`); `loadConfig` (`src/core/config/loader.ts:43-95`)
merges the files over `DEFAULTS` and validates, so a user file that still has `toolchains.android` would fail with
"toolchains.android is not allowed here". So the removal comes with:

1. **`src/core/config/retired.ts`** (new, pure, no lodash so the local-config code can use it too):
   ```ts
   /** Settings removed in 1.33 (docs/design/no-stubs.md): old files that still have them load; the value is ignored. */
   export const RETIRED_SETTINGS: readonly (readonly string[])[] = [ ['toolchains','android'], ... ] as const;
   /** A copy of a parsed settings file without the retired settings (anything else is returned as it is). */
   export function dropRetired(raw: unknown): unknown
   ```
   `dropRetired` deep-copies plain objects only along the retired paths (`structuredClone` the input, then delete each
   path where every parent is a plain object). It never throws on odd input.
2. Call it on the raw file text's parse result in three places: `readMachineConfig` (`loader.ts:43`, before
   `mergeConfig`), `loadConfig` (`loader.ts:95`, the user file), and the `.sandbox-config.json` reader in
   `src/core/local-config/overrides.ts` (around line 14, before `LocalOverridesSchema.safeParse`). The approval hash
   is taken over the file's bytes, so stripping after reading does not change approval; check that in `overrides.ts`/
   the trust code and do not hash the stripped object.
3. Check `sandbox config import` and `config set` (grep `validateConfig` and `readJsonc` under `src/cli/` and
   `src/app/features/settings/`): every place that reads a settings FILE and validates it runs `dropRetired` first.
4. **Migration** `src/host/migrate/migrations/retired-settings.ts` (pattern: `clipboard-mode.ts`): id
   `2026-12-retired-settings`, `introducedIn` = the version the first package ships in, scope `user`,
   `needsIdleSandbox: false`, summary "Removes settings of features that were never available (Android, Flutter, React
   Native, four app-store sign-ins).". `applies` = the user file has any `RETIRED_SETTINGS` path (`_.has`); `run` =
   `removeValues(ctx.configPath, presentPaths, 'removed (never available)', note)` from `config-file.ts`. Append it last
   in `src/host/migrate/registry.ts` (never reorder). The list it removes is read from `RETIRED_SETTINGS` at run time,
   so later packages only extend that list.
5. Tests (suite `config` or wherever `validateConfig`/migrations are tested; grep `clipboardMode` in `src/selftest/`):
   a user file with `toolchains.android.enabled: true` and `accounts.expo.share: true` loads; the result has neither
   key; a `.sandbox-config.json` with `toolchains.reactNative` parses; the migration removes the keys and keeps a
   comment in the file; `dropRetired` on `null`, a string and an array returns it unchanged.

## 4. Work packages

Order: **WP1 first** (it adds `retired.ts`). WP2, WP3, WP4 can then run in parallel (separate branches from WP1's
merge). **WP5 last.** Each package is one commit on its own branch, ends with the checks in section 5, and adds one
line under `## Unreleased` in `CHANGELOG.md`. Do not bump `package.json`'s version (the coordinator does at merge).

### WP1 - Remove Android, Flutter, React Native, the four sign-ins, sbx-android (REMOVE; S1, S2, S4, S7-S11)

Retired settings for `RETIRED_SETTINGS`: `toolchains.android`, `toolchains.flutter`, `toolchains.reactNative`,
`accounts.keystore`, `accounts.play`, `accounts.expo`, `accounts.appstore`.

Delete files:
- `src/guest/toolchains/mobile/android.ts`, `android-repo.ts`, `flutter.ts`, `react-native.ts` (keep `dart.ts` for
  WP2; WP2 moves it).
- `src/guest/devtools/android.ts`; `src/host/launch/hints/android.ts`.
- `src/{host,guest}/accounts/kinds/{keystore,play,expo,appstore}.ts`.
- `src/shared/apps/catalogue-mobile.ts` (and its import/spread in `src/shared/apps/catalogue.ts`; grep `MOBILE_APPS`).
- `docs/android.md`, `docs/mobile.md`; `src/selftest/android.test.ts` (and its entry in `src/selftest/index.ts`).
  Keep `src/selftest/mobile.test.ts` for now only if it covers Dart after WP2; otherwise delete it too and let WP2 add
  Dart tests to `toolchains.test.ts`. Decide: delete it here, WP2 tests go in `toolchains.test.ts`.

Edit:
- `src/core/schema/toolchains.ts`: drop the `android`, `flutter`, `reactNative` objects (lines ~252-295, 303-309).
  Change Godot's description: no "Android" (it has none).
- `src/core/config/defaults.ts:130-141`: drop the three; `config.example.json`: drop the same blocks (the self-test
  checks it equals `DEFAULTS`).
- `src/core/detect/toolchains.ts`: drop `android`, `flutter`, `reactNative` from `MARKERS` (keep `dart: []` for WP2),
  `'android'` from `LICENSED_TOOLCHAINS` (this also removes `toolchains.android.acceptLicense` from the never-looser
  list in `src/core/local-config/overrides.ts:74`, automatically), and in `applyImplications` (lines 149-159) the
  flutter / reactNative / android lines. Rewrite its doc comment (no Android, no Flutter).
- `src/guest/toolchains/plan.ts`: drop the imports (37-45 for these three) and the steps "Android SDK", "Flutter",
  "React Native"; drop `const android` (line 63); remove `'Android SDK'` from the `after` lists of Unity and Godot;
  the comment at line 64 loses "Flutter desktop".
- `src/guest/toolchains/native/vs-request.ts:2,23,43,58-60`: drop the Flutter user (only `unreal`, `unity` remain);
  fix the comments.
- `src/guest/devtools/devtool.ts`: `DevToolName = 'steam' | 'fivem'`; delete `notAvailableYet` there; header comment
  without sbx-android. `devtools/registry.ts`: drop `androidTool`. Comments in `guest/boot/boot.ts:112` and
  `guest/entries/tool.ts:1`.
- `src/host/launch/hints/index.ts`: drop `androidHints`; `hints/mobile.ts` stays a stub until WP2 replaces it (WP2
  renames it) - to keep WP1 free of stubs, delete `mobileHints` here and let WP2 add `dartHints`.
- Accounts: `src/shared/accounts/kinds.ts` - drop the four from `SERVICE_KINDS` and `SERVICE_SPECS`; `ToolchainUser`
  and `USED_BY` lose `android`, `flutter`, `reactNative` (check whether `godot` and `dotnet` are used by any spec: no
  spec uses them today; keep the type as `'unreal' | 'steam' | 'unity' | 'fivem'` if nothing else needs more, and fix
  `USED_BY` to match); delete `ANDROID_USERS` and the android branch in `serviceWanted` (line ~309).
  `src/shared/accounts/payloads.ts:73-114,165-168`: drop the four payload schemas and `PAYLOADS` entries.
  `src/core/schema/accounts.ts:31-34`: drop the four; fix the `.describe` text (no "app signing").
  `src/guest/accounts/adapters.ts`, `src/host/accounts/sources.ts`: drop the four. Delete `notAvailableYet` in
  `src/guest/accounts/adapter.ts:43-46` and `src/host/accounts/source.ts:72-78` and its export in
  `src/host/accounts/index.ts:7`.
  `src/app/features/accounts/services.def.ts:12-13` and `src/cli/manifest.ts:325`: the service list text without the
  four (better: build `SERVICE_NAMES_TEXT` from `SERVICE_KINDS` so it cannot drift; the manifest uses it).
  `src/app/features/settings/categories.def.ts:94-103`: drop `android`, `flutter`, `reactNative`, `keystore`, `play`,
  `expo`, `appstore` labels.
- Check the saved-sign-in store (`src/host/accounts/store.ts`, `leases.ts`): if it parses entries with
  `z.enum(SERVICE_KINDS)`, make an entry of an unknown kind be skipped, not fail the whole file (none can exist, since
  saving them always failed, but a hand-edited file must not break Accounts).
- `src/shared/readiness.ts`: `toolchains: ['godot', 'dart']`, `kinds: []` (kept until WP5 so WP2/WP4 can each delete
  their entry).
- Tests: fix every compile error in `src/selftest/` (`pc-installs.test.ts:120-165` Flutter/Android implication cases
  go; `persisted-installs.test.ts:495-506`; `service-accounts.test.ts:599`; `menu-screens.ts:77-78` fixture uses
  `usedBy: ['flutter']` -> use `['unity']`; `agents-web.test.ts:222` -> `usedByText(['unreal', 'unity'])`;
  `unity.test.ts` mentions). Add the section 3 tests. Add: `plan()` with every toolchain on has no step named "Android
  SDK", "Flutter" or "React Native"; `SERVICE_KINDS` has none of the four.
- Docs: `docs/README.md` rows 21-22 go; `docs/toolchains.md:84` (VS shared with Unity only), `:107` (licensed: Unity,
  FiveM), table rows 116-117 go, line 120 rewritten; `docs/accounts.md` rows 14-17, the paragraph at 22, the example
  at 32 and the keystore clause at 54 go; `docs/security.md:168-169,186`; `docs/configuration.md:393` ("Epic, Steam,
  Unity, a FiveM server key, Perplexity"). `docs/unity.md:42`: "(also the Android SDK)" means Unity's own module: write
  "(Unity's own Android SDK and JDK)" after checking `unity.ts` installs it through the Hub module.
- Section 3 (retired.ts, loader, overrides, migration, tests).
- CHANGELOG: "**No unfinished features.** Android SDK, Flutter, React Native and the Android keystore, Google Play,
  Expo and App Store Connect sign-ins were listed but never worked: they are removed. Old settings files that still
  name them load as before (the values are dropped)."

Pitfalls: `src/shared/accounts/*` is imported by the web bundle (pure, no Node built-ins); guest code may import
`accounts/*` but not `daemon/accounts`. `npm run build` regenerates `schemas/*.json`: commit them. The `app` suite
fails if an operation loses a surface; removing kinds changes no operation. `ui-text.test.ts:54` bans "not available
yet" in UI text: keep it.

### WP2 - Finish Dart (FINISH; S3)

Behaviour: `toolchains.dart` (`enabled`, `version`: "stable", "beta" or "3.5.4") installs the Dart SDK into
`C:\AgentData\tools\dart\<version>`, `dart` on PATH, `PUB_CACHE` on the data disk.

Verified sources (2026-12-16):
- Latest of a channel: `https://storage.googleapis.com/dart-archive/channels/<stable|beta>/release/latest/VERSION`
  returns JSON `{"date":"2026-12-15","version":"3.14.4","revision":"..."}`.
- The zip: `https://storage.googleapis.com/dart-archive/channels/<channel>/release/<version>/sdk/dartsdk-windows-<x64|arm64>-release.zip`,
  its checksum at the same URL + `.sha256sum`, one line `<64 hex> *dartsdk-windows-x64-release.zip`.
- A pinned version's channel: "beta" when the version contains `-` and `.beta`, "dev" when `.dev`, else "stable".

Files:
- Move `src/guest/toolchains/mobile/dart.ts` to `src/guest/toolchains/languages/dart.ts` (delete the `mobile/` folder
  if empty). Write it like `languages/go.ts`: `dryRun` log; `resolveCached('dart:' + config.version, ...)` (fetch
  `VERSION` with `fetchJson` for a channel, take a pinned version as it is); `tool('dart', version)`; when
  `bin\dart.exe` is missing, `fetchText` the `.sha256sum`, take the first 64-hex token, then
  `downloader.archive(zipUrl, root, { sha256, locate: 'bin/dart.exe', fileName })` (check `locate` semantics in
  `shared/download/archive.ts`: the zip has a top `dart-sdk\` folder). Vars `PUB_CACHE = tool('dart-pub-cache')`,
  `DART_SUPPRESS_ANALYTICS=true`; `env.prepend.push(<root>\bin, <PUB_CACHE>\bin)`; summary `'dart: ' + version` (no
  process spawn needed). Pure helpers in `src/core/detect/versions.ts` (guest may import it): `dartChannelOf(version)`
  and `parseSha256Sum(text)`.
- `plan.ts`: import from the new path; step `{ name: 'Dart', enabled: wanted(config.dart.enabled, 'dart'), install }`
  unchanged otherwise.
- Detection: `MARKERS.dart` stays `[]`; new `src/host/launch/hints/dart.ts` exporting `dartHints(root, settings)`:
  if `settings.dart.enabled === 'auto'` and `<root>\pubspec.yaml` is a regular file (lstat, no links) of at most 256 KB,
  read it; if it does NOT match `/^\s+sdk:\s*flutter\s*$/m` return `{ dart: 'pubspec.yaml' }`, else `{}`. Register it in
  `hints/index.ts`. Header comment like `hints/fivem.ts`.
- Schema text `src/core/schema/toolchains.ts` Dart: keep, make the marker text "a pubspec.yaml (not a Flutter one)".
- Remove `'dart'` from `NOT_READY.toolchains`. Check `src/guest/toolchains/catalogue.ts` and `persisted.ts` /
  `kept-caches.ts` for how tool folders are listed and cleaned (Go's `go-path`, `go-cache` entries): add `dart` and
  `dart-pub-cache` the same way.
- Tests (`toolchains.test.ts`): `dartChannelOf('3.5.4') === 'stable'`, `('3.6.0-216.1.beta') === 'beta'`;
  `parseSha256Sum` of the real line above; `dartHints` on a temp folder with a plain pubspec (hint), a Flutter pubspec
  (none), a 300 KB pubspec (none); `plan()` with dart on has a "Dart" step. Docs: `docs/toolchains.md` gets a Dart row
  (what it installs, marker); CHANGELOG line.

### WP3 - Finish Kotlin (FINISH; S6)

Behaviour: `toolchains.java.kotlin: true` installs kotlinc into `C:\AgentData\tools\kotlin\<version>`, on PATH.

Verified source (2026-12-16): GitHub `JetBrains/kotlin`, latest release `v2.5.0`, asset `kotlin-compiler-2.5.0.zip`
with API `digest` `sha256:...` (also a `.zip.sha256` asset). `githubAsset` (`src/shared/download/github.ts`) returns
the sha256 from the digest and falls back to the release page on a rate limit.

Files:
- `src/guest/toolchains/languages/kotlin.ts`: `setupKotlin(env, ctx)` -> `dryRun` log; `resolveCached('kotlin:latest',
  ...)` of `githubAsset('JetBrains/kotlin', /^kotlin-compiler-\d+\.\d+\.\d+\.zip$/)` (version from the name, with a pure
  `kotlinVersionOf(name)` in `core/detect/versions.ts`); refuse an asset whose `sha256` is null when
  `downloader` requires checksums (the downloader already does: pass `{ sha256 }`); `downloader.archive(url, root,
  { sha256, locate: 'kotlinc/bin/kotlinc.bat', fileName })`; `env.prepend.push(<root>\kotlinc\bin)` (adjust to where
  `locate` puts the files); `env.vars.KOTLIN_HOME`; summary `'kotlin: ' + version` (do not run kotlinc: a JVM start is
  slow). The step stays `after: ['Java']` (kotlinc.bat needs `JAVA_HOME`).
- Do not spawn by bare name; nothing here spawns at all.
- Add `kotlin` to the tools-folder bookkeeping like Go (see WP2's note).
- Tests: `kotlinVersionOf('kotlin-compiler-2.5.0.zip') === '2.5.0'`, null for the `.spdx.json` and
  `-embeddable-` names; `plan()` with java on and kotlin true has a Kotlin step after Java. Docs: `docs/toolchains.md:118`
  stays (now true). CHANGELOG line.

### WP4 - Finish Godot (FINISH; S5)

Behaviour: `toolchains.godot` installs the Godot version the project asks for (or a pinned one) into
`C:\AgentData\tools\godot\<version>[-mono]`, self-contained (`_sc_`), `godot` on PATH (the console build), optional
export templates, optional .NET build.

Verified source (2026-12-16): GitHub `godotengine/godot-builds`, latest tag `4.8-stable`, assets
`Godot_v4.8-stable_win64.exe.zip`, `Godot_v4.8-stable_mono_win64.zip`, `Godot_v4.8-stable_export_templates.tpz`,
`Godot_v4.8-stable_mono_export_templates.tpz`, `SHA512-SUMS.txt`
(`https://github.com/godotengine/godot-builds/releases/download/<v>-stable/<asset>`). The win64 zip holds
`Godot_v<v>-stable_win64.exe` and `Godot_v<v>-stable_win64_console.exe`; the mono zip holds a folder
`Godot_v<v>-stable_mono_win64\` with both exes and `GodotSharp\`. Check these names on the real zip once (download to
the scratchpad, list it) before writing `locate`.

Files:
- Pure, in `src/core/detect/versions.ts` (guest may import it):
  `godotVersionOf(projectGodotText)`: from `config/features=PackedStringArray("4.3", "C#", ...)` the first
  `\d+\.\d+(\.\d+)?` string, else null (bounded regex: match the one line, `^config\/features=PackedStringArray\(([^)]{0,500})\)`, multiline).
  `pickGodotAsset(sumsText, version, mono, what: 'editor' | 'templates')` -> `{ name, sha512 } | null` from the
  `SHA512-SUMS.txt` lines (`<128 hex>  <name>`).
- `src/guest/toolchains/engines/godot.ts`:
  - version: `config.version === 'project'` -> read `<projectWorkspace()>\project.godot` (lstat, regular file, <= 1 MB)
    and `godotVersionOf`; else the latest stable tag from `githubAsset`/`latestGithubTag` on `godotengine/godot-builds`
    (strip `-stable`); a pinned "4.3" as it is. Cache with `resolveCached('godot:' + ...)`.
  - mono: `config.dotnet === true`, or `'auto'` and the project root has a `*.csproj` (bounded readdir, first 2000
    entries). The .NET SDK comes from the dotnet toolchain: in `core/detect/toolchains.ts` the implication already
    turns dotnet on for `dotnet === true`; extend it: when `result.godot.on` and `settings.godot.dotnet === 'auto'`
    and a hint says the project has C#, imply dotnet. Do that through `src/host/launch/hints/engines.ts`:
    `engineHints(root, settings)` returns `{ dotnet: "Godot's C# build" }` when `project.godot` and a `*.csproj` are
    both at the root and `settings.godot.dotnet !== false` (replace its stub body; keep the bounded/no-links rules).
  - install with `ensurePersisted({ name: 'godot', version: version + (mono ? '-mono' : ''), needBytes: 300 MB (+1.3 GB
    with templates), marker: the console exe's relative path, what: 'Godot ' + version, keepVersions:
    config.keepVersions }, async (staging) => ...)`: fetch `SHA512-SUMS.txt` with `fetchText`, `pickGodotAsset`, then
    `downloader.archive(url, staging, { sha512, locate: <console exe>, fileName })`; write an empty `_sc_` next to the
    exe (self-contained: settings go to `editor_data\` beside it, on the data disk).
  - export templates when `config.exportTemplates`: the `.tpz` is a zip with a `templates\` folder; verify its sha512,
    extract its contents to `<exe dir>\editor_data\export_templates\<version>.stable[.mono]\`. Do it inside the same
    `ensurePersisted` install when templates are wanted, and also afterwards when the folder exists but templates are
    missing (check the folder; download only then).
  - PATH: a `godot.cmd` in the version folder: `@"%~dp0<console exe>" %*` written by `fs.writeFileSync` (CRLF), and
    `env.prepend.push(versionDir)`; `env.vars.GODOT_BIN` = the GUI exe. Summary `'godot: ' + version + (mono ? ' (.NET)' : '')`.
  - No GPU: copy Mesa's DLLs next to the exe as `src/guest/apps/after-install.ts:49-53` does for apps with
    `needs: ['mesa']` (move that into a shared helper in `guest/toolchains/native/mesa.ts` and use it from both), and make
    the Godot step `after: ['Mesa']` if Mesa is a step (check `plan.ts` for `setupMesa`'s step name and condition; turn
    it on when godot is on, like apps do).
  - `plan.ts`: the Godot step `after: ['.NET']` (Android SDK is gone after WP1), `background:` like Unity's for a first
    install if `ToolCtx`/`deferHeavy` allows (optional; skip if it adds risk).
  - Apps: when the godot toolchain is on, the `godot` app is skipped (`src/guest/apps/app-installer.ts`; log one line
    "Godot comes from toolchains.godot").
- Remove `'godot'` from `NOT_READY.toolchains`.
- Schema text: Godot's `enabled` description stays; `dotnet` text: "true, false, or \"auto\" = when the project has a
  .csproj next to project.godot".
- Tests (`toolchains.test.ts` or a new `godot.test.ts` registered in `selftest/index.ts`): `godotVersionOf` on a real
  4.x `project.godot` snippet (`config/features=PackedStringArray("4.3", "Forward Plus")` -> "4.3"), on one with "C#",
  on a file with no features line (null), on a 600-char features line (null, bounded); `pickGodotAsset` on a 3-line
  SUMS text for editor/mono/templates; `engineHints` on temp folders (project.godot + Game.csproj -> dotnet hint; no
  csproj -> none). `plan()` with godot on has the Godot step after .NET.
- Docs: `docs/game-engines.md` title "Unreal engines and Godot" stays; line 4 drops "Godot comes in a later version";
  the `## Godot` section says what is installed, where, `godot` / `godot --headless --export-release ...`, the
  `_sc_` editor data, the settings (version, dotnet, exportTemplates, keepVersions), no GPU = Mesa. `docs/README.md:16`
  drops "(coming)". `docs/toolchains.md:113` row stays. CHANGELOG line.

### WP5 - Delete the readiness gate (cleanup)

After WP2-WP4 merge, `NOT_READY` is `{ toolchains: [], kinds: [] }`. Then:
- Delete `src/shared/readiness.ts` and `src/guest/toolchains/not-yet.ts`.
- `src/app/features/settings/settings-rows.ts:10,41`, `src/core/detect/toolchains.ts:5,108`,
  `src/app/features/accounts/services.run.ts:29,76,93`: remove the checks. `ServiceRow.ready`
  (`services.def.ts` / the web and menu renderers): if only used to hide rows, drop the field; check the web
  (`web/`) for `ready` before removing.
- Tests: `fivem.test.ts:9,61`, `unity.test.ts:12,442`, `menu-coverage.test.ts:11,65`, `pc-installs.test.ts:26,128-165`
  (the hide/restore hack goes), `persisted-installs.test.ts:43,495-506`, `service-accounts.test.ts:53,599`.
- Add a guard test (suite `layout` or `ui-text`): no file under `src/` (excluding `selftest/`) contains
  `notAvailableYet` or the words "not available yet" / "in a later version"; every `ToolchainsSchema` key with an
  `enabled` field has a step in `plan()` whose install is not a no-op (simplest: every key in `AUTO_TOOLCHAINS` appears
  as a `plan()` step name map; keep a small name table).
- Docs: `docs/design/gamedev-platforms.md` and `docs/design/work-plan-2026-11.md` mention P6/P7: add one line at the
  top of each: "Android, Flutter, React Native and their sign-ins were removed (docs/design/no-stubs.md)."
- Delete this plan's checklist items from the audit file only if the coordinator asks (the audit file lives in the
  main repo, not this worktree).

## 5. Acceptance checks (every package)

- `npm run build` passes; `schemas/*.json` regenerated and committed.
- `npm test` prints `ALL TESTS PASSED` (run once more before calling a live-test failure real). For a quick loop:
  `npm test -- config,toolchains,app,layout` plus the suites you touched.
- `npm run lint` and `npm run format:check` pass.
- `config.example.json` equals `DEFAULTS` (the self-test checks).
- Search (Grep tool, paths `src/` `docs/` only) for the removed names: `android`, `flutter`, `reactNative`,
  `keystore`, `appstore`, `expo`, `'play'`, `sbx-android`: what is left is Unity's Android module, the jadx/apktool app
  text, the `godot` app, or XMP/EXPO in troubleshooting.
- `node dist/cli/index.js config get toolchains.android` (inside the sandbox this runs) says the setting does not exist;
  a temp config file with `"toolchains": {"android": {"enabled": true}}` passed by `--config` loads (`config get
  toolchains.node`).

## 6. Rules to keep in mind (from CLAUDE.md)

- Features live in `src/app`; surfaces only render. No new operation is needed here.
- Guest code imports from core only `core/types.ts`, `core/schema/**`, `core/detect/{toolchains,versions}.ts`,
  `core/util/errors.ts`: put the pure version helpers in `core/detect/versions.ts`, not elsewhere in core.
- Host code never imports guest files outside the allowed list (`toolchains/catalogue`, `toolchains/persisted`, ...).
- No PowerShell or C# in TypeScript strings; the `godot.cmd` shim is a cmd file body, which the repo already writes
  this way in `guest/boot/boot.ts` (sbx-*.cmd).
- Never spawn by bare name: none of these packages needs to spawn; if one does, use the absolute exe path.
- Boot code that waits uses async calls (`fetchJson`, `downloader`); acquire pools at the leaf only (the downloader
  does).
- Projects are hostile: hints read files lstat-checked, size-bounded, no links, bounded walks.
- Mapped folders refuse rename-over and symlinks: `ensurePersisted` stages and moves; do not unpack to %TEMP% and move
  into `C:\AgentData`.
- Host Node may be 22.0.0: no newer APIs.
