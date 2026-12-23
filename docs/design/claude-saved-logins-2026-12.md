# Every saved Claude login as its own command (`claude-<login name>`)

Status: plan, 2026-12-23, against `release/next` (9c2c439d). Implementers follow it literally; where the code
contradicts it, stop and report instead of improvising.

## 1. Goal and root cause

Each Claude login saved under Accounts > claude starts with `claude-<name>` in cmd, PowerShell and Git Bash, several at
once, each on its own account, sharing plugins and settings, with no second sign-in.

Root cause: two stores that do not know each other. The PC's `AccountStore` (`src/host/profile/accounts.ts`) hands the
sandbox only the active login; `claude-<name>` commands come only from the sandbox's own store (`agent-account add`).
The fix is to deliver every saved login and to bring renewed ones back. The sandbox's own store stays as it is.

## 2. What was measured

Claude Code 2.1.356, fake tokens, a local fake server. "Note" is `.worktrees/notes/claude-logins-mechanism.md`; "here"
was run for this plan.

| Fact | Source |
| --- | --- |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR` moves only `.credentials.json`; renewal is written there | note |
| With a shared `.claude.json`, a running session starts sending the other account's `account_uuid` once the other login starts | note, repeated here |
| Messages, usage and the claude.ai connector list go by the token only: they stay right with a wrong `.claude.json` | here |
| `/api/oauth/organizations/<uuid>/...` calls take the organization from `.claude.json`: the main token went out with the other account's organization in the URL and in `x-organization-uuid`. The program holds 37 such URLs, and texts that tie cloud sessions to that ID | here |
| `cachedUsageUtilization` and other per-account caches sit in `.claude.json` too | here |
| A config folder of links to the main one, with its own `.claude.json`: both sessions kept their own IDs in every turn | here |
| In that folder: plugin install and marketplace add landed in the main folder (`installPath` there too, with `CLAUDE_CODE_PLUGIN_CACHE_DIR` = main `plugins`); `settings.json` stayed a link; no stray files | here |
| In that folder: `claude mcp add -s user` went to its own `.claude.json`, so it must be merged | here |
| In that folder without `CLAUDE_SECURESTORAGE_CONFIG_DIR`: "Not logged in", exit 1; never the main login | here |
| The same login file used by 2 main and 2 linked sessions at once, through a junction, token expired: one renewal, all four worked (3 of 3 rounds) | here |
| `claude auth status` answers offline in 0.25 s with `loggedIn` as JSON | here |
| `ANTHROPIC_API_KEY` in a terminal asks once, unless the key's last 20 characters are in `customApiKeyResponses.approved` | note |
| A refused renewal blanks both tokens in the file; `/logout` revokes the token and resets onboarding in its `.claude.json` | note |
| `.credentials.json` as Claude writes it now has no `organizationUuid`: it does not say whose it is | here |

Not measured: how the real server answers a token with another organization's ID (likely refused). Section 9 checks
the real server.

## 3. Shared `.claude.json` or a config folder per login

| | A. Shared folder, only the login file moved | B. A linked folder per login (chosen) |
| --- | --- | --- |
| Account IDs in running sessions | Wrong, both ways, the main session included, at every start of any login | Right |
| Organization-scoped calls (cloud sessions and others) | Token and organization can disagree | Agree |
| Usage and policy caches | Mixed | Per login |
| `/logout` in a second login | Main login redoes onboarding | Main login untouched |
| Claude update drops the undocumented variable | Silent: the tab runs on the main account | "Not logged in" |
| User-scope MCP servers, folder trust | Shared by nature | Must be merged (section 4.4) |
| A new top-level file Claude creates | Shared by nature | Must be adopted (section 4.4) |
| Code | Least | About 250 lines more |

**Decision: B.** A puts the wrong organization into sessions on every start, which breaks "all working". B's two costs
are bounded and testable.

## 4. Design

### 4.1 Places

A login is a pair of files in one folder that is kept: `.credentials.json` (the token) and `.claude.json`, whose
`oauthAccount` says whose it is. Claude writes both: `/login` writes both, and each start fetches the profile and writes
`oauthAccount`. Nothing else records whose a token is, and nobody infers an owner from the token before it.

| Login | Pair | `claude-<name>` starts with |
| --- | --- | --- |
| Main (active) | `state\claude\` | config folder `configs\<folder>`, a junction to `state\claude`; login folder `links\<folder>`, a junction to `state\claude` |
| Any other subscription | `state\claude-logins\<folder>\` | `configs\<folder>` -> `views\<folder>`, whose `.claude.json` is a file symlink to the pair's; `links\<folder>` -> the pair's folder |
| API key, console key | none (the key is in `logins.json`) | `configs\<folder>` -> the view, with a real `.claude.json` there |

`configs`, `links`, `views`, `base` and `logins.json` are below `C:\nvm\claude-logins`, the sandbox's own disk, wiped on
close. So `claude-<main login>` is plain `claude`, on the same files and the same locks. The PC keeps a sealed backup of
each login in `<storage>\accounts\<name>.json`, and in `<storage>\accounts\claude-logins\<data set>.json` what it
delivered (hashes, no tokens).

### 4.2 One live copy per login, and the switch

A refresh token works once, so only one file per login is ever renewed: the main pair for the active login, its own
folder for any other. The PC's copy is a backup that is never renewed. Two sandboxes: this tool starts one only when
none runs; a launch first takes back what every other data set renewed, then delivers, and leaves out, with a note, the
logins a running data set holds. The same login saved twice (equal refresh token) has one folder. This PC's own Claude
signed in with the same login (saved with `--from-host`) is a second live copy that the design cannot join: whichever
renews first ends the other.

A running Claude follows a repointed junction only for a file with a new modification time, so every repoint ends by
touching both files of the pair (measured with one `claude -p` session and fake tokens).

Switching the main login from W to H ("tab": an open `claude-<name>` tab):

| Step | Who | What | If it stops right after this step |
| --- | --- | --- | --- |
| 1 | PC | Waits until no sent list is unanswered, takes back every pair (4.5) | Nothing changed |
| 2 | PC | No `main-tab.json`, or no sandbox that can answer: go to 6 | - |
| 3 | PC | Records `switching: {pid, at}`; sends the list with `active: null` | The next pass finds the pid dead and sends the true list; the guest moves the tab back |
| 4 | Guest | `moveOut`: copies W's pair to W's folder, repoints, touches; deletes `main-tab.json` | No answer, and main is untouched. W is in main and in its folder with one token; the next launch keeps the newer |
| 5 | Guest | Answers `ok: true` (an error: `ok: false`) | No answer: error, main untouched |
| 6 | PC | `AccountStore.activate()`: saves W from main, writes H into main | The next pass takes main's pair for what it is |
| 7 | PC | Clears `switching`, sends the list with `active` = H's folder; does not wait | The watcher sends it at its next pass; until then the guest's `moveIn` keeps the newer of H's two copies |
| 8 | Guest | `moveIn`: a later token in H's folder goes into main; repoints H to main, touches | The pass after a missing answer sends it again |

- No answer within 45 s, or `ok: false`: the switch fails with "The sandbox did not let go of the login in use, so nothing
  was switched." It never goes on without the answer: a tab would run on the other account.
- No sandbox running, a sandbox of an older version, or no `claude-<main>` tab in it: steps 3 to 5 are skipped.
- A sandbox can answer when it is not stopped and the launch IDs of the last start, the sandbox status and the record
  agree.
- A pair of H or W that is "not yet" (4.5): waited for once, else the switch fails ("is being renewed right now").
- With `switching` of a live process under 2 minutes old, no other pass sends or writes.

`moveOut` waits for a renewal under way (`.oauth_refresh.lock`, unless over 60 s old; an error after 15 s), copies only
when main's pair belongs to W and its token is the later one (state file first, then token), and reads main again after
the repoint (at most 3 rounds). `moveIn` waits the same way, refuses to copy between different or unknown owners, takes
the login keys out of the own folder's `.credentials.json` (the state file stays), and writes `main-tab.json` when the
login has a view, so a tab may be open. `apply` of a list: `moveOut` first (a failure throws at once), then the other
folders, `moveIn`, folders no longer listed that lead to main are repointed to their own, and `logins.json` is written
last. A failure of one login does not stop the others.

### 4.3 What a tab starts with

`claude-<name>` runs the normal `claude` with these set, and `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`,
`CLAUDE_CODE_OAUTH_REFRESH_TOKEN` and `ANTHROPIC_API_KEY` removed first:

| Variable | Value |
| --- | --- |
| `CLAUDE_CONFIG_DIR` | `configs\<folder>` |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR` | `links\<folder>` |
| `CLAUDE_CODE_PLUGIN_CACHE_DIR` | main `plugins`, unless already set |
| `ANTHROPIC_API_KEY` | only for `api-key` and `console` logins |

