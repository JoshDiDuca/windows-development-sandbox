# Web users: sign in with a name and password (plan)

Planned on `release/next5` (1900c8a, master 1.35.0 + the merged phone web fixes). Owner's decision (audit answer
10.7): "I just want a basic users table with a username and password, remove the windows bullshit". This replaces
Windows sign-in for other people (the named pipe, `web.remote.windowsSignIn`, `web.remote.users`, the one-time `#w=`
link) with a table of **web users**, each with a name, a role and a password. The owner's own sign-in (`sandbox web
open`, the token link on loopback) stays exactly as it is. Devices on the LAN (pairing codes) stay as they are.

Two packages for one Sonnet agent each, **in order**:

| Package | Branch | When | What |
| --- | --- | --- | --- |
| W1 | `qol/web-users` | now, in parallel with Q1-Q4 (it edits no file they own) | the users table, hashing, limits, sign-in and sign-out routes, sessions, the role, the operations (CLI, menu, web), the web sign-in form, `sandbox remote` with a password, everything Windows-sign-in in files Q1-Q4 do not own, docs `web-ui.md` and `design/remote-access.md`, tests |
| W2 | `qol/web-users-cleanup` | after Q1-Q4 **and** W1 are merged into the release branch | the settings `web.remote.windowsSignIn` / `web.remote.users` removed (schema, defaults, example, migration), the `windows` leftovers in the access list, the `windows` caller kind, CLI texts, `docs/configuration.md`, `docs/commands.md`, `docs/security.md` |

W1 and W2 ship in **one release** (no version bump between them): between the two merges the two old settings
exist but do nothing.

Line numbers are as of 1900c8a; they drift as you edit, so search for the quoted text. Follow this plan literally:
where it says what to write, write that. Read the repo's `CLAUDE.md` in full first, and `docs/design/shared-core.md`.

## 0. Rules for both packages

- **Own only your files** (listed per package). If a fix seems to need another file, stop and write it in your report
  as "left for W2" (W1) or "left for the coordinator" (W2); do not edit it.
- **Do not edit** `CHANGELOG.md`, the `version` in `package.json`, any `AssemblyInfo.cs`, `src/selftest/index.ts`.
  Put a one-line changelog suggestion in your report.
- **No new suite files**: tests go in the suites listed per package.
- **No phone work.** Nothing about phone layouts, touch, the phone key row or LAN pairing changes here.
- **Done means:** `npm run build` passes (commit regenerated `schemas/*.json`); `npm test` prints `ALL TESTS PASSED`
  (gate on the text; run a live-test failure once more before calling it real); `npm run lint` and
  `npm run format:check` pass. Quick loop: `npm test -- remote,web,ui-text,app,layout`.
- **Look at it:** `node dist/bin/sandbox.js web --help` lists the new actions. Inside this sandbox `sandbox web ...`
  refuses on purpose (`requireOnPc`): the work functions are tested directly (section W1.9).
- One commit per package on its branch, message `Web users W1: <summary>` / `Web users W2: <summary>`, ending with the
  attribution lines your coordinator gives you. Do not push, do not merge, do not bump the version.
- Messages: short plain English, `fail(message, fix)` for anything the user can act on, no jargon, no `sbx-*`.

## 1. Security decisions (binding)

| Topic | Decision |
| --- | --- |
| Where the table lives | `<storage>\web\users.json`, next to `server.json` and `access.json` in the web state's private folder (`protectPrivateFolder`; never mapped into a sandbox, never a guest-writable path). The whole table is sealed with `SecretStore` (DPAPI, current user), like `access.json`. Not in `config.json` (settings are exported, shown and shared; a hash does not belong there). |
| Hashing | `node:crypto` `scrypt`, async (never `scryptSync` in the server), N = 2^15, r = 8, p = 1, 32-byte key, 16 random salt bytes per user, `maxmem` 64 MiB. Algorithm, N, r, p, salt and key are stored per user, so the cost can rise later. Password text is NFC-normalised before hashing. Compared with `crypto.timingSafeEqual`. Stored parameters are bounded by the file schema (N a power of two 2^14..2^20, r 1..16, p 1..4) so a damaged file cannot ask for gigabytes. |
| Unknown names | Verified against a dummy hash (same cost), same answer "Wrong name or password.": the time and the text do not tell which names exist. |
| Limits | Per name: 5 wrong passwords within 15 minutes lock that name (any name typed, known or not) until the oldest of them is 15 minutes old; a new password set by the owner unlocks it. For the whole server: at most 30 password sign-ins a minute and 2 hashes at once. These counters are separate from the token login's: **password tries never lock the owner out.** |
| The owner is never locked out | The token login's own counter (8 wrong a minute, `auth.ts`) no longer counts tries that come from the owner's own Windows account (when the HostTools helper can tell). So another local user spamming wrong tokens cannot lock `sandbox web open`. Removing or locking a web user never touches the token login. |
| Session cookie | `sbxuser=<16 hex id>.<64 hex token>`, `Path=/; HttpOnly; SameSite=Strict; Max-Age=<web.remote.rememberDays days>`, no `Secure` (plain loopback). Only the token's SHA-256 is kept, sealed, in `access.json` (`sessions`). Fixed lifetime, not renewed by use (like devices). Valid only while the user exists and was issued after the user's last password change. |
| Where it works | Loopback listener only (`127.0.0.1:<web.port>`). The LAN listener answers 404 to `/api/login/user` and never accepts `sbxuser`: devices on the network still pair with a code (H3 of remote-access.md: each listener accepts a fixed set of credentials). |
| Binding (second layer, invisible) | When the HostTools helper runs, the session records the Windows SID of the connection that signed in, and every later connection with that cookie must come from the same Windows account (`peer` check, as the owner's cookie already is). A cookie taken through another `127.0.0.1` port is useless from another account. If the helper is running but cannot tell who the connection is, sign-in is refused (fails closed). No setting, nothing for the user to do. |
| Roles | The existing model: owner (token link) > control > view. A web user has `view` or `control`, read from the table on every request and every RPC call; never owner. Changing the role works at once; open pages are closed and reopen within 30 s (`recheck`). |
| CSRF / Host / Origin / CSP | Unchanged rules: both new routes need the `X-Sandbox-Web: 1` header and an `Origin` that is the page, loopback `Host`, JSON body (16 KiB cap). No CORS. CSP unchanged (the form posts with `fetch`). |
| Sign-out | `POST /api/logout` ends the session the cookie names and expires the cookie. Removing a user, a new password, "Sign out everyone" and expiry end sessions too; open sockets close within 30 s. |
| Audit | Every password sign-in (ok / refused, with the reason), lockout and sign-out is a `k: 'remote'` audit line (`who: web user <name>`); every RPC call of a web user is logged like a device's. The typed name is reduced to `[a-z0-9._-]`, 32 characters, before it is logged. |
| Passwords never travel elsewhere | A password is asked only through `io.secret` (hidden on every surface), never an operation input or output, never a CLI argument (so never in CLI history, logs or `--json`). The owner is told it is only for this web UI, never a Windows password. |
| Known residual risk (documented) | Another local user who takes the port while the owner's web UI is not running can show a fake sign-in page and learn a web user's password (not a Windows password). Mitigation: the web UI stays running while web users exist (W1.5), the docs say so, and a new password ends it. |

## 2. What is removed ("the Windows part")

| Piece | Where today | Package |
| --- | --- | --- |
| The named pipe sign-in: `HostTools web-helper --pipe`, the door loop, `door-client`, account lookups | `native/csharp/HostTools/WebHelper.cs` (`Security`, `DoorLoop`, `ReadBounded`, `Integrity`, `IsAppContainer`, `Lookup`, `Client`), `Program.cs:10-11,118-131,165` | W1 |
| Knocks, one-time tokens, `/api/login/once`, the `sbxwin` cookie, roles by SID | `src/host/remote/gate.ts:30-36,43,137,140,151,175-193,220-225,251-255,309-353` | W1 |
| The pipe client | `src/host/remote/door-client.ts` (delete) | W1 |
| Knock / lookup / pipe name in the helper wrapper | `src/host/remote/windows-helper.ts:16-21,34-36,48-51,62-83,85-88,95,109-113,124-129,159-165` | W1 |
| `sandbox remote` knocking on the pipe; `#w=` links | `src/cli/commands/remote.ts`, `src/cli/services/remote-client.ts:66-106`, `web/src/App.tsx:22-26,30-37`, `web/src/api.ts:113-114` | W1 |
| "Other Windows users of this PC" section and its setting link on Remote access | `src/app/features/access/access.def.ts:213-230,295-314` | W1 |
| Windows grants in the access list (`issueWindows`, `windowsGrant`) | `src/host/remote/access-store.ts:296-318` | W1 (methods); W2 (the `windows` field, schema, type) |
| Settings `web.remote.windowsSignIn`, `web.remote.users`, `WindowsUserNameSchema`, `RemoteUserSchema` | `src/core/schema/web.ts:10-27,45-53`, `defaults.ts:181`, `config.example.json:361`, `schemas/config.schema.json` | W2 (Q4 owns these files now) |
| `windowsSignIn`, `users`, `windows` in the Remote access status | `access.def.ts:29-34,45-49`, `access.run.ts:60-61,74-76` | W2 (Q3 owns `access.run.ts` now) |
| The `windows` caller kind | `src/app/kernel/access.ts:14,54-55,66-67` | W2 (`app.test.ts:573`, owned by Q3, uses it) |

**Kept on purpose:** the HostTools `web-helper` process with only its `peer` request (which Windows account is at the
other end of a loopback connection). It already binds the owner's cookie (`gate.ts:214-219`, remote-access.md C1) and
now also binds web users' cookies. It is invisible: no setting, no command, no pipe. Also kept: `sharing.otherUsers`
(another user's own CLI using your running sandbox through `run\`), which has nothing to do with the web UI.

**Migrations:** the two settings are dropped when settings load and removed from `config.json` by a migration (W2.2);
old `access.json` files with a `windows` list load (W1.3 default `sessions`, W2.4 drops `windows`); HostTools is
rebuilt by itself (its folder name is a hash of its sources, `src/host/native.ts:55-76`); old `sbxwin` cookies in
browsers are ignored.

## 3. Overlap with Q1-Q4 and how it is avoided

| File W needs | Owner now | How |
| --- | --- | --- |
| `src/core/schema/web.ts`, `src/core/config/defaults.ts`, `config.example.json`, `src/core/config/retired.ts`, `src/host/migrate/registry.ts`, `src/selftest/migrate.test.ts`, `docs/security.md` | Q4 | W2, after Q4 merged. W1 keeps the old settings (unused). The users table is a new file, not a setting, so W1 needs no schema change. |
| `src/app/features/access/access.run.ts`, `src/selftest/app.test.ts` | Q3 | W2. W1 adds `users.run.ts` (new) for its runs and only imports `accessStoreOf` from `access.run.ts`; it keeps `AccessStatus` and the `windows` caller kind as they are. |
| `src/cli/manifest.ts`, `docs/commands.md`, `docs/configuration.md`, `src/selftest/cli.test.ts` | Q1 | W2 (texts only). W1's CLI actions come from the definitions' CLI hints (`withActions`, `src/cli/operations/spec.ts:102-117`), and `--role` / `--yes` already exist on `sandbox web` (`manifest.ts:668-672`), so W1 needs no manifest edit. |
| `src/app/registry.ts`, `src/app/features/defs.ts` | nobody | W1 adds lines; if Q4 also touched them, the merge is two lists growing (trivial). |

W1 must not edit: anything in the Q1-Q4 lists of `docs/design/qol-plan-2026-12.md` section 2 and the "Files Qn owns"
lists. In particular not `access.run.ts`, `web.def.ts`, `kernel/io.ts`, `src/core/schema/**`, `defaults.ts`,
`config.example.json`, `manifest.ts`, `cli.test.ts`, `config.test.ts`, `app.test.ts`, `menu.test.ts`,
`menu-coverage.test.ts`, `migrate.test.ts`, `layout.test.ts`, `src/cli/tui/**`, `src/cli/menu/{menu,io-menu,shell}.ts`.

---

## W1 - `qol/web-users`: the users table and password sign-in

**Files W1 owns (edit or create only these):**
- New: `src/shared/web/users.ts`, `src/host/remote/password.ts`, `src/host/remote/users-store.ts`,
  `src/host/remote/sign-in-limits.ts`, `src/app/features/access/users.def.ts`, `src/app/features/access/users.run.ts`
- Delete: `src/host/remote/door-client.ts`
- Edit: `src/shared/web/index.ts`, `src/host/remote/{access-store,gate,windows-helper,index}.ts`,
  `src/host/web/{auth,server}.ts`, `native/csharp/HostTools/{WebHelper,Program}.cs`, `src/app/kernel/access.ts`,
  `src/app/features/access/{access.def,index}.ts`, `src/app/features/defs.ts`, `src/app/registry.ts`,
  `src/cli/commands/{web,remote}.ts`, `src/cli/services/remote-client.ts`, `src/cli/menu/coverage-exempt.ts`,
  `web/src/{App,api,access}.ts(x)`, `web/src/pages/SignIn.tsx`, `web/src/shell/Shell.tsx`, `web/src/render/icons.tsx`
- Docs: `docs/web-ui.md`, `docs/design/remote-access.md`
- Tests: `src/selftest/remote.test.ts`, `src/selftest/web.test.ts`, `src/selftest/ui-text.test.ts`,
  `src/selftest/support/web-preview.ts`

### W1.1 `src/shared/web/users.ts` (new): the name and password rules, in one place

Pure (no Node, no DOM, no zod), shared by the host store, the runs and the browser. Add
`export * from './users.js';` to `src/shared/web/index.ts`.

```ts
// Web users (docs/web-ui.md#other-people-on-this-pc): the rules for their names and passwords, in one place for the
// server, the operations and the browser.

export const WEB_USER_ROLES = ['view', 'control'] as const;
export type WebUserRole = (typeof WEB_USER_ROLES)[number];
export const MAX_WEB_USERS = 32;
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 256;
/** Lower case letters, digits, dots, dashes and underscores; 1 to 32, starting with a letter or digit. */
export const WEB_USER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** Names that would read like the system in the audit log and the page. */
const RESERVED = ['owner', 'you', 'admin', 'administrator', 'system'] as const;

