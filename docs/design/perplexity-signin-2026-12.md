# Perplexity desktop app: sign-in from the PC, kept between sandboxes (2026-12)

Status: design, not built. Base: master after 1.37.0 (which carries `fix/perplexity-app`). Owner's ask: "get my sign
in to carry over from the desktop ... Ensure it fully works on new sandbox launch", choosing "Both, I want to copy it
from my PC but maintain between if needed".

## 1. Summary

- **The app does not keep its sign-in in cookies.** It is an Electron shell (`app\Perplexity.exe`) around a Rust
  sidecar (`app\resources\native\bin\appserver.exe`). The sidecar signs in (`computerRPC.auth_*`) and keeps the tokens
  in the **Windows Credential Manager** through the Rust `keyring` crate 3.6.3. Account display data goes in
  `auth-accounts.json` in the app data folder. Section 2 has the evidence.
- **What follows from that:**
  - The repo's current reason ("cookies sealed with DPAPI, so they cannot be copied") is the wrong mechanism.
  - The current `accounts.perplexityapp.share` path (perplexity.ai cookies over CDP) **very probably keeps nothing that
    signs in**. The renderer runs on `http://perplexity.localhost/`, and the only perplexity.ai cookie in an unsigned
    app is `__cf_bm`, which the allow-list drops.
  - So this package must replace the keep-between-sandboxes path too, not only add a PC copy.
- **A copy from the PC is plausible but not proven.**
  - Credential Manager hands a generic credential's plain bytes to any program of the same Windows user. On the PC the
    host (running as the owner) can read them with `CredReadW`, with no DPAPI unwrapping and no app-bound key.
  - In the sandbox the guest writes them back with `CredWriteW`, and Windows seals them for the sandbox user.
  - I checked here that the package's processes see the same user vault as programs outside it (2.4). So a guest
    helper outside the package can seed the app.
  - It cannot be proven here: this sandbox has no signed-in app, and the owner's credentials are not available.
    **Step 0 of the package is a names-only discovery on the PC**, and it gates the build.
- **Opt-in:** new setting `accounts.perplexityapp.fromPc` (default false; in `OFF_IS_SAFER`). It only acts with
  `accounts.perplexityapp.share` on.
- **Biggest risk: refresh-token rotation.** If Perplexity rotates refresh tokens and detects reuse, a sandbox renewing
  the PC's token may sign the PC app out (or both). Acceptance checks the PC app after two launches. If it is signed
  out, `fromPc` ships as "copy once", or not at all (section 7).

## 2. Findings (this sandbox, 2026-12-20, package `PerplexityAI.PerplexityApp_2026.12.23785.0_x64__3jh4kjrg4dzr2`)

### 2.1 The package

- **Identity:** `AppxManifest.xml`: `Identity Name="PerplexityAI.PerplexityApp"`,
  `Publisher="CN=8FB64E05-C798-4941-B93C-0027DCE83E56"`. PFN `PerplexityAI.PerplexityApp_3jh4kjrg4dzr2`. One
  application, `ai.perplexity.PerplexityPersonalComputer.Electron`, `Executable="app\Perplexity.exe"`, full trust.
- **Capabilities:** `runFullTrust`, `allowElevation`, microphone, webcam, location. Protocols `perplexity-app:` and
  `perplexity-copilot-key:`. An app URI handler for `perplexity.ai`. An execution alias `perplexity-native-host.exe`
  (the Comet bridge).
- **Version:** `app.asar` `package.json`: `"name":"perplexity","productName":"Perplexity","version":"26.12.1"`. In
  `releaseChannel-*.js`, `APP_NAME` is `"Perplexity"` (stable).
- **Native binaries** in `app\resources\native\bin`: `appserver.exe` (220 MB, Rust), `perplexity-device-verification.exe`
  (TPM), `pplx-sandbox-setup.exe` and `pplx-sandbox-svc.exe` (Local Mode), `browser-import-worker.exe`, and others.

### 2.2 Where the sign-in lives

**Electron main** (`app.asar` `/main/main-DT8o3wnV.js`):