Before the start: the view is prepared (not for the main login); if `links\<folder>` leads to main, `main-tab.json` is
written; then the pair is checked, read through the two junctions:

| Token in the pair | Owner in the pair | Start |
| --- | --- | --- |
| None or blank | any | Says the saved login has ended: type `/login`; starts |
| Any | the saved login's | Starts |
| Any | another | Refuses: signed in to another account now |
| Any | unknown, the saved login has one | Refuses: try again in a moment |
| Any | any, the saved login has none | Starts |

A file that is there but cannot be read or is not JSON: refused.

**Proof before start (subscriptions):** with a usable login, `claude auth status` with the same environment must answer
`loggedIn: true`, else exit code 1: the installed Claude Code did not accept the saved login and could have used another
account. A `.credentials.json` in the view is deleted (by the view's path, never through `configs`, which can be the
main folder), so there is no other login to fall back to.

### 4.4 The view

- Every entry of the main folder is linked (junction for folders, symlink for files), except the view's own:
  `.claude.json*`, `.credentials.json`, `backups`, `remote-settings.json`, `policy-limits.json`,
  `policy-limits.json.stamp.json`, `mcp-needs-auth-cache.json`, `*.lock`, `*.tmp` and `*.tmp.*`.
- A subscription's state file is the one in its own folder, linked into the view; a key's is in the view. It is read and
  written at its real path (an atomic rename onto the link would replace it), under Claude's lock beside the view's
  `.claude.json`. A real file found where the link belongs is written to the real path and linked again.