/** A typed name as it is kept: trimmed, lower case. */
export function normalizeUserName(text: string): string {
  return text.trim().toLowerCase();
}

/** What is wrong with a (normalised) name, or null. */
export function userNameProblem(name: string): string | null {
  if (!name) return 'Type a name.';
  if (!WEB_USER_NAME_PATTERN.test(name))
    return 'A name is 1 to 32 letters, digits, dots, dashes or underscores, starting with a letter or digit.';
  if ((RESERVED as readonly string[]).includes(name)) return '"' + name + '" is kept for the system. Pick another name.';
  return null;
}

/** What is wrong with a new password for this user, or null. */
export function passwordProblem(password: string, name: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return 'At least ' + PASSWORD_MIN_LENGTH + ' characters.';
  if (password.length > PASSWORD_MAX_LENGTH) return 'At most ' + PASSWORD_MAX_LENGTH + ' characters.';
  if (password.trim().toLowerCase() === name) return 'Not the same as the name.';
  return null;
}
```

### W1.2 `src/host/remote/password.ts` (new): scrypt hashes

```ts
// Web users' passwords (docs/design/remote-access.md): scrypt from node:crypto, a random salt per user, the cost kept
// with each hash so it can rise later. Async only: the web server never blocks on a hash.
import crypto from 'node:crypto';
import { z } from 'zod';

export const SCRYPT_COST = { n: 32768, r: 8, p: 1, keyLength: 32, saltBytes: 16 } as const;
/** scrypt needs 128 * N * r bytes (32 MiB here); Node's default limit is exactly that, so give it room. */
const MAX_MEMORY = 64 * 1024 * 1024;

const Base64 = (bytes: number): z.ZodString =>
  z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).length(Math.ceil(bytes / 3) * 4);

/** A stored hash: bounded, so a damaged file cannot ask for gigabytes of memory. */
export const PasswordHashSchema = z.strictObject({
  algo: z.literal('scrypt'),
  n: z.number().int().min(16384).max(1048576).refine((v) => (v & (v - 1)) === 0, 'a power of two'),
  r: z.number().int().min(1).max(16),
  p: z.number().int().min(1).max(4),
  salt: Base64(SCRYPT_COST.saltBytes),
  hash: Base64(SCRYPT_COST.keyLength),
});
export type PasswordHash = z.output<typeof PasswordHashSchema>;

function derive(password: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password.normalize('NFC'),
      salt,
      SCRYPT_COST.keyLength,
      { N: n, r, p, maxmem: MAX_MEMORY },
      (e, key) => (e ? reject(e) : resolve(key)),
    );
  });
}

/** A new hash of this password with a fresh salt. */
export async function hashPassword(
  password: string,
  random: (n: number) => Buffer = crypto.randomBytes,
): Promise<PasswordHash> {
  const { n, r, p, saltBytes } = SCRYPT_COST;
  const salt = random(saltBytes);
  const key = await derive(password, salt, n, r, p);
  return { algo: 'scrypt', n, r, p, salt: salt.toString('base64'), hash: key.toString('base64') };
}

/** The password matches the stored hash (constant time; false for a hash that is not one). */
export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  const parsed = PasswordHashSchema.safeParse(stored);
  if (!parsed.success) return false;
  const expected = Buffer.from(parsed.data.hash, 'base64');
  try {
    const key = await derive(password, Buffer.from(parsed.data.salt, 'base64'), parsed.data.n, parsed.data.r, parsed.data.p);
    return key.length === expected.length && crypto.timingSafeEqual(key, expected);
  } catch {
    return false; // a parameter Node refuses: nobody gets in with it
  }
}

let dummy: Promise<PasswordHash> | undefined;
/** A hash of a random password, made once: unknown names are checked against it, so they take as long as known ones. */
export function dummyHash(): Promise<PasswordHash> {
  dummy ??= hashPassword(crypto.randomBytes(16).toString('hex'));
  return dummy;
}
```

Format with Prettier (the long `derive` call will be wrapped).

### W1.3 `src/host/remote/users-store.ts` (new) and sessions in `access-store.ts`

**`users-store.ts`**, pattern: `AccessStore` (`access-store.ts:139-199`: `JsonFile`, sealed with `SecretStore`, re-read
only when the file's mtime/size stamp changed, a damaged or foreign file counts as empty). Only the owner's CLI, menu
and web operations write it; the web server only reads it.

```ts
// Web users (docs/web-ui.md#other-people-on-this-pc): name, role and scrypt hash, in <storage>\web\users.json (the web
// state's private folder), sealed with SecretStore. Written only by the owner's operations; the web server reads it
// again when it changes. Their sign-ins (sessions) are in access.json.
```

- Schemas (zod, in this file):
  - `const IdSchema = z.string().regex(/^[0-9a-f]{16}$/)`, `const IsoSchema = z.string().max(40)`
  - `export const WebUserSchema = z.strictObject({ id: IdSchema, name: z.string().regex(WEB_USER_NAME_PATTERN), role: z.enum(WEB_USER_ROLES), password: PasswordHashSchema, createdAt: IsoSchema, passwordSetAt: IsoSchema })`;
    `export type WebUser = z.output<typeof WebUserSchema>`
  - `const UsersDataSchema = z.strictObject({ users: z.array(WebUserSchema).max(MAX_WEB_USERS) })`
  - `const UsersFileSchema = z.strictObject({ version: z.literal(1), sealed: z.string().max(1_000_000) })`
- `export interface UserStoreOptions { readonly now?: () => number; readonly random?: (n: number) => Buffer; readonly protect?: (dir: string) => void }`
- `export class UserStore`:
  - `constructor(readonly dir: string, private readonly secrets: SecretStore, private readonly options: UserStoreOptions = {})`;
    file `path.join(dir, 'users.json')`
  - `static at(storageRoot: string, secrets: SecretStore, options: UserStoreOptions = {}): UserStore` -> `<storage>\web`
  - `list(): readonly WebUser[]` (cached by stamp exactly like `AccessStore.read`; empty on any error)
  - `find(name: string): WebUser | null` - `normalizeUserName(name)` then exact match; never throws (any input)
  - `byId(id: string): WebUser | null`
  - `add(name: string, role: WebUserRole, password: PasswordHash): WebUser` - normalise; `userNameProblem` ->
    `fail(problem)`; already there -> `fail('There is already a web user called ' + name + '.', 'Pick another name, or give them a new password.')`;
    `MAX_WEB_USERS` reached -> `fail('There are already ' + MAX_WEB_USERS + ' web users.', 'Remove one first.')`;
    new id `random(8).toString('hex')`, `createdAt` = `passwordSetAt` = now ISO.
  - `setPassword(name: string, password: PasswordHash): WebUser` - `passwordSetAt` = now ISO.
  - `setRole(name: string, role: WebUserRole): boolean` - false when it already had that role.
  - `remove(name: string): WebUser`
  - A missing name in `setPassword` / `setRole` / `remove`: `fail('There is no web user called ' + name + '.', 'Check the list of web users.')`
    (`name` is the normalised name; it passed `userNameProblem`, or the run checked it first).
  - Writes: `UsersDataSchema.parse`, `mkdirSync(dir, recursive)`, `options.protect?.(dir)`, `JsonFile.write({ version: 1, sealed: secrets.sealJson(data) })`.
- Import `fail` from `../../core/util/index.js`; the rules from `../../shared/web/index.js`; `PasswordHashSchema` from `./password.js`.

**`access-store.ts`** (the sign-ins of web users are credentials, so they live with the devices):

- After `WindowsGrantSchema` (`:44-52`) add:
  ```ts
  /** A web user's sign-in: the cookie's token hash, and the Windows account it is bound to (when the helper knew it). */
  export const UserSessionSchema = z.strictObject({
    id: IdSchema,
    /** The web user's id (users.json). */
    user: IdSchema,
    createdAt: IsoSchema,
    expiresAt: IsoSchema,
    tokenHash: Hex64,
    sid: z.string().regex(/^S-1-[0-9-]{1,180}$/).optional(),
  });
  export type UserSession = z.output<typeof UserSessionSchema>;
  ```
  and `export const MAX_SESSIONS = 200;` next to `MAX_WINDOWS_GRANTS` (`:21`).
- `AccessDataSchema` (`:63-73`): add `sessions: z.array(UserSessionSchema).max(MAX_SESSIONS).default([]),` after
  `windows` (the default makes files written before this load). `EMPTY_ACCESS` (`:78-85`): add `sessions: []`.
- `withoutExpired` (`:209-216`): also `sessions: data.sessions.filter((s) => this.alive(s.expiresAt))`.
- Delete `issueWindows` and `windowsGrant` (`:296-318`). Keep the `windows` field, `WindowsGrantSchema` and its type
  (W2 removes them; `access.run.ts` still reads the field).
- New methods (after `seen`):
  - `issueSession(user: string, rememberDays: number, sid: string | undefined): string` - like the old
    `issueWindows`: id `newId()`, token `newToken()`, `expiresAt` = now + days, `tokenHash: secretHash(token)`,
    `...(sid ? { sid } : {})`; `sessions: [...d.sessions, s].slice(-MAX_SESSIONS)`; returns `credentialValue(id, token)`.
  - `session(value: string | undefined): UserSession | null` - like the old `windowsGrant` (parse, find by id,
    alive, `sameHash`).
  - `endSessionsOf(user: string): number` - removes every session of that user id, returns how many there were
    (writes only when there was one).
  - `liveSessionsOf(user: string): readonly UserSession[]` - the alive ones (for the list).
- `revoke` (`:321-330`): also look in and filter `sessions`; the "no such id" check includes sessions.
- `revokeAll` (`:333-341`): `sessions: what === 'everything' ? [] : d.sessions`.
- Header comment (`:1-5`): "paired devices, web users' sign-ins, Windows sign-ins of older versions (W2 removes them)
  and the one pending device code ...".

### W1.4 `src/host/remote/sign-in-limits.ts` (new)

```ts
// How fast passwords may be tried (docs/design/remote-access.md): per name, and for the whole server. Separate from the
// token login's counter, so password tries never lock the owner out. In memory: a restart of the web UI clears it.