- The user data folder is `userDataPath = process.env.PERPLEXITY_XPLAT_ELECTRON_USER_DATA_PATH ??
  deepLinkUserDataPathFromArgv(process.argv)`, so `--user-data-dir=` is honoured. Otherwise it is Electron's default,
  `%APPDATA%\Perplexity`, which for an MSIX app is redirected to
  `%LOCALAPPDATA%\Packages\PerplexityAI.PerplexityApp_3jh4kjrg4dzr2\LocalCache\Roaming\Perplexity`.
- The sidecar is started with `--app-data-dir <userDataPath>`. Observed here:
  `appserver.exe --app-data-dir C:\...\scratchpad\pplx-probe`.
- Sign-in is entirely RPC to the sidecar: `auth_request_email_otp`, `auth_verify_email_otp`, `auth_start_pkce_login`,
  `auth_start_sso_login`, `auth_refresh_session`, `auth_revalidate_session`, `auth_logout`, `auth_switch_account`,
  `auth_sign_out_all` ...
- The main bundle has no `safeStorage`, `encryptString`, `accessToken`, `refreshToken` or `session-token`. Its cookie
  calls only touch `pplx.visitor-id`, `pplx.session-id` (an analytics UUID) and the locale cookie on
  `http://perplexity.localhost/`.
- In-app browser tabs use partitions `persist:browser-<64 hex>`: the user's browsing, not the app sign-in.

**Sidecar** (`appserver.exe`, strings):

- Sources `pplx/rust/libs/computer/account-session/auth/vault/keyring_auth_vault.rs`,
  `.../vault/keyring_device_identity_vault.rs`, `.../vault/environment_device_identity_vault.rs`,
  `.../auth/session_token_provider.rs`, `.../vault/account_cache.rs`.
- Crate `crates__keyring-3.6.3`. Imports `CredReadW`, `CredWriteW` and `CredDeleteW`, and the string
  `Windows Credential Manager`.
- No `CryptProtectData`, `NCrypt*` or Platform Crypto Provider in the sign-in code.
- Vault key names next to the vault code: `auth/session`, `auth/accounts`, `auth/account/` (one per account id),
  `auth/clear-pending`, `device/identity`. Fields `account_ids`, `active_id`, `jwt`, `origin`.
- Structure `SavedSignIn` with 7 elements: `device`, `access_token`, `expires_at`, `refresh_token`, `renew_at`,
  `refresh_sent`, `signed_out`.
- Messages: "failed to persist sign-out; credentials may remain in secure storage", "cached auth session has an
  unparsable expiry, not restoring it", "auth accounts unavailable; nothing cached", "the OS keyring is unavailable".
- App data file names listed together: `user-settings.json device-authorizations.json auth-accounts.json analytics.db
  browser agent-broker legacy-migration-report.json`, and `auth-accounts.json agent-broker device-key.json`.
- Local Mode keeps its own database key in the keyring under service `ai.perplexity.desktop`
  (`local-mode-sqlcipher-key`, `PRAGMA cipher_compatibility = 4`). It is not part of the sign-in.
- Candidate keyring service names: `ai.perplexity.PerplexityPersonalComputer` (next to the AUMID code) and
  `ai.perplexity.desktop`.

**keyring 3.6.3 on Windows** (`src/windows.rs`, fetched):

- The target name is `format!("{user}.{service}")`, for example `auth/session.ai.perplexity.PerplexityPersonalComputer`
  (this name is an inference).
- `CRED_TYPE_GENERIC`, `CRED_PERSIST_ENTERPRISE`, comment `keyring v3.6.3`.
- `set_password` stores UTF-16LE; `set_secret` stores raw bytes.
- The blob is at most `CRED_MAX_CREDENTIAL_BLOB_SIZE` (2560 bytes). A long JWT session is therefore either split over
  several targets or kept short. The discovery must count them.

**Unsigned app here** (`--user-data-dir` probe, then CDP):

- The cookie jar has only `.perplexity.ai __cf_bm` and `perplexity.localhost pplx.metadata`.
- `Network/Cookies` in the earlier profile holds 0 rows, so there is no cookie session.
- `Local State` has `os_crypt.encrypted_key` starting `RFBBUEk` (`DPAPI`, v10), with no `app_bound_encrypted_key`.
  That key only protects cookies, and cookies do not carry the sign-in.