- With no base file (first use in this sandbox) the state file becomes the main one without the account's keys, plus the
  `oauthAccount` it already had. Main's owner is never copied.
- After that a three-way merge (main, view, and the state at the last merge) carries MCP servers, folder trust and
  preferences both ways. If both changed one key, the view's value wins. Main is written only when something changed.
- An entry Claude made in the view that is not a link is moved to the main folder and linked, or, when main has one, the
  newer of the two is kept. A `.jsonl` replaces main's only when it starts with all of main's content; else both stay,
  with a warning.
- When: before each start, after each exit (not while `configs\<folder>` leads to main), and every 2 minutes from the
  daemon.
- A view is never removed: the folder name belongs to one login, and the disk is wiped on close.

### 4.5 Life of a login

| State | Trigger | What happens |
| --- | --- | --- |
| Saved | menu or CLI | Sealed on the PC. If the sandbox runs: delivered at once |
| Delivered | launch, or a change | The PC takes back, writes each subscription's pair (state file first, then token) and sends the list and API keys in the one-shot secrets file; the guest applies it (4.2) and writes the commands |
| Renewed | Claude, in the live file | On the PC's disk at once |
| Handed back | watcher every minute; launch; before a switch, rename or remove; end | The table below |
| Renamed | menu or CLI | The folder keeps its name; only the command changes |
| Removed | menu or CLI | The login file is deleted in every data set and the command goes; the state file goes at the next launch |
| Ended | server refuses, or `/logout` | The saved copy stays; a start says to type `/login` |

Take-back, main and own folders alike. "Known": the token equals a saved login's.

| Token in the pair | Owner in the pair | Take-back |
| --- | --- | --- |
| None or blank | any | Nothing. An own folder gets a newer saved token, never the one it already had |
| Any | the saved login's | Unknown token: saved to that login and to every name that had the same old token |
| Any | another | Unknown token: that account's saved login, else kept as `kept-N` |
| Any | unknown, the saved login has one | Known: writes the saved owner into the state file. Unknown: left as it is, told after 10 minutes |
| Any | any, the saved login has none | Known: learns the owner the pair names. Unknown: named, `kept-N`; not named, left |
| Unknown, a file changed under 5 s ago, sandbox not stopped | any | "Not yet": left for the next pass, never written over |
| File there but not readable or not JSON | any | Sandbox not stopped: "not yet". Stopped: counts as none |

- **Ended logins.** The record keeps the hash of the token last seen in each own folder (`laid`, empty while the login is
  main). A saved token with that hash is never written back into a folder without a usable login, nor into a blank main
  file, so after `/logout` or a refused renewal the start still says the login has ended.
- **Unanswered lists.** Never two at once: requests are read in no fixed order. `ok` records the list as sent; not `ok`
  sends it again with a note; no answer sends nothing while the request file is there, and sends it again when it is gone.
- **This PC's copied login** (only when main has no login file): main's `oauthAccount` is set to this PC's, or removed
  when that is not known. If that cannot be written and main's state file names an account or cannot be read, the login
  is not copied, and the launch says to sign in with `/login`.

A change made while the sandbox runs needs no new launch: it uses the request channel (`run\requests` plus a one-shot
secrets file). If the request is missed (still booting), the watcher sends it within a minute.

### 4.6 Names

Command = `claude-` + the name in lowercase, `_` as `-`, runs of `-` as one, none at the ends (up to 40 characters).