export const MAX_WRONG_PER_NAME = 5;
export const WRONG_WINDOW_MS = 15 * 60_000;
export const MAX_SIGN_INS_PER_MINUTE = 30;
const MINUTE_MS = 60_000;
const MAX_NAMES = 1000;

/** Why a sign-in is not tried now: a few words for the audit log, and the text the person sees. */
export interface Blocked {
  readonly reason: string;
  readonly text: string;
}

export class SignInLimits {
  private readonly wrong = new Map<string, number[]>();
  private recent: number[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Null when this name may be tried now (and the try is counted for the server); else why not. `resetAfter`: wrong
   * tries before this time (the owner set a new password) no longer count.
   */
  blocked(name: string, resetAfter: number = 0): Blocked | null {
    const t = this.now();
    this.recent = this.recent.filter((at) => t - at < MINUTE_MS);
    const fails = (this.wrong.get(name) ?? []).filter((at) => t - at < WRONG_WINDOW_MS && at > resetAfter);
    if (fails.length) this.wrong.set(name, fails);
    else this.wrong.delete(name);
    if (fails.length >= MAX_WRONG_PER_NAME)
      return {
        reason: 'locked after ' + MAX_WRONG_PER_NAME + ' wrong passwords',
        text: 'Too many wrong passwords for ' + name + '. Try again in 15 minutes, or ask the owner of this PC for a new password.',
      };
    if (this.recent.length >= MAX_SIGN_INS_PER_MINUTE)
      return { reason: 'too many sign-ins a minute', text: 'Too many sign-ins on this PC just now. Wait a minute.' };
    this.recent.push(t);
    return null;
  }

  failed(name: string): void {
    this.wrong.set(name, [...(this.wrong.get(name) ?? []), this.now()]);
    if (this.wrong.size > MAX_NAMES) this.wrong.delete(this.wrong.keys().next().value as string);
  }

  succeeded(name: string): void {
    this.wrong.delete(name);
  }
}
```

### W1.5 The gate: password sign-in in, Windows sign-in out (`src/host/remote/gate.ts`)

Header (`:1-6`): "Who is at the other end of a web UI request when web users and devices may come in
(docs/design/remote-access.md). The web server asks the gate for the caller of every request and socket; the gate
serves the routes of remote sign-in (/api/pair on the LAN listener, /api/login/user and /api/logout on loopback), runs
the LAN listener, and closes sockets whose access ended. Each listener accepts a fixed set of credentials: loopback the
owner's token cookie and web users' cookies (both bound to the Windows account of the connection when the helper
runs), the LAN listener only device credentials."

Remove:
- `import { knockProblem, type Knock, ... }` (`:30`) -> `import type { WindowsAccount, WindowsHelper } from './windows-helper.js';`
- `WINDOWS_COOKIE`, `ONCE_LIFETIME_MS`, `MAX_ONCE` (`:32,35-36,43`); the `once` and `roles` fields (`:137,140`); the
  `onKnock` line in the constructor (`:151`); `roleOf` (`:175-193`); the Windows grant branch of `caller`
  (`:220-225`); the `/api/login/once` route (`:251-255`); `loginOnce` and `knock` (`:309-353`).
- `GateOptions.port` (`:96-97`, it was only for the knock answer) and its `ownerSid` comment "Windows sign-in stays
  off" -> "the owner's cookie is not bound".

Add:
- Imports: `normalizeUserName, PASSWORD_MAX_LENGTH` from `../../shared/web/index.js`; `dummyHash, verifyPassword`
  from `./password.js`; `SignInLimits` from `./sign-in-limits.js`; `type UserStore` from `./users-store.js`.
- Constants:
  ```ts
  export const USER_COOKIE = 'sbxuser';
  /** The Set-Cookie that ends a web user's cookie in the browser. */
  export const USER_COOKIE_GONE = USER_COOKIE + '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0';
  /** Password hashes computed at once (each takes 32 MiB and tens of milliseconds). */
  const MAX_HASHING = 2;
  ```
- `GateOptions`: `readonly users: UserStore;` (after `store`) and `readonly limits?: SignInLimits;` ("tests pass one
  with their own clock").
- Fields: `private readonly limits: SignInLimits;` `private hashing = 0;` and in the constructor
  `this.limits = o.limits ?? new SignInLimits(this.now);` (after `this.now = ...`).
- Module function: `/** A typed name as the audit log may show it. */ function shownName(typed: string): string { return typed.replace(/[^a-z0-9._-]/g, '?').slice(0, 32) || '(no name)'; }`
- In `caller` replace the Windows branch with `return this.userCaller(req);` and add:
  ```ts
  /** A web user's cookie: a live session of a user who still exists, issued after their last new password. */
  private async userCaller(req: http.IncomingMessage): Promise<Caller | null> {
    const session = this.o.store.session(cookieValue(req.headers.cookie, USER_COOKIE));
    if (!session) return null;
    const user = this.o.users.byId(session.user);
    if (!user || Date.parse(session.createdAt) < Date.parse(user.passwordSetAt)) return null;
    // Bound to the Windows account that signed in (a cookie taken through another port is useless elsewhere).
    if (session.sid !== undefined) {
      const account = await this.peer(req.socket);
      if (!account || !this.sameSid(account.sid, session.sid)) return null;
    }
    return { kind: 'user', id: user.id, name: user.name, role: user.role };
  }
  ```
- `route`: replace the `/api/login/once` block with
  ```ts
  if (pathname === '/api/login/user' && req.method === 'POST') {
    if (lan) throw new Refused(404, 'Not found.');
    await this.loginUser(req, io);
    return true;
  }
  if (pathname === '/api/logout' && req.method === 'POST') {
    if (lan) throw new Refused(404, 'Not found.');
    this.logout(req, io);
    return true;
  }
  ```
- `loginUser`:
  ```ts
  private async loginUser(req: http.IncomingMessage, io: RouteIO): Promise<void> {
    io.requireSameSite();
    const body = (await io.body()) as { name?: unknown; password?: unknown } | null;
    const typed = typeof body?.name === 'string' ? normalizeUserName(body.name.slice(0, 64)) : '';
    const password =
      typeof body?.password === 'string' && body.password.length <= PASSWORD_MAX_LENGTH ? body.password : '';
    if (!typed || !password) throw new Refused(400, 'Type your name and your password.');
    const who = 'web user ' + shownName(typed);
    const user = this.o.users.find(typed);
    const blocked = this.limits.blocked(typed, user ? Date.parse(user.passwordSetAt) : 0);
    if (blocked) {
      this.o.audit({ who, what: 'sign in (' + blocked.reason + ')', outcome: 'refused' });
      throw new Refused(429, blocked.text);
    }
    if (this.hashing >= MAX_HASHING) throw new Refused(429, 'The web UI is busy signing someone in. Try again.');
    this.hashing++;
    let right: boolean;
    try {
      // Unknown names are checked against a dummy hash: the answer and its time do not say which names exist.
      right = await verifyPassword(password, user ? user.password : await dummyHash());
    } finally {
      this.hashing--;
    }
    if (!user || !right) {
      this.limits.failed(typed);
      this.o.audit({ who, what: 'sign in (wrong name or password)', outcome: 'refused' });
      throw new Refused(401, 'Wrong name or password.');
    }
    let sid: string | undefined;
    if (this.o.helper) {
      const account = await this.peer(req.socket);
      if (!account) {
        this.o.audit({ who, what: 'sign in (could not check the connection)', outcome: 'refused' });
        throw new Refused(403, 'Could not check this connection. Try again.');
      }
      sid = account.sid;
    }
    this.limits.succeeded(typed);
    const days = this.o.settings().rememberDays;
    const credential = this.o.store.issueSession(user.id, days, sid);
    this.o.audit({ who, what: 'sign in', outcome: 'ok' });
    io.json(
      200,
      { ok: true, name: user.name, role: user.role },
      { 'Set-Cookie': credentialCookie(USER_COOKIE, credential, days, false) },
    );
  }

  /** Ends the session this browser's cookie names (if any) and the cookie. */
  private logout(req: http.IncomingMessage, io: RouteIO): void {
    io.requireSameSite();
    const session = this.o.store.session(cookieValue(req.headers.cookie, USER_COOKIE));
    if (session) {
      this.o.store.revoke(session.id);
      const user = this.o.users.byId(session.user);
      this.o.audit({ who: 'web user ' + (user ? user.name : '(removed)'), what: 'sign out', outcome: 'ok' });
    }
    io.json(200, { ok: true }, { 'Set-Cookie': USER_COOKIE_GONE });
  }
  ```
- Two public methods (after `lanOriginAllowed`):
  ```ts
  /** The connection is the owner's own Windows account (only when the helper can tell): its token tries are not counted. */
  async ownerConnection(socket: net.Socket): Promise<boolean> {
    if (!this.o.helper || !this.o.ownerSid || this.isLan(socket)) return false;
    const account = await this.peer(socket);
    return account !== null && this.sameSid(account.sid, this.o.ownerSid);
  }