- Before sign-in, `cmdkey /list` shows no Perplexity target, and no `auth-accounts.json` is written.
- The window is `http://perplexity.localhost/desktop-signin`: Google, Apple, email, SSO.

### 2.3 TPM and device identity

- `perplexity-device-verification.exe` imports `Tbsip_Submit_Command`, `NCryptOpenStorageProvider`,
  `NCryptCreatePersistedKey`, and has strings "Perplexity.DeviceAttestation.AK.v1", "quote PCR profile".
- Its RPC is `device_attestation_validate_campaign`, `_redeem`, `_open_checkout`, plus
  `device-attestation/hp/signals.rs`. This is device attestation for offers (HP and campaigns), not sign-in.
- "TPM device attestation is unavailable" is a handled state. Windows Sandbox has no TPM, so the offer cannot work
  there; that does not matter for sign-in.
- **Open question for step 0: does `device/identity` bind the session?** `SavedSignIn` carries a `device` field. The
  identity vault is the keyring, not NCrypt, so it is copyable.
  - If the server ties refresh to that device identity, the copy must include `device/identity` too.
  - The sandbox then acts as the same device as the PC. That raises the rotation risk; it does not lower it.

### 2.4 The package sees the user's Credential Manager (experiment)

- **Setup:** `cmdkey /generic:sbxprobe/test.ai.example` outside the package, then
  `Invoke-CommandInDesktopPackage -PackageFamilyName PerplexityAI.PerplexityApp_3jh4kjrg4dzr2 -AppId
  ai.perplexity.PerplexityPersonalComputer.Electron -Command cmd.exe /c cmdkey /list > <scratch file>`.
- **Result:** inside the package, `LegacyGeneric:target=sbxprobe/test.ai.example` is listed. Full-trust MSIX processes
  share the user's vault, so a guest helper outside the package can seed the app.
- The probe credential was deleted afterwards.

### 2.5 Public information

Nothing official says where the Windows app keeps its sign-in.