| Case | Result |
| --- | --- |
| `claude-mem`, `claude-code`, `claude-user`, `claude-desktop`, `claude-user-...`, or nothing left | No command; the menu says to rename the login |
| Two saved logins give one command | The first by name gets it; the other: no command, rename it |
| An `agent-account` login has that command | The saved login gets it; the other stays reachable as `claude-user-<name>`, with a log line |
| Another program has that command | No command, with a log line |

The guest's other reserved words (`login`, `mcp` ...) are not refused here: `claude-mcp` clashes with nothing.

### 4.7 Setting and security

`claudeProfile.loginCommands`, default `true`, in `OFF_IS_SAFER`: a project file can only turn it off, and one project
of the boot turning it off turns it off for that sandbox. Off, or `storage.persistAgentState: false`: nothing is
delivered and folders from earlier launches are cleared after a take-back.

Differences from today, to be named to the owner and in docs/security.md:

- Every saved Claude login, API keys included, is readable by the agent in every sandbox. Today only the active one is.
- Subscriptions and their account details rest in the kept state folder, as the main login does. API keys never do, not even in part: the
  approval (last 20 characters) is only in the view, which is wiped.
- The sandbox is hostile: a new token is attributed by the state file the sandbox wrote, so it can replace the saved
  copy of a login with a false token, or add a `kept-N`. It cannot name a path or a data set, and size, shape and links
  are checked.

Differences from plain `claude` that remain: sign-ins to remote MCP servers and plugin secrets are per login (Claude
keeps them in the login file), so each login signs in to those once; and a login does not show in the other's account
page.

### 4.8 Rejected

- One folder per login for the main one too, with a pointer: cleaner, but the main login would then depend on an
  undocumented variable, and a switch would lose MCP sign-ins.
- Live logins only on the sandbox's disk, handed back: a crash between renewal and hand-back loses the login.
- `CLAUDE_CODE_OAUTH_TOKEN`: ends after hours, cannot renew.
- `apiKeyHelper`: ranks below a set `ANTHROPIC_API_KEY`, and needs the key in a script.

Other agents: `state\claude-logins` and the request are Claude's own. Codex and others can later deliver into their
existing home accounts (`agent-accounts\<agent>\<name>\home`); nothing here uses those paths.

## 5. Contract

`src/shared/accounts/claude-logins.ts`, exported from `src/shared/accounts/index.ts`. Web-safe: no node imports.

```ts
export const CLAUDE_LOGINS_FOLDER = 'claude-logins'; // below state\, and below C:\nvm\
export const CLAUDE_LOGIN_FILE = '.credentials.json';
export const CLAUDE_STATE_FILE = '.claude.json';
/** state\claude-logins\main-tab.json, written by the sandbox: a tab may use the main folder. Only its presence counts. */
export const CLAUDE_MAIN_TAB_FILE = 'main-tab.json';
export const MAX_CLAUDE_LOGINS = 64;
export const MAX_CLAUDE_LOGIN_BYTES = 1024 * 1024;
export const MAX_CLAUDE_STATE_BYTES = 256 * 1024 * 1024;
/** Claude writes the two files of a /login apart: a new token is attributed once both have been still this long. */
export const CLAUDE_PAIR_SETTLE_MS = 5000;

/** Whose a pair is, from its state file; null: not known. */
export function claudeOwner(state: unknown): ClaudeOwner | null;
/** The same person in another organization is another account. */
export function compareOwner(a: ClaudeOwner | null | undefined, b: ClaudeOwner | null | undefined): OwnerMatch;
```

- `ClaudeLoginsSchema`: the list of logins (name, command, folder, kind, API key, the saved account) and `active`, the
  folder of the subscription the main Claude uses. `active: null`: none is known, or the PC is about to change main, and
  every `claude-<name>` tab must be off the main folder before the guest answers.
- `loginCommands`, `usableLogin`, `withLogin`, `withoutLogin`: names (4.6) and the login keys of a `.credentials.json`.
- Channel request `{ kind: 'claude-logins', id, createdAt }`; the list is in that request's secrets file. Always
  answered: `ok: true` only when all of it is in place, so after `active: null` no tab uses the main folder.
- The PC reads the guest's files with a size cap and no links, and reads a state file only when the token is not a saved
  one or the saved login has no identity.

## 6. Packages 1 to 4 (in parallel, each in its own worktree branched from package 0)

These work packages built the first version. Where they differ from sections 4 and 5, sections 4 and 5 hold.

No two packages touch the same file. Each adds its own suite file; `src/selftest/index.ts` and `layout.test.ts` get one
line each per package, and those lines are the only expected merge conflict.

### Package 1: the PC's side