  /** The web UI should not end for idleness: a phone or a web user may come back later. */
  keepsServer(): boolean {
    return this.lanState().running || this.o.users.list().length > 0;
  }
  ```
- `RemoteAuditEntry`, `CallRecord`, `recheck`, `recordCall`, `track`, LAN code: unchanged (`recheck` already closes a
  socket when `caller` turns null or the role changes).

### W1.6 `windows-helper.ts`, HostTools, the server, `web.ts`

**`src/host/remote/windows-helper.ts`**: header (`:1-4`): "The web server's line to Windows (docs/design/remote-access.md):
one long-running `HostTools web-helper` that tells which Windows account is at the other end of a loopback TCP
connection, so the owner's and web users' cookies only work from the account that signed in. Lines are tab-separated
(WebHelper.cs); everything it prints is checked here. Tests use a fake WindowsHelper." Then delete `Knock` (`:16-21`),
`lookup` and `onKnock` from the interface (`:34-36`), the `'lookup'` and `'door'` kinds of `HelperLine` (`:48-51`) ->
`{ kind: 'peer'; id; account } | { kind: 'problem'; text }`, the lookup/door branches of `parseHelperLine` (`:62-71`;
keep `peer` and `error` -> problem; drop `door-failed`), `MEDIUM_INTEGRITY`, `knockProblem`, `doorPipeName`
(`:43,76-88`), the `answer` field (`:95`), the door branch of `receive` (`:124-129`), `lookup` and `onKnock` methods.
The constructor and `start` lose the pipe: `private constructor(exe: string)` spawning
`[ 'web-helper', '--server-pid', String(process.pid) ]`; `static start(storageRoot: string): HostToolsHelper | null`.

**`native/csharp/HostTools/WebHelper.cs`** (C# 5, Allman; read CLAUDE.md's C# rules):
- Header (`:1-14`): `// Which Windows account is at the other end of a loopback connection, for the web UI (docs/design/remote-access.md). C# 5.`
  `//   web-helper --server-pid N   long-running, for the owner's web server. Requests on stdin, one per line:` then
  keep the `peer` lines (`:6-8`) and `Ends when stdin closes.`
- `Serve(int serverPid)`: no pipe parameter, no door thread; the stdin loop keeps only the `peer` request (drop
  `lookup` and `answer`).
- Delete: `Security`, `DoorLoop`, `ReadBounded`, `Integrity`, `IsAppContainer`, `Lookup`, `Client`; the constants
  `TokenIntegrityLevel`, `TokenIsAppContainer`, `AnswerTimeoutMs`, `NotOwner`, `NoPipe`, `NoUser`, `PipePrefix`; the
  fields `AnswerLock`, `pendingAnswer`, `pendingNumber`; `NativeMethods` entries only `Peer` and its helpers no longer
  need (check each with a search before deleting: `GetNamedPipeServerProcessId`, `GetTokenInformation`,
  `GetSidSubAuthorityCount`, `GetSidSubAuthority` are the candidates); `using System.IO.Pipes;` and
  `using System.Security.AccessControl;` if nothing uses them. Keep `SidOf` (Peer uses it), `SessionUser`, `TcpTable`.
**`Program.cs`**: header lines `:10-11` -> one line `//   web-helper --server-pid N   which Windows account is at the other end of a loopback connection (WebHelper.cs), until stdin closes`;
the `web-helper` case (`:118-125`) parses only `server-pid` and calls `AgentSandbox.WebHelper.Serve(serverPid)`;
delete the `door-client` case (`:126-131`); usage text (`:165`): `web-helper --server-pid N` and no `door-client`.
Check: `npm test -- live-network` compiles HostTools ("HostTools compiles (C# 5)").

**`src/host/web/auth.ts`**: `login(candidate: unknown, counted: boolean = true): LoginResult`. With `counted` false
the lock is not checked and a wrong try is not pushed (`:62-69`). JSDoc: "Trades the token for a new cookie value;
wrong tokens are counted (not those of the owner's own account: `counted` false), and too many lock this for a minute."

**`src/host/web/server.ts`**:
- `/api/login` (`:362-368`): before `this.auth.login`:
  `const counted = !(this.options.gate && (await this.options.gate.ownerConnection(req.socket)));` and pass it.
- `/api/me` (`:371-372`): `{ kind: caller.kind, who: callerLabel(caller), access: callerAccess(caller), ...(caller.kind === 'user' ? { name: caller.name } : {}) }`.
- `keepAlive()` (`:215-219`): `return gate ? gate.keepsServer() : false;`. Update the `keepAlive` option's comment
  (`:67-71`): "(default: while the gate's LAN listener runs or a web user exists, so they can come back hours later)".
- Header (`:1-3`): "... nothing works without a sign-in (the owner's token, a web user's password, a paired device)".

**`src/cli/commands/web.ts`** (`remoteGate`, `:102-129`): `HostToolsHelper.start(ctx.storageRoot)` (no pipe; drop
`doorPipeName` from the import), the problem line `'connection check: ' + text`, pass
`users: userStoreOf(ctx)` (import from `../../app/features/access/index.js`), drop `port`. Comment:
"The helper is started when it can be built here: then the owner's cookie and web users' cookies are bound to the
Windows account that signed in."

**`src/host/remote/index.ts`**: drop the `door-client.js` line, `ONCE_LIFETIME_MS`, `WINDOWS_COOKIE`, `doorPipeName`,
`knockProblem`, `type Knock`, `type WindowsGrant` stays (W2); add `USER_COOKIE`, `USER_COOKIE_GONE`, `MAX_SESSIONS`,
`type UserSession`, `export { dummyHash, hashPassword, PasswordHashSchema, SCRYPT_COST, verifyPassword, type PasswordHash } from './password.js';`,
`export { MAX_SIGN_INS_PER_MINUTE, MAX_WRONG_PER_NAME, SignInLimits, WRONG_WINDOW_MS, type Blocked } from './sign-in-limits.js';`,
`export { UserStore, WebUserSchema, type UserStoreOptions, type WebUser } from './users-store.js';`. Header: "Remote
access to the web UI: web users of this PC and devices on the local network".

### W1.7 The caller kind (`src/app/kernel/access.ts`)

- `Caller` (`:12-15`): add `| { readonly kind: 'user'; readonly id: string; readonly name: string; readonly role: RemoteRole }`
  before `device`. Keep `windows` (W2 removes it; `app.test.ts` uses it).
- `callerKey`: `case 'user': return 'user:' + caller.id;`. `callerLabel`: `case 'user': return 'web user ' + caller.name;`.
- Header (`:1-3`): "... another person the owner added as a web user, or a paired device, has the role the owner gave
  them, never owner."

### W1.8 The operations (`src/app/features/access/users.def.ts`, `users.run.ts`)

**`users.def.ts`** (pure: zod and the kernel only; the lint rule refuses other imports in a `*.def.ts`):

```ts
// Web users (docs/web-ui.md#other-people-on-this-pc): people the owner lets sign in to the web UI on this PC with a
// name and a password, each with a role. Pure: schemas and texts; users.run.ts does the work. Everything here is the
// owner's. Passwords are asked through io.secret, never inputs or outputs.
import { z } from 'zod';
import { defineOperation, defineQuery } from '../../kernel/index.js';

const RoleSchema = z.enum(['view', 'control']);
const NameSchema = z.string().trim().toLowerCase().min(1).max(64).describe('The name they sign in with');

export const WebUserRowSchema = z.object({
  name: z.string().describe('The name they sign in with'),
  role: RoleSchema.describe('view or control'),
  createdAt: z.string().describe('When you added them (ISO time)'),
  passwordSetAt: z.string().describe('When their password was last set (ISO time)'),
  signedIn: z.number().int().min(0).describe('Browsers or menus signed in as them now'),
  lastSignIn: z.string().nullable().describe('Their newest sign-in that still works (ISO time)'),
});
export const WebUsersSchema = z.object({
  users: z.array(WebUserRowSchema),
  address: z.string().describe('What they open on this PC: http://127.0.0.1:<port>/'),
});
export type WebUsers = z.output<typeof WebUsersSchema>;
const MessageSchema = z.object({ message: z.string() });
const ROLE_FLAG = { flag: '--role', value: 'view|control', choices: ['view', 'control'] } as const;
```

| Export | id | title | summary | input | access / flags | cli |
| --- | --- | --- | --- | --- | --- | --- |
| `listWebUsers` (query) | `access.users` | `Web users` | `people who sign in to your web UI on this PC with a name and password` | `z.object({})` | `'owner'`, `live: { everyMs: 5000 }` | `{ name: 'web', action: 'users', json: true }` |
| `addWebUser` | `access.addUser` | `Add a web user` | `let someone sign in to your web UI on this PC with a name and a password you choose` | `{ name: NameSchema, role: RoleSchema.default('view').describe('What they may do: view (look) or control (everything but access)') }` | `'owner'` | `{ name: 'web', action: 'user-add', positional: ['name'], flags: { role: ROLE_FLAG } }` |
| `setWebPassword` | `access.setPassword` | `Set a new password` | `give a web user a new password; they are signed out everywhere` | `{ name: NameSchema }` | `'owner'` | `{ name: 'web', action: 'user-password', positional: ['name'] }` |
| `setWebUserRole` | `access.setUserRole` | `Change the role` | `change what a web user may do (view or control); their open pages follow within half a minute` | `{ name: NameSchema, role: RoleSchema.describe('view or control') }` | `'owner'` | `{ name: 'web', action: 'user-role', positional: ['name'], flags: { role: ROLE_FLAG } }` |
| `removeWebUser` | `access.removeUser` | `Remove a web user` | `take a web user off the list and sign them out now` | `{ name: NameSchema }` | `'owner'`, `danger: true` | `{ name: 'web', action: 'user-remove', positional: ['name'], yes: 'remove them without asking' }` |

All operations: `output: MessageSchema`, `text: (o) => o.message`. The query's `text`:
`(o) => o.users.length ? o.users.length + ' web user' + (o.users.length === 1 ? '' : 's') + ': ' + o.users.map((u) => u.name + ' (' + u.role + ')').join(', ') + '.' : 'No web users yet.'`.

**`users.run.ts`** (Node side; may import host, like `access.run.ts`):

```ts
// Web users' work (docs/web-ui.md#other-people-on-this-pc): the table in <storage>\web\users.json and their sign-ins in
// access.json, both read again by the running web server when they change. The work functions take the stores, so the
// self-test runs them in a temp folder; the runs add the PC check.
```

- `export interface WebUserStores { readonly users: UserStore; readonly access: AccessStore }`
- `export function userStoreOf(ctx: AppContext): UserStore` - like `accessStoreOf` (`access.run.ts:27-32`):
  `UserStore.at(ctx.storageRoot, SecretStore.standard(ctx.storageRoot), { protect: selfTestRunning() ? undefined : (dir) => protectPrivateFolder(dir) })`.
- `function storesOf(ctx: AppContext): WebUserStores` -> `{ users: userStoreOf(ctx), access: accessStoreOf(ctx) }`
  (`accessStoreOf` imported from `./access.run.js`, a sibling).
- `function addressOf(ctx: AppContext): string` -> `'http://127.0.0.1:' + ctx.loaded.config.web.port + '/'`.
- `function checkedName(name: string): string` -> `const problem = userNameProblem(name); if (problem) fail(problem); return name;`
- `export function webUsersOf(stores: WebUserStores, address: string): WebUsers` - each user:
  `const live = stores.access.liveSessionsOf(u.id);` -> `{ name, role, createdAt, passwordSetAt, signedIn: live.length, lastSignIn: live.map((s) => s.createdAt).sort().at(-1) ?? null }`; sorted by name.
- `export async function askNewPassword(io: OperationIO, name: string): Promise<string>`:
  ```ts
  io.log('The password is only for this web UI: never use a Windows password. What you type is not shown.', 'muted');
  for (let i = 0; i < 3; i++) {
    const first = await io.secret({
      title: 'Password for ' + name,
      lines: ['At least ' + PASSWORD_MIN_LENGTH + ' characters.'],
      validate: (v) => passwordProblem(v, name) ?? true,
    });
    if (first === undefined) cancelled();
    const again = await io.secret({ title: 'The same password again' });
    if (again === undefined) cancelled();
    if (again === first) return first;
    io.log('The two passwords are not the same. Type them again.', 'warn');
  }
  return fail('The two passwords were not the same three times.', 'Start again.');
  ```
- `export async function addWebUserWork(stores, input: { name: string; role: WebUserRole }, io, address): Promise<{ message: string }>`:
  `checkedName`; if `stores.users.find(name)` -> the same "already there" `fail` as the store (check before asking the
  password); `const password = await askNewPassword(io, name)`; `stores.users.add(name, input.role, await hashPassword(password))`;
  message: `'Added ' + name + ' (' + input.role + '). On this PC they open ' + address + ' and sign in with that name and password.'`
- `export async function setWebPasswordWork(stores, input: { name: string }, io): Promise<{ message: string }>`:
  `checkedName`; missing user -> `fail('There is no web user called ' + name + '.', 'Check the list of web users.')`
  before asking; ask; `const user = stores.users.setPassword(name, await hashPassword(password))`;
  `stores.access.endSessionsOf(user.id)`; message: `'New password set for ' + name + '. They are signed out everywhere and sign in again with it.'`
- `export function setWebUserRoleWork(stores, input: { name: string; role: WebUserRole }): { message: string }`:
  `checkedName`; `const changed = stores.users.setRole(name, input.role)`; message `changed ? name + ' now has ' + (input.role === 'control' ? 'control' : 'view only') + '. Open pages follow within half a minute.' : 'Nothing changed: ' + name + ' already has ' + input.role + '.'`
- `export async function removeWebUserWork(stores, input: { name: string }, io): Promise<{ message: string }>`:
  `checkedName`; missing user -> the same fail; `const ok = await io.confirm({ title: 'Remove the web user ' + name + '?', lines: ['They are signed out now and can no longer sign in.'], danger: true, yes: 'Remove' });`
  `if (!ok) cancelled();` `const user = stores.users.remove(name); stores.access.endSessionsOf(user.id);`
  message `'Removed ' + name + '. Their open pages close within half a minute.'`
- Runs, each starting with `requireOnPc('web');` (import from `../../../cli/commands/context.js` as `access.run.ts`
  does): `listWebUsersRun`, `addWebUserRun`, `setWebPasswordRun`, `setWebUserRoleRun`, `removeWebUserRun` =
  `implement(def, (ctx, input, io) => <work>(storesOf(ctx), input, io[, addressOf(ctx)]))`.
- Imports: `cancelled`, `type OperationIO` from `../../kernel/index.js`; `fail` from `../../../core/util/index.js`;
  `AccessStore`, `hashPassword`, `UserStore` from `../../../host/remote/index.js`; `PASSWORD_MIN_LENGTH`,
  `passwordProblem`, `userNameProblem`, `type WebUserRole` from `../../../shared/web/index.js`.

**`src/app/features/access/index.ts`**: add `export * from './users.def.js';` and `export * from './users.run.js';`;
header: "Remote access: devices on your network and web users of this PC (docs/design/remote-access.md)."

**`defs.ts`**: import the five definitions from `./access/users.def.js` (next to the access import, `:77-85`); add
`listWebUsers` to `QUERIES` after `accessStatus` (`:220`), the four operations to `OPERATIONS` after the access ones;
`export type { WebUsers } from './access/users.def.js';` next to `:119`.
**`registry.ts`**: import the five runs from `./features/access/index.js` (`:90-97`) and add them to the list after
`lanOffRun` (`:202`).

**The page (`access.def.ts`)**:
- Header (`:1-4`): "... devices on your network (LAN mode, a one-time code per device) and web users of this PC (a name
  and a password), who is in, and taking access away ...".
- `accessStatus.summary` (`:61`): `'devices on your network and who may use your web UI'`; its `text` (`:66-76`):
  `(o.lan.running && o.lan.address ? 'On your network: ' + o.lan.address : 'LAN mode is off') + '. ' + o.devices.length + ' device' + (o.devices.length === 1 ? '' : 's') + '.'`.
- `revokeAccess.summary` (`:116`): `'sign out one device or sign-in now (its open pages close)'`;
  `revokeAllAccess.summary` (`:132`): `'sign out every device and web user now, and void a code that was not used'`.
- `accessPage(o: AccessStatus, users: WebUsers, now: number = Date.now()): Page` (import `WebUsers`, the five defs
  from `./users.def.js`). Delete `windowsItems` (`:213-230`) and the `windows` section (`:295-314`). Add the section
  `users` after `lan`:
  ```ts
  {
    id: 'users',
    title: 'Web users',
    facts: [
      {
        id: 'users-address',
        label: 'They open',
        value: users.address,
        valueKind: 'machine',
        description:
          'On this PC (another Windows account works), with the name and password you gave them. Not from your network: a phone uses Allow a new device.',
      },
    ],
    items: userItems,
    actions: [addUser],
    notes: userItems.length ? [] : [{ text: 'No web users yet.', tone: 'muted' }],
  },
  ```
  where
  ```ts
  const addUser = action(addWebUser, {}, {
    key: 'u',
    verb: 'add user',
    fields: [
      { ...fieldOf(addWebUser.input.shape.name, ['name']), name: 'name', label: 'Name' },
      { ...fieldOf(addWebUser.input.shape.role, ['role']), name: 'role', label: 'Role' },
    ],
    initial: { role: 'view' },
  });
  const userItems: Item[] = users.users.map((u) => {
    const other = u.role === 'view' ? 'control' : 'view';
    return {
      id: 'user:' + u.name,
      label: u.name,
      hint: u.role,
      tone: u.role === 'control' ? 'accent' : undefined,
      icon: 'user',
      description: u.signedIn
        ? 'Signed in on ' + u.signedIn + (u.signedIn === 1 ? ' browser or menu.' : ' browsers or menus.')
        : 'Not signed in.',
      details: [
        'Added         ' + dateText(u.createdAt),
        'Password set  ' + dateText(u.passwordSetAt),
        'Last sign-in  ' + dateText(u.lastSignIn),
      ],
      webDetails: [
        { label: 'Added', value: dateText(u.createdAt) },
        { label: 'Password set', value: dateText(u.passwordSetAt) },
        { label: 'Last sign-in', value: dateText(u.lastSignIn) },
      ],
      keys: 'p sets a new password, r changes the role, x removes.',
      actions: [
        action(setWebPassword, { name: u.name }, { key: 'p', verb: 'password', label: 'New password for ' + u.name }),
        action(setWebUserRole, { name: u.name, role: other }, {
          key: 'r',
          verb: other === 'control' ? 'give control' : 'view only',
          label: other === 'control' ? 'Give ' + u.name + ' control' : 'Make ' + u.name + ' view only',
        }),
        action(removeWebUser, { name: u.name }, { key: 'x', verb: 'remove', label: 'Remove ' + u.name }),
      ],
    };
  });
  ```
  The notice (`:234-237`) stays. `dateText(null)` already says "not yet".
- `accessView` (`:320-327`): `summary: 'Devices on your network and web users of this PC: allow, add, see, sign out.'`,
  `queries: { status: accessStatus, users: listWebUsers }`,
  `operations: [allowDevice, revokeAccess, revokeAllAccess, lanOn, lanOff, addWebUser, setWebPassword, setWebUserRole, removeWebUser]`,
  `build: ({ status, users }) => accessPage(status, users)`.
- `web/src/render/icons.tsx` `THING_ICONS` (`:52-61`): add `user: IconUser,` (import `IconUser` from
  `@tabler/icons-react`).

### W1.9 `sandbox remote` with a name and password

**`src/cli/services/remote-client.ts`**: header (`:1-4`): "`sandbox remote`'s line to the web UI of this PC
(docs/design/remote-access.md): signs in with a web user's name and password, then runs the shared core's queries and
operations over the RPC socket, as the browser does. ..." (keep the rest). `static async connect(port: number, login: { readonly name: string; readonly password: string }): Promise<{ client: RemoteClient; name: string; role: 'view' | 'control' }>`:
path `/api/login/user`, body `JSON.stringify({ name: login.name, password: login.password })`; on 200 read the JSON
body (`{ ok, name, role }`; check `role` is `view` or `control` and `name` is a string, else reject "The web UI gave an
answer that is not one."), take the cookie as today; on another status reject with the server's `error` text
(`safeText`, 200 characters at most) or `'The web UI did not sign you in (' + status + ').'`. `remoteClient(port, login)`
keeps its fail, with the message `'Could not sign in to the web UI on port ' + port + ': ' + reason` and the fix
`'Check the name and password, and that its owner started it (sandbox web start).'`.

**`src/cli/commands/remote.ts`** (rewrite):

```ts
// `sandbox remote [name] [--browser]`: the menu over the web UI of this PC (its owner's program), signed in as a web
// user with a name and password (docs/web-ui.md#other-people-on-this-pc). Every action is checked against that user's
// role and written to the owner's audit log; --browser opens the sign-in page instead.
```
- `requireOnPc('remote')`; `const port = ctx.loaded.config.web.port;` (the default 47800 is the owner's too unless
  they changed it; documented).
- `--browser`: `openBrowser('http://127.0.0.1:' + port + '/')`, print
  `'Opened http://127.0.0.1:' + port + '/ in your browser. Sign in with the name and password its owner gave you.'`, return 0.
- Else: `const name = ctx.options.positionals[0] ?? (await askName('Your web user name', NO_FIX))` and
  `const password = await askSecret('Password for ' + safeText(name), NO_FIX)` (from `../../core/prompt.js`; check
  their exact signatures; `NO_FIX` = `'Run it in a terminal.'`); empty answers -> `fail('Type your name and password.')`.
- `const { client, name: who, role } = await remoteClient(port, { name, password });`
  `const caller: Caller = { kind: 'user', id: '', name: who, role };`
  owner text: `const owner = runningOwner(); const ownerName = owner.kind === 'other' ? owner.user : 'the owner';`
  then `new RemoteMenu(app, ctx, client, ownerName, caller).start()` as today; the closing line stays.
- Remove the `knockOnDoor` import and `ownerOf`.

**`src/cli/menu/coverage-exempt.ts:40`**: `remote: { exempt: 'it opens this menu over the web UI of this PC, signed in as a web user: the menu cannot start itself inside itself' }`.

### W1.10 The browser

- **`web/src/api.ts`**: delete `loginOnce`; add
  `loginUser: (name: string, password: string): Promise<{ ok: boolean; name: string; role: string }> => call('POST', '/api/login/user', { name, password }),`
  and `logout: (): Promise<unknown> => call('POST', '/api/logout', {}),`; `me()` type
  `{ kind: string; who: string; name?: string; access: 'view' | 'control' | 'owner' }`.
- **`web/src/App.tsx`**: header: "Signs in from the #k= fragment (the owner's link), then removes it from the address
  bar, ... Not signed in: the sign-in page (on this PC: a web user's name and password; on your network: the device
  code)." Delete `onceFromFragment` (`:22-26`) and its use (`:30,37`); `setAccess(await api.me())`.
- **`web/src/access.ts`**: `setAccess(me: { readonly kind: string; readonly name?: string; readonly access: Access }): void`
  -> owner `{ kind: 'owner' }`; `me.kind === 'user'` -> `{ kind: 'user', id: '', name: me.name ?? '', role: me.access }`;
  else the device shape as today. `export function isUser(): boolean`. `accessLabel()`: user ->
  `'Signed in as ' + caller.name + (caller.role === 'control' ? ' · full control' : ' · view only')`. Header: "...
  the owner everything; a web user or a paired device the role the owner gave them...".
- **`web/src/pages/SignIn.tsx`**: header: "The page before signing in. On this PC: a web user's name and password
  (the owner opens it signed in with sandbox web open). On your network (HTTPS, LAN mode): ...". `OnThisPc` becomes a
  form (`onSignedIn` passed in, as `OnYourNetwork` has it): state `name`, `password`, `problem`, `busy`; submit calls
  `api.loginUser(name.trim(), password)`, then `onSignedIn()`; on error `setProblem(e instanceof Error ? e.message : 'Sign-in failed. Try again.')`
  and `setPassword('')`. Layout, top to bottom: the `IconLock` ThemeIcon, `Title order={2}` "Sign in to Sandbox",
  `Text c="dimmed" size="sm"` "Use the name and password the owner of this PC gave you.", `TextInput` label "Name"
  (`autoComplete="username"`, `autoCapitalize="none"`, `spellCheck={false}`, `maxLength={32}`, `data-autofocus`),
  `PasswordInput` label "Password" (`autoComplete="current-password"`, `maxLength={256}`), the red `Alert` with the
  problem, `Button type="submit"` "Sign in" (`loading={busy}`, `disabled={!name.trim() || !password}`), then
  `Text c="dimmed" size="xs" ta="center"` "The owner of this PC opens it signed in with:" and `<Command text="sandbox web open" />`.
  Delete the "sandbox remote --browser" paragraph (`:64-70`).
- **`web/src/shell/Shell.tsx`** (`:197-203`): after the label `Text`, when `isUser()`, a
  `<Tooltip label="Sign out"><ActionIcon variant="subtle" size="sm" aria-label="Sign out" onClick={() => void api.logout().finally(() => window.location.reload())}><IconLogout size={14} /></ActionIcon></Tooltip>`
  (imports: `isUser` from `../access`, `api` from `../api`, `IconLogout`).

### W1.11 Tests

**`src/selftest/remote.test.ts`** (header: replace "Windows sign-in with a fake helper (bound cookies, refusals)" by
"web users: password hashes, the table, limits, sign-in and sign-out with a fake helper (bound cookies)"):
- `FakeHelper` (`:62-74`): only `current`, `peer`, `onProblem`, `stop`. Drop `knockProblem`, `parseDoorAnswer`,
  `type Knock` from the imports. Every `new RemoteGate({...})` (`:416, :600, :718`) gets
  `users: new UserStore(t.dir('<unique>'), SecretStore.memory())` and loses `port`.
- `:296-310`: replace `issueWindows` / `windowsGrant` with a session:
  `const sess = store.issueSession('0123456789abcdef', 30, undefined);` ... `store.session(sess) === null` after
  `revokeAll()`; message "revoke all ends every device and web user sign-in, voids the pending code and moves the epoch".
- New section `t.section('web users: password hashes')`:
  - `const h = await hashPassword('correct horse 1')`: `h.algo === 'scrypt' && h.n === 32768 && h.r === 8 && h.p === 1`,
    `Buffer.from(h.salt, 'base64').length === 16`, `Buffer.from(h.hash, 'base64').length === 32`,
    `PasswordHashSchema.safeParse(h).success` -> "a hash is scrypt N=2^15, r=8, p=1 with a 16-byte salt and a 32-byte key"
  - a second hash of the same password has another salt and hash -> "every hash has its own salt"
  - `verifyPassword('correct horse 1', h)` true; `'correct horse 2'` false; `''` false -> "the right password matches, others do not"
  - `verifyPassword('caf\u00e9-pass1', await hashPassword('cafe\u0301-pass1'))` true -> "passwords are compared after NFC normalisation"
  - `PasswordHashSchema.safeParse({ ...h, n: 3 }).success === false`, `{ ...h, n: 2 ** 21 }` false, `{ ...h, r: 64 }` false;
    `verifyPassword('correct horse 1', { ...h, n: 2 ** 21 })` false -> "a stored hash cannot ask for too much memory"
  - `passwordProblem('short', 'bob') === 'At least 8 characters.'`, `passwordProblem('x'.repeat(257), 'bob') === 'At most 256 characters.'`,
    `passwordProblem('Bobbybob1', 'bobbybob1') === 'Not the same as the name.'`, `passwordProblem('long enough', 'bob') === null`
  - `userNameProblem('owner')` mentions "kept for the system"; `userNameProblem('bad name')` and `userNameProblem('-x')` not null;
    `normalizeUserName('  Bob ') === 'bob'`
- New section `t.section('web users: the table')`:
  - `const users = new UserStore(t.dir('users'), SecretStore.memory());` `users.add('Bob', 'view', h)` -> `.name === 'bob'`;
    `users.find('BOB')?.id === bob.id`; `users.find('a b') === null` (never throws)
  - adding `bob` again throws `'There is already a web user called bob.'`; `add('owner', ...)` throws
  - `fs.readFileSync(path.join(users.dir, 'users.json'), 'utf8')` does not include `'bob'` nor `h.hash`, and its
    `sealed` passes `SecretStore.isSealed` -> "the table is sealed: no names or hashes in the file"
  - `setRole('bob', 'control') === true`, again `=== false`; `setPassword` moves `passwordSetAt`; `remove('bob')`,
    then `list().length === 0`; `setPassword('nobody', h)` throws `'There is no web user called nobody.'`
  - a second `UserStore` on the same folder sees the change (re-read by stamp)
  - `new UserStore(dir, SecretStore.dpapi())` -> do NOT call (spawns Windows); instead write a file with
    `{"version":1,"sealed":"mem1:bm9wZQ=="}` and check `list()` is `[]` -> "a damaged table lets nobody in"
- New section `t.section('web users: limits')` with `let clock = 0; const limits = new SignInLimits(() => clock);`:
  - 4 x (`blocked('bob') === null`, `failed('bob')`), then `blocked('bob') === null` (5th try allowed), `failed('bob')`,
    then `blocked('bob')?.text` starts with `'Too many wrong passwords for bob.'` -> "5 wrong passwords lock the name"
  - `blocked('kim') === null` -> "another name is not locked"
  - `blocked('bob', clock + 1) === null` after `clock += 1000` with `resetAfter` = a time after the failures -> "a new password unlocks it"
  - `clock += WRONG_WINDOW_MS + 1; blocked('bob') === null` -> "the lock ends after 15 minutes"
  - `succeeded` clears: 4 fails, `succeeded('bob')`, 4 fails, still not blocked
  - a fresh `SignInLimits`: 30 `blocked('n' + i)` all null, the 31st returns the "Too many sign-ins on this PC" text;
    `clock += 60_001` -> null again
- Replace the Windows sign-in section (`:412-572`) with `t.section('web users: sign in on loopback, bound cookies, roles on every call')`
  (same scaffolding: `FakeHelper`, `fakeHost`, `WebServer` with the gate, `send`, `sameSite`, `rpcCall`). Before it:
  `const users = new UserStore(t.dir('users2'), SecretStore.memory()); users.add('bob', 'view', await hashPassword('password-one'));`
  `const limits = new SignInLimits(() => clock)` with a local `clock` you move. Checks, in order:
  1. `helper.current = BOB`; `POST /api/login/user` without the CSRF header -> 403; with `Origin: http://evil` -> 403
     -> "sign-in needs the CSRF header and our Origin"
  2. wrong password -> 401 and body error `'Wrong name or password.'`; unknown name `nobody` -> 401, same text ->
     "a wrong password and an unknown name get the same answer"
  3. right -> 200, body `{ ok: true, name: 'bob', role: 'view' }`, Set-Cookie matches
     `/^sbxuser=[0-9a-f]{16}\.[0-9a-f]{64};/`, has `HttpOnly`, `SameSite=Strict`, `Max-Age=2592000`, no `Secure`
  4. `GET /api/me` with it -> 200 `{ kind: 'user', who: 'web user bob', name: 'bob', access: 'view' }`
  5. `helper.current = { sid: MALLORY_SID, ... }` -> `/api/me` 401 -> "Bob's cookie is refused from another Windows
     account's connection"; back to `BOB`
  6. RPC `test.read` result, `test.work` error `'Your access is view only.'`, `test.admin` error; nothing refused ran;
     audit has `who` including `bob` for the refusal (as today)
  7. `/api/stop` with Bob's cookie -> 403
  8. `users.setRole('bob', 'control')` -> `test.work` runs, `test.admin` refused
  9. the per-person page limit test (kept from today: the owner's page survives Bob's ten pages; the owner signs in
     with `helper.current = OWNER`)
  10. lockout: 5 wrong passwords for bob -> the 6th try, even with the right password, -> 429 with text starting
      `'Too many wrong passwords for bob.'`; audit has `'sign in (locked after 5 wrong passwords)'`
  11. the owner is not locked out by it: `helper.current = OWNER`; `POST /api/login` with the token -> 200
  12. `users.setPassword('bob', await hashPassword('password-two'))` -> sign-in with `password-two` -> 200 (unlocked);
      the earlier cookie -> `/api/me` 401 -> "a new password ends the old sign-ins"
  13. an open RPC socket of Bob; `users.remove('bob')`; `await gate.recheck()` -> closed with 4001; his cookie -> 401
  14. logout: add `kim` (`control`), sign in, `POST /api/logout` with the cookie and `sameSite` -> 200 and Set-Cookie
      contains `sbxuser=;` and `Max-Age=0`; the old cookie -> `/api/me` 401
  15. owner's token tries: with `helper.current = MALLORY`, 8 wrong `POST /api/login` -> the 9th from Mallory is 429;
      `helper.current = OWNER` -> the right token -> 200 -> "wrong tokens from other accounts never lock the owner's own
      account out"
  16. owner cookie binding (kept from today, `:551-569`)
  17. `gate.keepsServer() === true` while a user exists; after removing every user and with LAN off -> false
  18. no helper: a gate with `helper: null` and its own server: sign-in works and `store.read().sessions.at(-1)?.sid === undefined`
- LAN listener section (`:597-660`): add one check with `lanRequest`: `gate.route(lanRequest('192.168.1.42', ...), '/api/login/user', routeIO({ name: 'bob', password: 'x' }, out))`
  answers 404 -> "the LAN listener has no password sign-in". Also: a request on the LAN listener with a valid
  `sbxuser` cookie and no device cookie -> `caller` null.
- `t.section('helper and door lines')` (`:847`) -> `t.section('helper lines')`: keep only the `peer` and `anything`
  checks of `parseHelperLine`, plus `parseHelperLine('error\t1\tboom')?.kind === 'problem'`; delete the knock and door
  checks.
- `:339-343` (`callerKey`): add `callerKey({ kind: 'user', id: 'a', name: 'bob', role: 'view' }) === callerKey({ kind: 'user', id: 'a', name: 'bob', role: 'control' })`
  and `!== callerKey({ kind: 'user', id: 'b', name: 'bob', role: 'view' })`; leave the `windows` checks (W2).
- New section `t.section('web users: the operations')` (the work functions, `fakeIO`, a temp folder; no `requireOnPc`):
  `const stores = { users: new UserStore(t.dir('ops'), SecretStore.memory()), access: new AccessStore(t.dir('ops'), SecretStore.memory()) };`
  - `addWebUserWork(stores, { name: 'sam', role: 'view' }, fakeIO(['password-one', 'password-one']).io, 'http://127.0.0.1:47800/')`
    -> message starts `'Added sam (view).'`; `stores.users.find('sam')` exists and `verifyPassword('password-one', ...)`
  - mismatch then match: answers `['aaaaaaaa1', 'bbbbbbbb1', 'password-two', 'password-two']` -> added; the logs
    include `'The two passwords are not the same. Type them again.'`
  - three mismatches -> rejects with `'The two passwords were not the same three times.'`
  - cancel (`[undefined]`) -> rejects as cancelled (`t.thrownMessage` equals the kernel's cancelled text; read
    `src/app/kernel/errors.ts:41` for it)
  - too short: `fakeIO` answers `['short', 'password-one', 'password-one']` -> the first question is asked again with
    `problem` `'At least 8 characters.'` (check `seen.questions[1].problem`)
  - the password never appears in `seen.logs` nor in the returned message
  - `addWebUserWork` for `sam` again -> rejects with "already" and asks nothing (`seen.questions.length === 0`)
  - `setWebPasswordWork` ends `sam`'s sessions (issue one with `stores.access.issueSession(id, 30, undefined)` first;
    after: `liveSessionsOf(id).length === 0`)
  - `setWebUserRoleWork` changes and says "Nothing changed" the second time
  - `removeWebUserWork` with `fakeIO([false])` rejects cancelled and keeps the user; with `[true]` removes and ends
    sessions
  - `webUsersOf(stores, 'http://127.0.0.1:47800/')` lists `signedIn` and `lastSignIn`
  - definitions: each of `access.users`, `access.addUser`, `access.setPassword`, `access.setUserRole`,
    `access.removeUser` is in `QUERIES`/`OPERATIONS` and `accessNeeded(def, {}) === 'owner'`; none of their input
    schemas has a field named `password` (`Object.keys(def.input.shape)`) -> "passwords are never inputs"
  - `cliInput(definitionFor('web', ['user-add', 'sam'])!, { positionals: ['user-add', 'sam'], raw: { role: 'control' } } as never)`
    gives `{ name: 'sam', role: 'control' }` (read `cliInput`'s `CliOptions` shape; build the options the way
    `accounts.test.ts` does)

**`src/selftest/web.test.ts`** (section "the token and the cookie", after `:205`):
`const owner = new WebAuth(TOKEN, () => clock); for (let i = 0; i < 8; i++) owner.login('wrong', false); t.check(owner.login(TOKEN, false).ok && owner.login(TOKEN).ok, "the owner's own tries are not counted and never lock them out");`

**`src/selftest/ui-text.test.ts`** (`:249-260`): pass a second argument `sampleWebUsers()` (new export of
`support/web-preview.ts`) to both `accessPage` calls; the "access off" one gets `{ users: [], address: 'http://127.0.0.1:47800/' }`.

**`src/selftest/support/web-preview.ts`**: `sampleWebUsers()`:
`{ users: [{ name: 'sam', role: 'view', createdAt: at(-24 * 9), passwordSetAt: at(-24 * 9), signedIn: 1, lastSignIn: at(-2) }, { name: 'kim', role: 'control', createdAt: at(-24 * 30), passwordSetAt: at(-24 * 3), signedIn: 0, lastSignIn: null }], address: 'http://127.0.0.1:47800/' }`;
`case 'access.users': return sampleWebUsers();`; `case 'access.addUser': case 'access.setPassword': case 'access.setUserRole': case 'access.removeUser': return { message: 'Done (preview: nothing was changed).' };`;
the `kinds` map gets `'access.users': 'query'` and the four as `'operation'`. Leave `sampleAccess()`'s Windows fields
(W2).

### W1.12 Docs

**`docs/web-ui.md`**:
- `:18-21`: "... and stops by itself 20 minutes after the last page closes (5 when no sandbox runs), except while LAN
  access is on or a [web user](#other-people-on-this-pc) exists: then it stays up so they can come back later.
  None of these can be set by a project."
- Security bullets (`:49-55`): after "nothing works without a token:" keep the token bullets and add one:
  "- Other people sign in with a [web user](#other-people-on-this-pc)'s name and password (on this PC only)."
- Replace the paragraph "**Another Windows user of this PC:** ..." (`:95-99`) with a section:

  ```md
  ### Other people on this PC

  Give someone a **web user**: a name and a password for your web UI, with a role.

  - Add one: `sandbox web user-add sam` (asks the password twice; `--role control` for control, default view), or
    Remote access > Add a web user. The password is only for this web UI: never reuse a Windows password.
  - They open `http://127.0.0.1:47800/` in a browser on this PC (from another Windows account too) and sign in.
    `sandbox remote` does the same in a terminal: the menu over your program, with their role (`--browser` opens the
    sign-in page). Your web UI must be running (`sandbox web start`, or `web.enabled`); while a web user exists it does
    not stop by itself.
  - They stay signed in for `web.remote.rememberDays` days, or until they sign out (the button next to their name in
    the sidebar).
  - `sandbox web users` lists them; `sandbox web user-password <name>` sets a new password and signs them out
    everywhere; `sandbox web user-role <name> --role view|control` changes the role at once; `sandbox web user-remove
    <name>` takes them off and signs them out.
  - Five wrong passwords for one name within 15 minutes lock that name for up to 15 minutes (a new password unlocks
    it). Your own sign-in (`sandbox web open`) is never locked by this.
  - Web users sign in on this PC only, not from your network: a phone uses **Allow a new device**.

  How it is kept: the list is in your storage (`web\users.json`), sealed for your Windows account; each password is a
  scrypt hash with its own salt. A sign-in only works from the Windows account that signed in.
  ```
- `:101`: "**What stays yours**, whatever the role: remote access itself (devices, web users, LAN mode), ...".
- `:106-107`: "**Needs a real PC to try fully:** the firewall rule and the network check (tested here with dry runs),
  trusting the certificate on a phone, and a second Windows account signing in as a web user."
- `:120` phase 5: "**LAN, phones and web users** (beta, built): ...".
- "How it is built" sign-in bullet (`:140-143`): "**Sign-in:** `POST /api/login` (constant-time compare; 8 wrong tries
  within a minute lock it for a minute, not counting tries from your own Windows account), cookie `sbxweb` ...;
  `POST /api/login/user` (a web user: name and password, scrypt; per-name and per-server limits), cookie `sbxuser`
  (`HttpOnly`, `SameSite=Strict`, `web.remote.rememberDays`); `POST /api/logout` ends it. ..."
- Tests bullet (`:171-172`): "... the RPC socket against a fake host. `npm test remote` covers web users, devices and
  LAN mode. ..."

**`docs/design/remote-access.md`**:
- Status (`:3-4`): add "Windows sign-in (the named pipe, `sandbox remote` knocking, `web.remote.windowsSignIn` and
  `web.remote.users`) was replaced in 1.36 by **web users** with a name and password (owner's decision, audit answer
  10.7): section 1."
- Goal (`:8-9`): keep the quote, add "Changed later: 'a basic users table with a username and password, remove the
  windows bullshit'."
- Who is who (`:30-34`): the Windows user row becomes
  `| **Web user** | A name and password the owner gave them, typed into the sign-in page (or `sandbox remote`) | loopback only | from the users table |`
  and the intro of rule 1 (`:18-19`): "a web user the owner added, or a device the owner paired on their own screen".
- Replace section 1 (`:59-104`) with "## 1. Web users" stating, in prose, every row of section 1 of
  `docs/design/web-users-plan-2026-12.md` (table location and sealing, scrypt and its parameters, the dummy hash,
  limits, the owner never locked out, the cookie, loopback only, the SID binding as a second layer, roles live, sign-out,
  audit, the squatting risk). Keep the paragraph "Why not the TCP connection's session" as the reason the binding is
  only a second layer. Keep the C1 paragraph about the owner's cookie.
- Section 2 (`:106-116`): "**`sandbox remote [name]`** is the menu drawn over the owner's program ... after a password
  sign-in as a web user (it asks the name and password; the port is `web.port` of the user's own settings) ...".
- Section 4 (`:195-203`): "a device or a web user's sign-in"; "taking a web user off the list or setting a new password
  ends their access at once".
- Section 5 (`:207-211`): callers: "owner (token cookie), web user (bound cookie) or device (device cookie)".
- Section 6 table: delete the `windowsSignIn` and `users` rows; `rememberDays`: "a paired device or a web user's
  sign-in"; add a line under the table: "Web users are not settings: they are in `<storage>\web\users.json`, managed
  with `sandbox web user-*` and the Remote access page."
- Threats (`:236-253`): "Another local user without a grant" -> "Nothing works without a token or a web user's
  password: scrypt, 5 wrong a name in 15 minutes, 30 a minute in all"; delete "A relay into Bob's session" and "A
  squatter on the pipe name or the port"; "A local process steals a web user's cookie (via another 127.0.0.1 port)" ->
  "The cookie only works from the Windows account that signed in (when HostTools runs)"; add "A local user squats the
  port while the web UI is off and fakes the sign-in page" -> "They learn a web-UI-only password; the web UI stays up
  while web users exist; set a new password if it happened"; add "Someone locks out the owner with wrong tries" -> "The
  owner's token tries from their own account are never counted; password limits are separate".
- Phases (`:290-298`): phase 3 -> "Web users: the users table, password sign-in, `sandbox remote` with a password
  (replaced Windows sign-in)."

### W1 acceptance

- `grep -rn "door-client\|knockOnDoor\|login/once\|onKnock\|doorPipeName\|loginOnce\|#w=\|WINDOWS_COOKIE\|sbxwin" src web native docs/web-ui.md`
  finds nothing (the design doc may mention them as history).
- `node dist/bin/sandbox.js web --help` lists `users`, `user-add`, `user-password`, `user-role`, `user-remove`.
- `npm test -- remote,web,ui-text,app,layout,menu-coverage,live-network` pass, then the full `npm test`.
- `npm run web:shots -- <scratch folder> /` with no sign-in shows the name/password form (look at the picture; if the
  preview signs in by itself, check the form in `npm run web:preview` with a private window instead).

### W1 pitfalls

- `crypto.scrypt` with N=2^15, r=8 fails on Node's default `maxmem`: pass `maxmem` (done in W1.2).
- Never use `scryptSync` or any sync hash in the server; the store's DPAPI seal is sync but only runs when the file
  changed (as `AccessStore`).
- A `*.def.ts` may import only the kernel and other `*.def.ts` files: the name rules live in `src/shared/web/users.ts`
  and are checked in the runs and the store, not in the def's zod schema.
- `AccessDataSchema` is a `strictObject`: add `sessions` with `.default([])`, or every existing `access.json` (with
  paired devices) would count as empty and sign every device out.
- Keep `windows` in `AccessData` and the `windows` caller kind until W2 (Q3's files read them).
- The password must never be in an operation's input or output, a log line, an error text or the audit log.
- `find()` must not throw on a bad name (the sign-in route calls it with anything typed).
- Tests: never call `SecretStore.dpapi()` or `HostToolsHelper.start` (they spawn Windows); use `SecretStore.memory()`
  and `FakeHelper`.

---

## W2 - `qol/web-users-cleanup`: the old settings and leftovers

Start from the release branch **after Q1-Q4 and W1 are merged**. Re-read Q4's `src/core/config/retired.ts` and
`src/host/migrate/migrations/retired-settings.ts` first (they are new in Q4).

**Files W2 owns:** `src/core/schema/web.ts`, `src/core/config/defaults.ts`, `config.example.json`, `schemas/*.json`
(generated), `src/core/config/retired.ts`, `src/host/migrate/migrations/web-windows-sign-in.ts` (new),
`src/host/migrate/registry.ts`, `src/host/remote/{access-store,index}.ts`, `src/app/kernel/access.ts`,
`src/app/features/access/{access.def,access.run}.ts`, `src/cli/manifest.ts`, `docs/configuration.md`,
`docs/commands.md`, `docs/security.md`, tests `src/selftest/{app,remote,migrate,ui-text}.test.ts`,
`src/selftest/support/web-preview.ts`.

### W2.1 The settings

- `src/core/schema/web.ts`: delete `WindowsUserNameSchema`, `RemoteUserSchema`, `RemoteUser` (`:10-27`) and the
  `windowsSignIn` and `users` fields (`:45-53`). `rememberDays.describe`: `'How many days a paired device or a web user stays signed in (from when they signed in, not renewed).'`.
  `remote.describe` (`:81`): `'(Beta) Access for web users of this PC and for paired devices.'`. Header (`:1-2`):
  "The remote group (web users of this PC, devices on your network) is off by default".
- `defaults.ts:181` and `config.example.json:361`: remove `windowsSignIn` and `users`. `npm run build` regenerates
  `schemas/config.schema.json`; commit it.
- `grep -rn "RemoteUser\b\|RemoteUserSchema\|WindowsUserNameSchema" src` -> nothing.

### W2.2 Old settings files load, and a migration removes the keys

- `src/core/config/retired.ts` (Q4's): add
  ```ts
  /** Removed with Windows sign-in to the web UI (web users sign in with a name and password instead). */
  export const RETIRED_WEB_SIGN_IN: readonly (readonly string[])[] = [
    ['web', 'remote', 'windowsSignIn'],
    ['web', 'remote', 'users'],
  ];
  ```
  and make `dropRetired` drop the paths of `RETIRED_SETTINGS` **and** `RETIRED_WEB_SIGN_IN` (one module constant
  `const ALL_RETIRED = [...RETIRED_SETTINGS, ...RETIRED_WEB_SIGN_IN];` used by the loop). Do **not** add them to
  `RETIRED_SETTINGS` (Q4's migration removes that list with the note "never available", which would be wrong here).
- `src/host/migrate/migrations/web-windows-sign-in.ts` (new, pattern `clipboard-mode.ts` and Q4's
  `retired-settings.ts`):
  ```ts
  // Windows sign-in to the web UI is gone (web users sign in with a name and password): removes
  // web.remote.windowsSignIn and web.remote.users from config.json (comments stay). Old files load either way.
  ```
  `id: '2026-12-web-windows-sign-in'`, `introducedIn`: `'1.36.0'` if `package.json` on your base says `1.35.x`, else the
  next minor of that version; `scope: 'user'`, `needsIdleSandbox: false`,
  `summary: 'Removes the Windows sign-in settings of the web UI (web users with a name and password replace them).'`;
  `applies`: the user file has any `RETIRED_WEB_SIGN_IN` path (`_.has(file, path)`); `touches` as clipboard-mode;
  `run`: if `web.remote.users` is a non-empty array, `note('web.remote.users listed ' + n + ' Windows user' + (n === 1 ? '' : 's') + ': add each again as a web user (Remote access > Add a web user).')`;
  then `removeValues(ctx.configPath, present, 'removed (Windows sign-in is gone)', note)`.
  Append it **last** in `registry.ts` (never reorder).
- Tests (`migrate.test.ts`, next to Q4's retired-settings tests): a user file with
  `{ "web": { "remote": { "windowsSignIn": true, "users": [{ "name": "bob", "role": "view" }] } } }` loads through
  `loadConfig` (or the helper Q4's tests use) and `ConfigSchema` validates the result; the migration applies, removes
  both keys, keeps a `// comment` in the file, notes the "add each again" line; on a file without them `applies` is
  false; `dropRetired` drops them from a `.sandbox-config.json` object too.

### W2.3 The access status and the page

- `access.def.ts`: delete `WindowsRowSchema` (`:29-34`) and the `windowsSignIn`, `users`, `windows` fields of
  `AccessStatusSchema` (`:45-49`); header line about "other Windows users" if any is left.
- `access.run.ts`: delete `windowsSignIn`, `users` (`:60-61`) and `windows` (`:74-76`); the revoke-all confirm title
  (`:105`): `'Sign out every device and web user now?'`; its message (`:111`): `'Everyone is signed out, and a code not used yet is void.'` (unchanged).
- `support/web-preview.ts` `sampleAccess()`: delete `windowsSignIn`, `users`, `windows`; `ui-text.test.ts:252-259`:
  delete `windows: []` and `users: []` from the "access off" sample.

### W2.4 The access list and the caller kind

- `access-store.ts`: delete `WindowsGrantSchema`, `WindowsGrant`, `MAX_WINDOWS_GRANTS`, the `windows` field of
  `AccessDataSchema` and `EMPTY_ACCESS`, and every `windows` filter (`withoutExpired`, `revoke`, `revokeAll`).
  Old files: in `read()`, before `AccessDataSchema.safeParse`, pass the opened value through
  ```ts
  /** access.json of 1.35 and before had Windows sign-ins: dropped (they no longer let anyone in). */
  function withoutWindows(value: unknown): unknown {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || !('windows' in value)) return value;
    const { windows: _windows, ...rest } = value as Record<string, unknown>;
    return rest;
  }
  ```
  Header: drop "Windows sign-ins of older versions".
- `remote/index.ts`: drop `type WindowsGrant`.
- `src/app/kernel/access.ts`: delete the `windows` kind and its `case`s.
- Tests: `app.test.ts:573` -> `{ kind: 'user', id: '0123456789abcdef', name: 'bob', role: 'control' }`;
  `remote.test.ts:224` -> `r.lan.enabled === false && r.rememberDays === 30 && r.lan.address === ''` and the message
  "everything remote is off by default (loopback and the token only, as before)"; `:229` message "... the web UI or LAN
  mode"; `:339-343` drop the `windows` keys; `:388` -> `{ kind: 'user', id: 'a', name: 'bob', role: 'control' }`;
  `:399,:406` key `'web.remote.users'` -> `'web.remote.lan.enabled'`. Add to the access-store section: an
  `access.json` sealed with a `windows: [...]` list and one device loads with that device kept.

### W2.5 CLI texts (`src/cli/manifest.ts`)

- `web` (`:643-674`): examples add `'sandbox web user-add sam        let sam sign in on this PC with a password'`;
  the `action` description: `'start, stop, status, open; devices, allow-device, revoke, revoke-all, lan-on, lan-off; users, user-add, user-password, user-role, user-remove (remote access)'`;
  the `id` argument description: `'(revoke) the id from sandbox web devices; (user-*) the web user's name'`;
  the `--role` option description: `'(allow-device, user-add, user-role) view or control (default view)'` and its
  `when: ['allow-device', 'user-add', 'user-role']`; `--yes`: `'(revoke-all, lan-off, user-remove) do not ask first'`.
- `remote` (`:677-687`): summary `'(beta) the menu over the web UI of this PC, signed in as a web user with a name and password'`;
  examples `'sandbox remote                 asks your web user name and password, then opens the menu'` and
  `'sandbox remote --browser       open the sign-in page in your browser'`; argument
  `{ name: 'name', description: 'your web user name (asked when left out)', required: false }`; `--browser`:
  `'open the sign-in page in your browser instead of the menu'`.
- Run `npm test -- cli,menu-coverage` (Q1's `cli.test.ts` may pin help texts: update the pins that moved).

### W2.6 Docs

- `docs/commands.md`: after the `revoke-all` row add
  `| `sandbox web users [--json]`, `user-add <name> [--role view\|control]`, `user-password <name>`, `user-role <name> --role view\|control`, `user-remove <name>` | people who sign in to your web UI on this PC with a name and password ([web users](web-ui.md#other-people-on-this-pc)) |`;
  the `sandbox remote` row: `| `sandbox remote [name] [--browser]` | the menu over the web UI of this PC, signed in as a web user; or `--browser` for the sign-in page |`. Re-run Prettier on the table.
- `docs/configuration.md`: check every `web.remote` mention; nothing names `windowsSignIn` or `users` afterwards.
- `docs/security.md` (remote access section): replace the "**Other Windows users** ..." bullet with
  "- **Web users** sign in on this PC with a name and password you set (scrypt with a salt per user; five wrong
  passwords lock a name for up to 15 minutes; your own sign-in is never locked). The list is sealed with DPAPI in your
  storage. Their cookie only works from the Windows account that signed in, and ends after
  `web.remote.rememberDays`, a new password, removal or Sign out everyone."
- `grep -rn "windowsSignIn\|Windows sign-in\|remote.users\|WindowsGrant\|kind: 'windows'" src web docs README.md config.example.json`
  -> only the migration, `retired.ts`, `docs/design/*` history lines and the W1 test of old `access.json` files.

### W2 acceptance

- `npm run build` (schemas regenerated and committed), full `npm test` prints `ALL TESTS PASSED`, `npm run lint`,
  `npm run format:check`.
- `node dist/bin/sandbox.js config get web.remote` shows no `windowsSignIn` / `users`; a temp config file with them
  loads (`node dist/bin/sandbox.js --config <temp file> config get web.remote` works).

### W2 pitfalls

- Never edit or reorder a shipped migration; append yours after Q4's.
- `introducedIn` must not be lower than the version that ships it.
- Do not put the web paths into `RETIRED_SETTINGS` (wrong note from Q4's migration); use `RETIRED_WEB_SIGN_IN`.
- After removing `windows` from `AccessDataSchema`, old files fail the strict schema unless `withoutWindows` runs
  first; without it every paired device is signed out.

## 4. Changelog suggestions (for the coordinator)

- W1: "Web UI: other people sign in on this PC with a name and password you give them (`sandbox web user-add`,
  Remote access > Web users); Windows sign-in through a named pipe is gone. Your own wrong-token counter no longer
  counts tries from your own account."
- W2: "Settings `web.remote.windowsSignIn` and `web.remote.users` removed (a migration takes them out of
  config.json; add those people again as web users)."

## 5. Proposals, not in these packages

1. Password sign-in on the LAN listener (HTTPS) for people with their own phone, instead of pairing: needs the
   owner's go-ahead (a new way in from the network).
2. A "Sign out" per web user without changing the password (today: a new password, removal, or Sign out everyone).
3. Showing a lockout on the Remote access page (the counters are in the server's memory; the page cannot see them).