- Perplexity's help centre says Comet keeps saved website passwords in Credential Manager
  ([Comet password manager](https://www.perplexity.ai/help-center/comet/en/articles/11629602-using-the-built-in-password-manager-safely),
  [local data](https://www.perplexity.ai/help-center/comet/hi/articles/11740986-local-data-device-storage)). That is
  Comet's site passwords, not the app's account.
- A third-party usage tracker read the macOS app's HTTP cache
  ([OpenTokenUsage PR](https://github.com/PowerUserZ/OpenTokenUsage/pull/1)). That was an older app on macOS.
- The binaries in 2.2 are the evidence for this version.

### 2.6 What could not be checked here

- These are all unknown until step 0:
  - the exact target names and how many there are;
  - whether the blobs fit 2560 bytes;
  - whether `auth-accounts.json` is needed to restore the session;
  - whether the server accepts a session used from a second machine;
  - whether refresh tokens rotate.
- A `cdb` breakpoint on `advapi32!CredReadW` at sidecar start would print the target names the app asks for. It was
  not run, because the sidecar is started by the packaged app and attaching in time needs a debugger harness. It is
  listed as a fallback in step 0.

## 3. "Desktop mode"

- Nothing in this repo or in the app is called "desktop mode". The nearest is Perplexity's **Local Mode**:
  `local_mode_set_enabled`, and "authentication required for Local Mode".
- Local Mode needs an agent sandbox that `pplx-sandbox-setup.exe` provisions. That means a `PerplexitySandboxSvc`
  service as LocalSystem, local accounts and groups (`NetUserAdd`, `NetLocalGroupAdd`), and the
  `SeInteractiveLogonRight` LSA right. It ends in `ProvisionedRebootRequired` or "Local Mode cannot be enabled because
  an agent sandbox is unavailable".
- A reboot wipes Windows Sandbox. If setup asks for one, Local Mode cannot work there. The guest user is an elevated
  administrator, so the service install itself may succeed.
- **Not part of this package.** Once sign-in works, the owner can try Local Mode in a sandbox and report what it says.
  A follow-up can then decide. Local models (`llama-cpp`, a Qwen 27B GGUF) would also need far more memory than a
  sandbox has.

## 4. Design

### 4.1 Payload (replaces the cookie payload)

`src/shared/accounts/payloads.ts`:

```ts
/** One Credential Manager entry of the Perplexity app (keyring crate: target "<key>.<service>"). */
export const PerplexityVaultEntrySchema = z.strictObject({
  target: z.string().min(3).max(256).refine(perplexityTargetAllowed, 'not a Perplexity app sign-in entry'),
  user: z.string().max(256).regex(/^[ -~]*$/),
  blob: base64(4 * 1024),                     // <= 2560 bytes decoded (CRED_MAX_CREDENTIAL_BLOB_SIZE)
  lastWritten: z.number().int().min(0).max(4102444800000), // ms since 1970, from CREDENTIAL.LastWritten
});
export const PerplexityAppVaultSchema = z.strictObject({
  vault: z.array(PerplexityVaultEntrySchema).min(1).max(32),
  /** auth-accounts.json of the app data folder (display data: account ids, emails), when step 0 shows it is needed. */
  accountsFile: z.string().max(64 * 1024).optional(),
});
/** Old saved cookie sign-ins still parse (then are ignored), so a store saved by 1.37 is not "damaged". */
export const PerplexityAppPayloadSchema = z.union([PerplexityAppVaultSchema, CometPayloadSchema]);
```

- `perplexityTargetAllowed` (in `shared/accounts/kinds/perplexityapp.ts`, pure, web-safe) is the fixed allow-list
  from step 0. Only targets of the form `^(auth/session|auth/accounts|auth/account/[0-9A-Za-z_-]{1,80}|device/identity)\.<SERVICE>$`
  are allowed, where `<SERVICE>` is the one service name step 0 finds.
- `device/identity` is included only if step 0 shows sign-in fails without it.
- `ai.perplexity.desktop` (Local Mode's database key) and anything else is never allowed.
- The allow-list is a constant, never a setting.
- `SERVICE_SPECS.perplexityapp.maxBytes` stays 256 KB.

### 4.2 Settings (old -> new)

| Setting | Old | New |
| --- | --- | --- |
| `accounts.perplexityapp.share` | keep the in-sandbox cookie sign-in | keep the in-sandbox **Credential Manager** sign-in (same default, false) |
| `accounts.perplexityapp.fromPc` | (none) | **new**, default `false`: copy this PC's Perplexity app sign-in into each sandbox (needs `share` on) |

- `fromPc` goes into `OFF_IS_SAFER` (`core/local-config/overrides.ts`), so a repo's `.sandbox-config.json` can only
  turn it off. `LocalOverrides` gets nothing new.

### 4.3 Host (PC)

- **New HostTools verb** `perplexity-vault` (`native/csharp/HostTools/PerplexityVault.cs`, C# 5, P/Invoke `CredReadW`,
  `CredEnumerateW`, `CredFree` in `NativeMethods`).
  - It only **reads**. It enumerates with filter `auth/*` (and `device/*` only if allowed), keeps entries whose target
    passes the same allow-list (duplicated in C#, with a self-test comparing both lists), and reads each with
    `CRED_TYPE_GENERIC`.
  - It refuses a blob over 2560 bytes or more than 32 entries.
  - It writes JSON to stdout: `{entries:[{target,user,blob(base64),lastWritten(ms)}]}`. Nothing goes on the command
    line or to disk.
  - Never `CredWriteW` or `CredDeleteW` on the PC.
- **`src/host/accounts/kinds/perplexityapp.ts`:** `fromPc(pc)`:
  1. Run `hostToolsExe(storage) perplexity-vault` (absolute path, 15 s timeout, 1 MB maxBuffer). `refuseInSelfTest`
     comes first.
  2. If step 0 says it is needed, read `auth-accounts.json` bounded to 64 KB (`readBoundedFile`, no links). The path
     is `path.win32.join(pc.localAppData, 'Packages', PERPLEXITY_DESKTOP_PFN, 'LocalCache', 'Roaming', 'Perplexity',
     'auth-accounts.json')`, with `PERPLEXITY_DESKTOP_PFN = 'PerplexityAI.PerplexityApp_3jh4kjrg4dzr2'` as a constant
     in `shared/apps/catalogue-agents-web.ts`.
  3. Return null when there is no `auth/session...` entry (the PC app is signed out).
  4. Parse with `PerplexityAppVaultSchema`.
  - `summary`: `"N Credential Manager entries"`, never a target value.
  - The header comment's "cannot be copied" reasoning is replaced with the real one.
- **`src/host/accounts/deliver.ts`:**
  - `takeFromPc` is called for `perplexityapp` **only when `config.accounts.perplexityapp.fromPc`** is on, and every
    other project in the boot also has it on, the same rule as `share`. Today `takeFromPc` runs for any kind that has
    `fromPc`. Add an explicit `fromPcAllowed(kind, config)`: true for every other kind, and the setting for
    `perplexityapp`.
  - Precedence is replaced for this kind by section 4.5.
- **`src/host/accounts/store.ts`:** `SavedSchema` gains optional `pcFingerprint: z.string().max(80).optional()`. It is
  the `fingerprint()` of the last PC payload taken, so an unchanged PC copy never replaces a newer sandbox renewal.
  `save(..., source, summary, pcFingerprint?)`.
- **`src/shared/accounts/kinds.ts`:** `SERVICE_SPECS.perplexityapp.sources` becomes `['pc', 'sandbox']`. The warnings
  are rewritten:
  - "Your sign-in can be copied from this PC (accounts.perplexityapp.fromPc): the sandbox then holds your Perplexity
    tokens."
  - "Only the Perplexity app's Credential Manager entries are kept: never other credentials, cookies, history or the
    Local Mode key."
  - "Renewing it in a sandbox may sign this PC's app out (Perplexity may allow one renewal per sign-in)."
  - The agent warning stays first.
  - Follow-ups: `refuseSandboxOnly` no longer refuses it, so `sandbox account import perplexityapp` works.
    `howToSave` text; schema description; the catalogue text in `catalogue-agents-web.ts`; `docs/agents-web.md`.

### 4.4 Guest (sandbox)

- **New csc helper** `sandbox/csharp/CredVault.cs` (built like the other csc helpers, C# 5, run by absolute path with
  `execAsync`):
  - `CredVault.exe write`: stdin JSON (entries); `CredWriteW` each entry with `CRED_TYPE_GENERIC`,
    `CRED_PERSIST_LOCAL_MACHINE`, the entry's `UserName`, and comment `keyring v3.6.3` (the crate's own value). It
    re-checks the allow-list and sizes.
  - `CredVault.exe read`: enumerate and read the allow-listed targets; stdout JSON in the same shape.
  - Secrets travel by stdin and stdout only.
- **`src/guest/accounts/kinds/perplexityapp.ts`** (rewritten):
  - **`apply(p)`:**
    - A cookie-shaped (legacy) payload: log "the old saved sign-in is not used by this app version" and return.
    - Otherwise run `CredVault write`. If `accountsFile` is present, write it to
      `perplexityAppProfileDir()\auth-accounts.json` with mode 0o600, creating the folder.
    - Set `held = p`.
    - Summary: "Perplexity app: your sign-in (N entries, from this PC | from a sandbox) is ready; open the app".
  - **Timing:** `applyServiceAccounts` runs in `takeSecretsAndAccounts` before any boot task, and so before the
    app's shortcut exists (`app-installer` creates it later). The sidecar reads the vault when it starts, so no CDP
    restore is needed.
  - **`refresh()`:** `CredVault read`. If the session entry's blob changed from `held`, set `held` to the new payload.
    The adapter also reads `auth-accounts.json` bounded, if it is used.
  - **`current()`:** `held`. The daemon's existing handoff writes `state\accounts\perplexityapp.json` when the
    fingerprint changes. `checkMs` is 60 000.
  - The `restore.json` pending file and the CDP cookie code are deleted (`peekPendingPerplexityApp`,
    `perplexityAppPendingFile`, `restoreAppSignIn`, `readAppSignIn`). `perplexity-app.ts` keeps the profile and the
    shortcut args.
- **`sandbox/scripts/start-store-app.ps1`:** unchanged. The DevTools port stays (the Comet-style CDP is no longer
  needed for sign-in; whether to drop `-Port 0` is left for later).

### 4.5 Precedence (the "maintain between if needed" rule)

At each launch, for `perplexityapp` with `share` on:

1. `fromPc` off: today's rule. The saved copy (from a sandbox) is handed over, if any.
2. `fromPc` on:
   1. Read the PC copy (`fromPc`). If it fails or the PC app is signed out, hand over the saved copy (fallback) and
      add the note "This PC's Perplexity app is signed out (or could not be read): the sign-in kept from your last
      sandbox is used."
   2. `pcFp = fingerprint(pcPayload.vault)`.
   3. **The PC copy is unchanged since it was last taken** (`pcFp === saved.pcFingerprint`): keep the saved copy. It is
      that copy, or a sandbox renewal descended from it. **An older PC copy never overwrites a newer shared one.**
   4. **The PC copy changed** (the owner signed in again on the PC, or the PC app renewed): compare times.
      `pcTime = max(entry.lastWritten)` from the PC; `savedTime = Date.parse(saved.savedAt)` (host clock, set when the
      sandbox handed back). If there is no saved copy, or `pcTime > savedTime`, save the PC copy (source `pc`,
      `pcFingerprint = pcFp`) and hand it over. Otherwise keep the saved one, but store `pcFingerprint = pcFp`, so step
      3 applies next time.
3. To force the PC copy: `sandbox account forget perplexityapp`. The next launch takes the PC's. The note for "no
   sign-in saved" says so.

The guest's renewed copy comes back through the existing lease and handoff (`returns: true`, shared lease). Nothing
from the guest reaches the PC's Credential Manager or the PC app's files: it only goes into the sealed store.

### 4.6 What the owner sees

- **Launch notes:** "Your Perplexity app sign-in is handed to this sandbox (from this PC)", "(kept from your last
  sandbox)", or the fallback note.
- **Sandbox boot log:** the adapter's summary line.
- **Accounts page:** the source `pc` or `sandbox` and the summary, as for the other kinds.

## 5. Package: `feat/perplexity-signin` (Sonnet; base master after 1.37.0)

### Step 0 (owner, on the PC, before any code; gates the package)

Run in a normal PowerShell on the PC while the Perplexity app is **signed in**. Only names, sizes and dates are shown,
never secrets.

```powershell
cmdkey /list | Select-String -Pattern 'perplexity' -Context 0,2
$pkg = "$env:LOCALAPPDATA\Packages\PerplexityAI.PerplexityApp_3jh4kjrg4dzr2\LocalCache\Roaming\Perplexity"
Get-ChildItem $pkg -Force | Select-Object Name, Length, LastWriteTime
Get-ChildItem "$env:APPDATA\Perplexity" -Force -ErrorAction SilentlyContinue | Select-Object Name, Length
```

The owner pastes the target names (they hold no secrets; an `auth/account/<id>` id may be an account id) and the file
names. They also report whether a target is cut off in the output. From that, the lead fixes:

- `<SERVICE>` and the allow-list;
- whether `auth-accounts.json` travels;
- whether `device/identity` travels. Default: no. Try without it first; add it only if acceptance A3 fails.

Fallback if `cmdkey` shows nothing: the sign-in is elsewhere, and this design is wrong. Stop and re-plan, for example
with `cdb` on `appserver.exe`, breaking on `advapi32!CredReadW` and printing `du poi(@rcx)`.

### Files and changes

1. **`src/shared/accounts/kinds/perplexityapp.ts`** (new, pure): `PERPLEXITY_APP_SERVICE` and
   `perplexityTargetAllowed(target)`, the allow-list regex built from fixed parts. Also `perplexityAppVaultSummary(p)`.
   Export from the `shared/accounts` barrel.
2. **`src/shared/accounts/payloads.ts`:** the schemas of 4.1. `PAYLOADS.perplexityapp` and
   `ServiceAccountsSchema.perplexityapp` use the union. Check `handoffSchema(kind)` still accepts it.
3. **`src/shared/accounts/kinds.ts`:** spec `sources: ['pc', 'sandbox']`, the new warnings (4.3), and `howToSave` text.
4. **`src/core/schema/accounts.ts`:** `perplexityapp` becomes
   `z.strictObject({ share: <as now>, fromPc: z.boolean().describe('Copy this PC\'s Perplexity app sign-in (its Credential Manager entries) into each sandbox; needs share. Yours only: a project file can only turn it off. ' + risk text) })`.
   Keep `share()` for the others; add a small `shareAndFromPc()` beside it.
5. **`src/core/config/defaults.ts`:** `perplexityapp: { share: false, fromPc: false }`. `config.example.json` likewise.
   Run `npm run build` and commit `schemas/*.json`.
6. **`src/core/local-config/overrides.ts`:** add `'accounts.perplexityapp.fromPc'` to `OFF_IS_SAFER`.
7. **`src/app/features/settings/categories.def.ts`:** the label for the new key, if the category lists keys.
8. **`native/csharp/HostTools/PerplexityVault.cs`** (new) and the `case "perplexity-vault"` in `Program.cs`;
   `hostToolsSources()` picks it up if it globs the folder (check). Read-only, as in 4.3.
9. **`src/host/accounts/kinds/perplexityapp.ts`:** `fromPc` and `summary` (4.3); a new header comment.
10. **`src/host/accounts/deliver.ts`:** `fromPcAllowed`, the others-also-on rule, the 4.5 precedence in a pure function
    `choosePerplexityApp({ saved, savedInfo, pc, pcError }) -> { payload, save?: {payload, pcFingerprint}, note }` in
    `src/host/accounts/kinds/perplexityapp-precedence.ts`, so it can be tested.
11. **`src/host/accounts/store.ts`:** the optional `pcFingerprint`, and `save` taking it.
12. **`sandbox/csharp/CredVault.cs`** (new) plus its build entry wherever the other csc helpers are listed (find with
    `rg "GitShim.cs"`).
13. **`src/guest/accounts/kinds/perplexityapp.ts`:** rewritten (4.4). **`src/guest/browser/perplexity-app.ts`:**
    remove the cookie read and restore. Keep the layout rule: `guest/accounts/*` is in the import allow-list, and must
    not import runtime modules at load.
14. **`src/app/features/accounts/services.run.ts`:** `refuseSandboxOnly` no longer hits it. `import perplexityapp`
    calls `fromPc` (it saves source `pc`).
15. **Docs:** `docs/agents-web.md` (the Perplexity app section: where the sign-in lives, `fromPc`, precedence, the
    rotation risk, how to force the PC copy), `docs/configuration` or wherever `accounts.*` settings are listed,
    `CHANGELOG.md`, and the catalogue text in `catalogue-agents-web.ts`.

### Tests (critical logic only; `npm test -- store-app,accounts` plus `layout`)

- `choosePerplexityApp`, all branches of 4.5:
  - nothing saved + PC: take the PC copy;
  - PC unchanged + sandbox renewal: keep the renewal;
  - PC changed, newer: take the PC copy;
  - PC changed, older: keep the saved copy, record `pcFingerprint`;
  - PC unreadable + saved: fallback plus its note;
  - `fromPc` off: no PC read (assert `fromPc` is never called).
- Allow-list:
  - accepts the step-0 targets;
  - refuses `local-mode-sqlcipher-key.ai.perplexity.desktop`, `x.ai.perplexity.PerplexityPersonalComputer.evil`,
    `../`, an empty target, and over 32 entries;
  - refuses a blob over 2560 bytes decoded;
  - C# and TS lists equal (read the `.cs` file as text and compare the literal).
- The legacy cookie payload still parses through `PAYLOADS.perplexityapp` (a 1.37 store is not "damaged"); the guest
  adapter ignores it.
- `OFF_IS_SAFER` contains `accounts.perplexityapp.fromPc`; `DEFAULTS.accounts.perplexityapp.fromPc === false`;
  `config.example.json` equals `DEFAULTS`.
- No live CredWrite in tests (it would touch the test machine's vault). The C# helpers are compiled only.

### Before done

`npm run build`, `npm test` prints `ALL TESTS PASSED` (one full run at integration), `npm run lint`,
`npm run format:check`. Bump the minor version (new setting).

## 6. Acceptance (the owner, on the PC; two launches in a row)

Setup: `sandbox config set accounts.perplexityapp.share true`, `sandbox config set accounts.perplexityapp.fromPc true`,
`perplexity-desktop` in `apps.install`. The PC's Perplexity app is signed in.

- **A1, first launch:**
  - The launch notes say "Your Perplexity app sign-in is handed to this sandbox (from this PC)".
  - In the sandbox, open Perplexity from the desktop shortcut. It opens **signed in** as the owner, with no sign-in
    window and no email code.
- **A2, use it:** ask one question in the sandbox app and get an answer. Leave it open about 2 minutes, then close the
  sandbox normally.
- **A3, PC app still signed in:** on the PC, quit and reopen the Perplexity app. **It is still signed in.**
  - If not, rotation broke it. Report it: `fromPc` must not ship as designed (section 7). Sign in again on the PC.
- **A4, second launch:**
  - The note says "(kept from your last sandbox)" if the PC app did not renew in between, or "(from this PC)" if it
    did. Either is fine; report which.
  - The sandbox app opens signed in.
- **A5, PC app again:** after closing the second sandbox, the PC app is still signed in.
- **A6, fallback:** sign out of the PC app, then launch a third sandbox.
  - The note says the PC app is signed out and the sandbox's kept sign-in is used.
  - The sandbox app opens signed in (the "maintain between" path).
  - Sign the PC app back in afterwards.
- **A7, off:** `sandbox config set accounts.perplexityapp.fromPc false`, then launch.
  - The notes say nothing about this PC.
  - Run `cmdkey /list` in the sandbox: it shows only targets that came from the last sandbox's handback, or none if
    `share` is off too.

The owner reports: A1-A7 pass/fail, the note texts, and for A3/A5 whether the PC app stayed signed in.

## 7. Security analysis

- **What crosses:** only allow-listed Credential Manager entries of one app (and, if needed, its account display
  file). Never other credentials, browser cookies, the Local Mode database key, history or the app profile.
  - Host side: read-only on the PC, a fixed filter plus allow-list, bounded size and count.
  - It travels in `<data>\secrets\<id>.json` (`writeSecrets`, read once and deleted by the guest), never in
    `session.json`, the launch folder or `run/`.
  - It is kept at rest only in `ServiceAccountStore` (DPAPI, `SecretStore`).
- **The guest is hostile.**
  - What comes back is the existing handoff file: bounded, zod-checked (the allow-list again), `assertNoLinks`,
    sealed into the store.
  - The PC never writes it to its own Credential Manager, never starts the PC app with it, never parses it beyond the
    schema, never executes guest data.
  - A malicious guest can at worst replace the kept sandbox copy with junk. That only breaks the next sandbox's
    sign-in. The fix is `forget`, and the PC copy wins again (4.5, step 2.4, once the PC renews, or after forget).
- **Exposure accepted by the owner:**
  - Any code in the sandbox, including the agent and anything it runs, can read these tokens (the same user's vault)
    and act as the owner on Perplexity, including Computer credits.
  - The same was already true of a sign-in made in the sandbox. The new part is that it is the PC's own sign-in, so
    revoking it signs the PC out too.
  - The setting text and the docs say so; the agent warning stays first in the spec.
- **Refresh-token rotation:** unknown. If Perplexity detects reuse, the PC app or the sandbox gets signed out (A3).
  Mitigations, in order:
  1. Keep the sandbox lineage separate. With 4.5, after the first copy each sandbox continues from the last sandbox's
     renewal, not from the PC again, unless the PC copy changes.
  2. If A3 still fails, change `fromPc` to "copy once": take the PC copy only when nothing is saved, never again
     automatically. Or drop `fromPc` and keep only the share; a sandbox sign-in is its own session and cannot hurt the
     PC.
- **Device identity:** copying `device/identity` (only if required) makes the sandbox the PC's device to Perplexity. It
  is not used by default.
- **No repo influence:** `fromPc` is in `OFF_IS_SAFER`; nothing is added to `LocalOverrides`.
- **No printing:** summaries count entries; targets, users and blobs are never logged or shown (`safeText` for any
  guest text).

## 8. What is impossible or out of reach

- **TPM device attestation** (offers and campaigns) in Windows Sandbox: there is no TPM. It is not needed for sign-in.
- **Local Mode** ("desktop mode"?): needs a LocalSystem service and local accounts, and possibly a reboot. A reboot
  wipes the sandbox, so it is likely impossible there. Not built (section 3).
- **Proving the PC copy here:** impossible without a signed-in app. Step 0 and A1-A5 on the PC decide it.
- **v20 app-bound cookie encryption:** not involved. Cookies do not carry the sign-in, and `Local State` has no
  `app_bound_encrypted_key`.