Files: `src/host/accounts/claude-logins.ts` (new), `src/host/accounts/index.ts`, `src/host/profile/accounts.ts`,
`src/host/channel/channel.ts`, `src/cli/services/accounts-service.ts`, `src/cli/commands/launch/launch.ts`,
`src/cli/commands/launch/running.ts`, `src/host/launch/generate.ts`, `src/core/types.ts`, `src/sync/sync-cycle.ts`,
`src/selftest/claude-logins-host.test.ts` (new).

```ts
/** <storage>\accounts\claude-logins\<data set>.json */
const RecordSchema = z.object({
  /** What the launch decided (the setting, every project's vote, persistAgentState). */
  enabled: z.boolean(),
  folders: z.array(z.object({
    folder: z.string().max(48),
    names: z.array(z.string().max(40)).max(64), // the saved logins that use it
  })).max(64),
  /** fingerprint() of the payload last sent. */
  sent: z.string().max(128).nullable(),
});

export interface ClaudeLoginsDelivery { readonly payload: ClaudeLogins; readonly notes: readonly string[] }

export class ClaudeLoginShare {
  constructor(storageRoot: string, store?: AccountStore);
  /** Before a launch, with no sandbox of this data set running. */
  prepare(dataPath: string, enabled: boolean, isRunning: (dataSet: string) => boolean): ClaudeLoginsDelivery;
  /** Every renewed login of this data set into the store. Blank, older, malformed or linked: left alone. */
  takeBack(dataPath: string): void;
  /** takeBack for every data set that has a record. */
  takeBackAll(): void;
  /** Lays the folders and returns the payload when it differs from the one last sent; else null. */
  refresh(dataPath: string): ClaudeLogins | null;
  /** Records that `payload` was sent. */
  sent(dataPath: string, payload: ClaudeLogins): void;
  renamed(name: string, to: string): void;
  /** Deletes the login's live file in every data set and drops it from the records. */
  removed(name: string): void;
}
/** refresh() and, when the sandbox runs with this data set, the request. Never throws; returns a note or null. */
export function shareClaudeLogins(dataPath: string, share?: ClaudeLoginShare): string | null;
```

Steps:

1. Every public method runs under `withFileLock(<storage>\accounts\claude-logins\.lock)`. Every path below a data set is
   checked with `assertNoLinks(hostDataRoot(dataPath), ...)`, read with `readUntrusted(file, MAX_LOGIN_BYTES)` and written
   with `writeSandboxJson`. Get the folder through `hostDataFolder(dataPath, 'state')`.
2. `AccountStore.settleMain(dataPath): string | null` (new) returns the saved login the main file holds:
   - No usable subscription in it: the active name when that is a key login, else null. The index is not changed.
   - `keepSubscription(live, active)` finds an owner: return it, after `setActive` if it differs from the active one.
   - No owner, but the login says whose it is (`marks.ids.size`): `aside(live)`, `setActive`, return the new name.
   - No owner and nothing says whose it is: return the active name.
3. `AccountStore.renewed(name, credentials, oauthAccount)` (new): `store()` unless `isOlder`; false when it did not save.
4. `takeBack`: `settleMain`, then each folder: `usableLogin` or skip; read `account.json` with
   `ClaudeLoginOwnerSchema` and use it only when `refresh` equals the SHA-256 of the live refresh token. Compare with
   `compareClaude`. `'different'`: `aside()` (made public), and the folder's `names` become `[new name]`. Otherwise
   `renewed()` for each of its names. An equal refresh token and `expiresAt`: nothing is written.
5. `refresh`: `takeBack`; read every login; group by refresh token; `loginCommands` over all names; keep each name's
   recorded folder, else a new one from its command (`-2`, `-3` ... when taken). Write a subscription to its folder when
   that holds no usable login or an older one, except the active one, whose folder is only created. A login that cannot
   be decrypted is left out. `enabled: false` gives `{ active: null, logins: [] }`, and the PC itself deletes the live
   files below `state\claude-logins` after the take-back (with `persistAgentState: false` the sandbox never sees them).
6. `prepare`: `takeBackAll`, then `refresh`, then the main file: when the active login's saved copy is newer than the
   main file's, or the main file's tokens are blank, write the saved one with `withLogin`. (This also fixes the main
   login going dead when two data sets take turns.) Leave out folders of a data set for which `isRunning` is true, with
   the note `Your Claude login "<name>" is in use by sandbox <set>: claude-<name> is not available in this one.`
7. The sandbox "runs with this data set" when `isSandboxRunning()` and `RunDir(dataPath).readSandboxStatus()?.launchId`
   equals `new LastStartRecord(storageRoot).read()?.launchId`. Otherwise nothing is sent: no key may lie in a secrets
   file that nobody reads.
8. `SandboxChannel.sendClaudeLogins(payload)`: `writeSecrets(dataPath, id, { claudeLogins: payload })`, then
   `send({ kind: 'claude-logins', id, createdAt })`. It does not wait for the answer.
9. `AccountsService` (Claude only): `takeBackAll()` before `activate`, `save`, `rename` and `remove`; after them
   `renamed` / `removed` as fits, then `shareClaudeLogins`, whose note joins `notes`. `ensure()` ends with
   `shareClaudeLogins` when it switched.
10. `launch.ts`: after `prepareServiceAccounts`, unless `generateOnly`, call `prepare` with `enabled` = the setting here
    and in every `bootWants.wants.projects` config, and `storage.persistAgentState`. Pass the payload as `claudeLogins`
    to `generateSandbox` (new optional field beside `serviceAccounts` in `src/core/types.ts`), which writes it in
    `writeSecrets`. An empty payload is passed too: it tells the sandbox to clean up. Print the notes.
11. `sync-cycle.ts`, `startSyncBack`: after `takeHandoffs`, in its own try: `final ? takeBack : shareClaudeLogins`.

Tests (temp folders only): a renewed login comes back; blank, older, oversized, linked and malformed ones do not; a
different owner becomes `kept-1` and the old name gets a new folder; a switch A to B leaves A in its folder and B in
main; equal refresh tokens share a folder; rename keeps the folder; remove deletes the live file in two data sets; a
second data set gets the first one's renewed login; `refresh` returns null the second time; no token or key in the
record, `session.json` or the request file.

Accept: that suite, `accounts`, `credentials`, `service-accounts` and `layout` pass.

### Package 2: the view

Files: `src/guest/agents/claude-view.ts` (new, no session or log import; add it to `PURE_GUEST`),
`src/selftest/claude-view.test.ts` (new).

```ts
export interface ViewPlaces {
  readonly mainDir: string; // state\claude
  readonly viewDir: string; // C:\nvm\claude-logins\views\<folder>
  readonly baseFile: string; // C:\nvm\claude-logins\base\<folder>.json
  readonly warn: (message: string) => void;
}
/** Builds or completes the view: links, adoption, the .claude.json merge. Throws when it cannot be made. */
export async function prepareView(p: ViewPlaces): Promise<void>;
/** Adoption and the merge only; no view yet: nothing. Problems go to warn. */
export async function syncView(p: ViewPlaces): Promise<void>;
/** Approves a key in the view's .claude.json (its last 20 characters; also taken off `rejected`). */
export async function approveKey(viewDir: string, apiKey: string): Promise<void>;
/** Pure three-way merge of the shared parts. */
export function mergeState(main: Json, view: Json, base: Json): { main: Json; view: Json; mainChanged: boolean };
export type Json = Readonly<Record<string, unknown>>;
```

Rules:

- `prepareView` first creates in main, when missing: the folders `projects`, `plugins`, `skills`, `agents`, `commands`,
  `todos`, `plans`, `file-history`, `sessions`, `shell-snapshots`, `session-env`, `paste-cache`; the file
  `history.jsonl` (empty); and `settings.json` (`{}`).
- Links: `fs.promises.symlink(target, link, 'junction' | 'file')`. A link with another target is replaced. A link whose
  target is gone is removed. Remove links with `unlink`, never a recursive delete.
- First seed: main's state without `oauthAccount`, `primaryApiKey`, `customApiKeyResponses`, `cachedUsageUtilization`,
  `cachedExtraUsageDisabledReason`, `passesEligibilityCache` and every other top-level key matching
  `/^(cached|oauth)/` or `/Cache$/`. Export that filter as `withoutAccount(state)`.
- `mergeState` units: `mcpServers.<name>`; `projects.<path>.<key>` for `hasTrustDialogAccepted`,
  `hasCompletedProjectOnboarding`, `allowedTools`, `mcpServers`, `mcpContextUris`, `enabledMcpjsonServers`,
  `disabledMcpjsonServers`, `disabledMcpServers`, `hasClaudeMdExternalIncludesApproved`; and top-level `theme`,
  `editorMode`, `verbose`, `autoCompactEnabled`, `preferredNotifChannel`, `diffTool`, `hasCompletedOnboarding`. Changed
  in the view since `base` (a removal counts): it goes to main. Otherwise main's value goes to the view.
  Exception: `hasCompletedOnboarding: false` never goes to main (`/logout` sets it).
- The new `base` is the merged view's units. No `base` yet: main wins, and units only the view has are added to main.
- Read with `readBoundedFileAsync` (256 MB). A `.claude.json` that is there but cannot be parsed: skip the merge and
  warn; never write over it. Write with `writeJsonAtomicAsync`.
- While writing a `.claude.json`, hold `<file>.lock` as a folder made with `mkdir` (likely Claude's own lock name): try
  for 2 s, treat one older than 10 s as stale, skip this round when it cannot be had.

Tests: links and exclusions; a file made in the view is adopted; a link replaced by a newer file updates main and is
linked again; MCP server added in the view reaches main, one removed in main leaves the view; trust both ways;
`oauthAccount` and `primaryApiKey` never cross; onboarding reset stays in the view; an unreadable main is untouched;
two views do not undo each other's changes.

### Package 3: commands, start, boot and daemon

Files: `src/guest/agents/claude-logins.ts` (new, takes its places as arguments; add it to `PURE_GUEST`),
`src/guest/agents/agent-account.ts`, `src/guest/agents/agent-accounts.ts`, `src/guest/boot/boot.ts`,
`src/guest/daemon/daemon.ts`, `src/guest/daemon/accounts.ts`, `src/selftest/claude-logins-guest.test.ts` (new),
`src/selftest/agent-accounts.test.ts`.

```ts
export interface LoginPlaces {
  readonly stateRoot: string; // state\claude-logins
  readonly mainDir: string; // state\claude
  readonly localRoot: string; // C:\nvm\claude-logins
  readonly warn: (message: string) => void;
}
export async function applyClaudeLogins(logins: ClaudeLogins, p: LoginPlaces): Promise<void>;
/** logins.json, or an empty list. */
export async function readClaudeLogins(p: LoginPlaces): Promise<ClaudeLogins>;
export function linkOf(p: LoginPlaces, folder: string): string;
export function viewOf(p: LoginPlaces, folder: string): ViewPlaces;
/** Section 4.3. Never changes `base`; names are compared in any case. */
export function loginEnv(base: NodeJS.ProcessEnv, login: ClaudeLogin, p: LoginPlaces): NodeJS.ProcessEnv;
/** Writes account.json for a folder from its view's oauthAccount and live refresh token, when it changed. */
export async function noteOwner(login: ClaudeLogin, p: LoginPlaces): Promise<void>;
/** `loggedIn` in the output of `claude auth status`. */
export function saysLoggedIn(output: string): boolean;
```

Steps:

1. `applyClaudeLogins`, in this order: write `logins.json` on the local disk; create each folder; point each junction at
   `mainDir` for `active`, else at its own folder; for `active`, when its own folder holds a usable login that expires
   later than the main file's, put it into the main file with `withLogin`; then take the login out of that folder with
   `withoutLogin`; delete junctions and folders in `stateRoot` that are not on the list. Calls run one after another
   (a promise chain in the module).
2. `boot.ts`, `takeSecretsAndAccounts`: when `taken.claudeLogins` is given and not `dryRun`, apply it; set
   `claudeLogins: undefined` in what is kept. A failure is a warning. When it is missing, touch nothing.
   `refreshShims` in `dbCommands` then writes the commands.
3. `daemon.ts`: `case 'claude-logins'`: `takeSecrets(req.id).claudeLogins`, apply, `refreshShims()`, respond. Every
   `flushAccounts` also runs `syncView` and `noteOwner` for each login that has a view.
4. `agent-accounts.ts`: `planLoginShims(logins, taken, runner): { shims, skipped }` writes `<command>.cmd` and the Git
   Bash file with `shellShim`, running `run-login <name>`. `planShims` gets a fourth set, the commands saved logins
   have: such an account is reported in `skipped` but still gets `claude-user-<name>`. Add
   `CLAUDE_SECURESTORAGE_CONFIG_DIR` to `clear` of the `claude` kind.
5. `agent-account.ts`: `refreshShims` adds the login shims; `takenCommands` includes them, so `agent-account add` refuses
   the name; `list` shows saved logins with "saved on this PC"; `remove` of one says to remove it under Accounts;
   `run claude <name>` with no such account falls through to the saved login. A token account started inside a
   `claude-<name>` tab gets `CLAUDE_CONFIG_DIR` set to the main folder.
6. `run-login`: find the login by name; `prepareView`; delete a `.credentials.json` in the view; `approveKey` for a key;
   the proof of 4.3 (run the installed `claude.exe` from `agentPaths`, 15 s limit); title `Claude (<name>)`; for a
   subscription in a terminal print
   `Login "<name>". /logout here ends this saved login everywhere, on your PC too.`; `runShim`; then `syncView` and
   `noteOwner`. Return Claude's exit code.
7. Nothing sync in `src/guest` boot or daemon paths.

Tests: apply builds links and removes what is not listed; a switch repoints both and keeps the later login; a missing
payload changes nothing; `loginEnv` for a subscription and a key, with odd-case variables in `base`; shims for a login, a
clash with an `agent-account` login, a foreign command; no key in any shim or in `stateRoot`; `account.json` matches the
live token.

### Package 4: menu, CLI, web and docs

Files: `src/app/features/accounts/accounts.def.ts`, `src/app/features/accounts/accounts.run.ts`,
`src/cli/commands/repair/checks/agents.ts` only if its types need it, `src/selftest/accounts.test.ts`,
`docs/agent-accounts.md`, `docs/configuration.md`, `docs/commands.md`, `docs/security.md`, `docs/README.md`,
`CHANGELOG.md`.

1. `AccountRowSchema` gets `command: z.string().optional()` and `commandProblem: z.string().optional()`.
   `listAccountsRun` fills them for `claude` from `loginCommands`, only when `claudeProfile.loginCommands` is on.
2. `loginItem`: the command is the first part of the hint; details and `webDetails` get `Command` (the command, or the
   problem). `accountsText` gets a `COMMAND` column (`-` for a problem) when any row has either.
3. The messages of save and rename end with ` In a sandbox terminal: claude-<x>.` when there is a command.
4. Docs: `agent-accounts.md` opens with saved logins, then `agent-account` for a login made inside the sandbox. Cover
   4.2 (this PC's own Claude), 4.6, 4.7 and `/logout`. Correct `security.md` where it says only the active login
   reaches the sandbox.
5. Changelog under Unreleased; no version bump (the integrator does it: minor).

Tests: the row with a command, with a problem, and with the setting off. Look at the rendered menu and
`sandbox account list` before calling it done.

## 7. Merging

1. Package 0 alone: full checks, then the four worktrees start from it.
2. Package 2, then 3 (it calls 2), then 1, then 4.
3. Integrator: `npm run build`, lint, format check, full `npm test` ending in `ALL TESTS PASSED`; then section 8; then
   `npm version minor --no-git-tag-version`. Push only when the owner says so.

Package 3 compiles against package 2's signatures: until 2 is merged, it adds a stub `claude-view.ts` in a commit of
its own that is dropped at the merge.

## 8. Check with fake tokens (integrator, any sandbox)

A CONNECT proxy and a fake HTTPS server on 127.0.0.1 that refuse every other host, with `HTTPS_PROXY` and
`NODE_EXTRA_CA_CERTS` set. All folders in the scratch folder, passed through `AGENT_DATA_DIR`, `AGENT_LOCAL_DIR` and
`AGENT_LAUNCH_DIR`. Never the real state folder.

- Main, a second login and a key side by side, two turns each: every request has its own token, account and organization.
- Plugin installed in one, listed in the others.
- Expired token with `claude` and `claude-<active>` together: one renewal.
- A switch while a tab is open: its next turn has the same account.
- `CLAUDE_SECURESTORAGE_CONFIG_DIR` left out: the proof stops the start.

## 9. Check in the real sandbox (owner's logins; needs one launch with the new version)

Never open or print a login file. `claude auth status` shows an e-mail: read it on screen, do not copy it.

1. `claude-main-new`, `claude-alt-new`, `claude-api-key`, `claude-api-key-alt`, each once in cmd, PowerShell and Git Bash:
   no sign-in, no API key question.
2. All four open at once with one question each. `/status` shows the right account in each, before and after the others
   start. The Claude Console shows the key's use.
3. Install a plugin in one tab: a new start of the others has it. `claude mcp add -s user` in one: within 2 minutes and
   a new start, the others have it. `--resume` lists the same conversations.
4. Switch the main login to `alt-new` with its tab open: both go on.
5. Leave `claude-alt-new` idle past its token's end (`expiresAt`, about 8 hours), ask again, wait 2 minutes, restart the
   sandbox: it still works. Repeat, closing the sandbox window right after the renewal instead of stopping it.
6. Save, rename and remove a throw-away API key login while the sandbox runs: the command appears, changes and goes
   within seconds.
7. **Background agents:** start one from a `claude-alt-new` tab and check its account. If one background service is
   shared between logins, that is a fault to fix before release, not a note.
8. **Windows Credential Manager:** `cmdkey /list` has no Claude entry after all this. If it has, the login does not live
   in the file and this design does not hold.
9. **Real server:** 2 and 5 cover it; also start a cloud session from two tabs with different accounts.

## 10. Found on the way

`<storage>\accounts` holds both saved Claude logins (`<name>.json`) and service sign-ins (`epic.json`, `steam.json`,
`leases.json` ...). A Claude login named `epic` would overwrite the Epic sign-in. Not part of this plan: refuse those
names in `validName`, as a fix of its own.
