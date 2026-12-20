# Remote access: web users and phones

Status: **built (beta)**, phases 1-5 below. Windows sign-in (the named pipe, `sandbox remote` knocking,
`web.remote.windowsSignIn` and `web.remote.users`) was replaced in 1.36 by **web users** with a name and password
(owner's decision, audit answer 10.7): section 1. Everything here is **off by default**: with the default settings the web UI
is exactly what it was, loopback only behind the token link. User docs: [web-ui.md](../web-ui.md#remote-access).

## The goal

"Log in on the web UI from my phone or as another user of this PC, and see, manage and control everything; the same for
the menu as another user; Windows authentication; all configurable; remember access for x days." Changed later: "a
basic users table with a username and password, remove the windows bullshit".

## The one fact that shapes everything

The web UI server runs **as the owner** (the Windows user who ran `sandbox web start`). Whatever a browser asks it to
do is done with the owner's rights, settings, logins and projects: starting agents that run code, stopping the
sandbox, reading the owner's folders through the folder picker. So **access is control**: a remote user with "full
control" can do nearly what the owner can at the keyboard. The design therefore:

1. never lets anyone in without an explicit grant by the owner (a web user the owner added, or a device the owner paired on
   their own screen);
2. gives every grant a role, checked on the server for every call (the browser hides what it may not do, the server
   refuses it either way);
3. keeps a small set of things for the owner alone, whatever the role (who has access, logins and secrets, stopping the
   web server), so a stolen phone can never add another device or read a secret;
4. expires every grant and lets the owner revoke one or all at any time;
5. writes every remote action (and every refusal) to the audit log, with who did it;
6. stays on the local network: never reachable from the internet (section 3).

## Who is who

| Principal | How they get in | Where | Role |
| --- | --- | --- | --- |
| **Owner** | The token link (`sandbox web open`), as today | loopback | everything |
| **Web user** | A name and password the owner gave them, typed into the sign-in page (or `sandbox remote`) | loopback only | from the users table |
| **Device** (phone, tablet, another PC) | Opens the PC's address, types a one-time code the owner shows, then a remembered cookie | LAN only (HTTPS) | chosen when allowing it |

Roles:

- **view**: the status pages only (sandbox status, sessions, engine, updates, the apps catalogue; each says so with
  `access: 'view'`), terminals read-only (the server drops keystrokes at the bridge, not the page). A viewer sees
  terminal output (which can show code and anything an agent prints). Accounts, the GitHub login, logs, the audit log,
  settings, projects and PC folder paths are the owner's. Never secret values, session tokens or session addresses.
- **control**: an explicit list, everything else is the owner's: start an agent in a project the sandbox has, type
  into terminals (a shell the owner opened too), restart and close sessions, stop the sandbox, show or hide its window, start apps, run the health check, and
  change a short list of harmless settings (`attach.*` and `resume.*`). **Control can read whatever the
  owner's agents can read, including their logins** (typing `cat ~/.claude/.credentials.json` into an agent's
  terminal): give it only to people you would let use your keyboard.
- **owner** (never given to anyone else): everything not on the control list, including remote access and devices,
  logins and tokens (accounts, GitHub, VPN), projects, roots and mappings, every other setting (secrets stripping,
  network, storage, sharing, audit, agents' folders and environment), importing settings, data cleaning, updates, the
  folder picker (`files.browse`, it lists the owner's disk), stopping the web server, and opening a new shell
  (`sessions.shell`: a shell runs anything as the owner, so it is never opened remotely).

Each definition in the shared core says what it needs with `access: 'view' | 'control' | 'owner'` or a pure function
of its input. **The default fails closed**: a query and an operation both need owner; a definition is open to
view or control only when it says so, and `settings.set` / `settings.reset` only for the harmless keys. `createRpcHost` checks
it before it runs anything; the web server's RPC socket checks it again for every call and every subscription, with
the caller's role as it is now (not as it was when the socket opened).

## 1. Web users

**Chosen: a table of web users, each with a name, a role and a password** (owner's decision: "a basic users table with a
username and password"). The owner's own sign-in (the token link) and devices on the LAN (pairing codes) are unchanged.

- **Where it lives.** `<storage>\web\users.json`, next to `server.json` and `access.json` in the web state's private
  folder (`protectPrivateFolder`; never mapped into a sandbox). The whole table is sealed with `SecretStore` (DPAPI,
  current user). It is not in `config.json`: settings are exported, shown and shared; a hash does not belong there.
- **Hashing.** `node:crypto` `scrypt`, async (never `scryptSync` in the server), N = 2^15, r = 8, p = 1, 32-byte key, a
  random 16-byte salt per user, `maxmem` 64 MiB. Algorithm, N, r, p, salt and key are stored per user so the cost can
  rise later. Passwords are NFC-normalised, compared with `crypto.timingSafeEqual`. Stored parameters are bounded by
  the file schema (N a power of two 2^14..2^20, r 1..16, p 1..4) so a damaged file cannot ask for gigabytes.
- **Unknown names** are verified against a dummy hash of the same cost and get the same answer, "Wrong name or
  password.": neither the time nor the text tells which names exist.
- **Limits.** Per name: 5 wrong passwords within 15 minutes lock that name (any name typed, known or not) until the
  oldest of them is 15 minutes old; a new password unlocks it. For the whole server: at most 30 password sign-ins a
  minute and 2 hashes at once. These counters are separate from the token login's: password tries never lock the
  owner out. A stranger can lock a known name for 15 minutes; the owner sets a new password to end it.
- **The owner is never locked out.** The token login's own counter (8 wrong a minute) does not count tries from the
  owner's own Windows account (when the HostTools helper can tell). Removing or locking a web user never touches the
  token login.
- **The cookie.** `sbxuser=<16 hex id>.<64 hex token>`, `Path=/; HttpOnly; SameSite=Strict; Max-Age=<rememberDays>`,
  no `Secure` (plain loopback). Only the token's SHA-256 is kept, sealed, in `access.json` (`sessions`). Fixed lifetime,
  not renewed by use. Valid only while the user exists and was issued after the user's last password change.
- **Where it works.** The loopback listener only. The LAN listener answers 404 to `/api/login/user` and never accepts
  `sbxuser`: devices on the network still pair with a code (each listener accepts a fixed set of credentials).
- **Binding (second layer, invisible).** When the helper runs, the session records the Windows SID of the connection
  that signed in, and every later connection with that cookie must come from the same Windows account (`peer` check, as
  the owner's cookie already is). If the helper is running but cannot tell who the connection is, sign-in is refused
  (fails closed). No setting.
- **Roles.** owner (token link) > control > view. A web user has `view` or `control`, read from the table on every
  request and RPC call; never owner. Removing a user closes their open pages within 30 s.
- **CSRF, Host, Origin, CSP.** Unchanged: both routes need the `X-Sandbox-Web: 1` header, an `Origin` that is the page, a
  loopback `Host` and a JSON body (16 KiB cap). No CORS.
- **Sign-out.** `POST /api/logout` ends the session the cookie names and expires the cookie. Removing a user, a new
  password, signing a user out (`sandbox web user-signout`), "Sign out everyone" and expiry end sessions too.
- **Audit.** Every password sign-in (ok / refused, with the reason), lockout and sign-out is a `k: 'remote'` audit line
  (`who: web user <name>`); every RPC call of a web user is logged like a device's. The typed name is reduced to
  `[a-z0-9._-]`, 32 characters, before it is logged.
- **Passwords never travel elsewhere.** A password is asked only through `io.secret` (hidden on every surface), never
  an operation input or output, a CLI argument, a log line or an error text.
- **Known residual risk.** Another local user who takes the port while the owner's web UI is not running can show a
  fake sign-in page and learn a web user's password (not a Windows password). The docs say so; a new password ends it.

Why the sign-in binding is only a second layer: the TCP connection's session is not an identity. Anything that relays
loopback connections into a user's session (WSL's localhost relay, `ssh -L`, VS Code or dev tunnels, a dev server's
proxy, a sandbox's port forwards) would look like that user, and the PID in the TCP table can outlive its process. The
password is the credential; the Windows account only narrows where the cookie works.

**The owner's own cookie has the same port problem today** (finding C1 below): it is outside this change, passed to
the security sweep, and the recommended fix is to stop sending the login as an ambient cookie on loopback.

## 2. The menu for a web user

What exists stays: with `sharing.otherUsers` on, another user's own `sandbox` (CLI and menu) uses the owner's running
sandbox through the shared `run\` folder (sessions, attach, exec, stop with a typed confirmation; `ownerRule`,
`ctx.borrowed`). It needs no web server and gives no access to the owner's settings or program.

New: **`sandbox remote [name]`** is the menu drawn over the owner's program: every view of the shared core, drawn by the
menu's own renderer (`render-view.ts`), with every query and operation sent over the owner's RPC socket after a
password sign-in as a web user (it asks the name and password; the port is `web.port` of the user's own settings). The server checks the role, writes the audit line and runs it as the owner, the same code path
as the browser. A role of control may then do what `ownerRule` refuses a borrower (restart, show the window), because
the owner chose that role for that person; view or an unlisted user gets nothing new.

## 3. Phones on the local network (LAN mode)

Opt-in (`web.remote.lan.enabled`, default off). When on, the server opens a **second, HTTPS-only listener** on one
private address of this PC; loopback stays as it is.

**Local network only, never the internet.** This is a hard rule, not a default:

- The listener binds only to one private IPv4 address of this PC (10/8, 172.16/12, 192.168/16). It never binds to
  `0.0.0.0`, `::` or a public address, and a configured public address is refused with the reason. IPv6 is not
  supported at all (no listener on it).
- Every connection is checked again in the server, whatever the socket received: its peer must be a private IPv4
  address (or loopback on the loopback listener); anything else is dropped before a byte of HTTP is read.
- The firewall rule is limited to the Private profile and `LocalSubnet`.
- No tunnels, relays, UPnP or NAT-PMP port mapping, public host names or "share a link" services: the program has
  none and never will add one. Reaching it from outside your home network would need you to set up your router to
  forward the port yourself, which the docs tell you not to do (and the peer check refuses a public peer even then).

- **Address**: `web.remote.lan.address` or, when empty, this PC's private IPv4 address on a real adapter (never
  `0.0.0.0`, a public address, link-local, or a Hyper-V `vEthernet` adapter, which is the sandbox's network). A
  configured address that is not one of this PC's private addresses is refused.
- **Who may connect** (checked when the connection opens, before any HTTP): the peer must be a private IPv4 address
  **in the chosen adapter's own subnet** (on-link), must not be one of this PC's own addresses (a local user uses
  loopback, so a local squatter cannot replay a device cookie through the LAN address), and must not be in the subnet
  of any `vEthernet` adapter, listed again at every check (the sandbox's Default Switch subnet changes every boot).
  The guest is hostile and can reach the host's adapters.
- **What each listener accepts** (fixed): the LAN listener serves the app's files, `POST /api/pair` and requests with
  a device credential, nothing else (no token login, no Windows sign-in, no `/api/stop`). The loopback listener never
  accepts a device credential.
- **Network profile**: when LAN mode starts, `native\scripts\get-network-profile.ps1` (run by path) gives the chosen
  adapter's network category and name. It starts only on a **Private** network, and only on the network it was turned
  on for (its name is kept when `sandbox web lan on` runs): a laptop on a café network that is wrongly marked Private
  does not open up.
- **Port**: `web.remote.lan.port` (default 47801).
- **Certificate**: made once, in TypeScript (`node:crypto` makes an EC P-256 key and signs; a small DER encoder writes
  the X.509 certificate, 397 days, SAN IP entries, serverAuth, tested against `crypto.X509Certificate`: Node 22 has no certificate builder, and this avoids a
  dependency and an elevated `New-SelfSignedCertificate`). Subject alternative names: the private address(es) and the
  PC's name; not a CA (a CA key on the PC that a phone trusts could vouch for any site). The private key is sealed with
  `SecretStore` (DPAPI) in `<storage>\web\tls.json`. It is never replaced quietly: a new one is made
  only when it is about to expire (a command to replace it on request is a follow-up).
- **Trust on the phone**: the phone's browser warns about a self-signed certificate once. The PC shows the
  certificate's SHA-256 fingerprint next to the address and the code, to compare with what the phone's browser shows
  (where it shows one). An attacker who intercepts the connection also serves the page, so nothing in the page can
  check the certificate: comparing is for a person. **A certificate warning after the first time means stop**: the
  docs say so plainly.
- **Firewall**: `sandbox web lan on` runs `native\scripts\set-web-firewall.ps1` elevated (one UAC prompt) to add an
  inbound rule "Agent Sandbox web UI (LAN)": TCP, that one port, profile Private only, remote address LocalSubnet,
  program = this Node. The request is a JSON file in a private temp folder; the script checks everything again: the
  rule name is exactly ours, the action is add or remove, the port is 1024-65535 and not a well-known one, the profile
  is Private, the remote address is LocalSubnet, the program path is an existing `node.exe` and not under a temp
  folder; the rule also names the local address. `lan off` removes the rule (only a rule with exactly our name). Node binds its sockets exclusively on Windows
  (libuv uses `SO_EXCLUSIVEADDRUSE`), so another program cannot share the port while the server runs. On a network
  marked Public nothing gets through, by design.
- **The address** is shown plainly on the PC: `sandbox web status`, the menu's Web UI page and the web UI's Remote
  access page all say "On your network: https://192.168.1.20:47801". The phone types it into its browser. No QR code
  (the user's choice: one less thing to build and trust).
- **Allowing a new device** (chosen over "a device asks, the owner approves": with approval alone, whoever asks first
  while the owner is looking gets in, and two phones look the same; a code typed on the phone proves the person holding
  it can see the PC's screen). The owner (token login, CLI or menu; never a device or a web user: the operation
  needs owner) chooses "Allow a new device", picks a role (**default view**; control is one choice away), and gets:
  - a one-time code, 8 characters of Crockford base32 shown as `ABCD-EFGH` (40 bits), valid **5 minutes**, one use;
  - limits that slow guessing without letting one LAN host lock the owner out: 5 wrong codes a minute per address,
    and a code that has seen 10 wrong tries in total is void (the PC then says "a device kept typing wrong codes").
    40 bits against at most 10 tries is a 1 in 10^11 chance.
  Only the code's SHA-256 is stored (sealed); one pending code at a time (a new one replaces it).
- **The phone**: the page it opens (not signed in) asks for the code and a name for the device, and trades them
  (`POST /api/pair`: JSON, the CSRF header, exact `Host` and `Origin: https://<address>:<port>`) for a device
  credential: cookie `__Host-sbxdev` = `<device id>.<32 random bytes>`, `HttpOnly; Secure; SameSite=Strict; Path=/`,
  `Max-Age` = the remember time. Only the token's SHA-256 is stored, sealed with `SecretStore` in
  `<storage>\web\access.json` (the private folder of the web state); a device is looked up by id, then its hash is
  compared in constant time. The device's name and the address it paired from are cleaned (`safeText`, 40 characters)
  and shown on the PC.
- **Devices** are listed (name, role, address, paired, last seen, expires) on the Remote access page, the CLI
  (`sandbox web devices`) and the menu, and can be revoked one by one or all at once. Turning LAN mode off revokes
  every device.
- Host and Origin checks extend to the LAN listener's own `<address>:<port>` (`https://` only); everything else
  (CSP, CSRF header, no CORS) is unchanged.

## 4. Remember access

`web.remote.rememberDays` (1-90, default 30): how long a device or a web user's sign-in stays signed in. **Fixed, not
sliding**: the credential ends that many days after it was issued, however often it is used, so a stolen one cannot
live forever; allowing the device again (or signing in again) starts a new period. Revocation works at
any time, for one or for all: `sandbox web revoke <device>|--all`, the page, the menu. Every credential has an id and
an issue time, and "revoke all" moves an epoch, so nothing revoked ever comes back (removing and re-adding a user does
not revive their old cookie). Changing the setting applies to new credentials. Turning LAN mode off revokes every
device; taking a web user off the list or setting a new password ends their access at once.

## 5. Roles, enforcement and the audit log

- The server knows the caller of every request and socket: owner (token cookie), web user (bound cookie) or device
  (device cookie). `/api/me` tells the page who it is and what it may do, so the page disables what the role cannot
  do; the server refuses it either way.
- RPC: the socket checks the caller's role **as it is now** before every call and every subscription, and
  `createRpcHost` checks again before it runs. A refusal is a normal error ("Your access is view only.").
- Terminals: view opens them read-only (the bridge drops keystrokes); new sessions need control.
- **Open sockets end with the access**: every socket remembers its credential; revoking, expiry, taking a
  user off the list or turning LAN mode off closes them (checked when the access changes and every 30 seconds).
- `/api/stop` (stopping the web server) is the owner's.
- **Audit**: every remote operation (who, what, ok/refused/failed), sign-ins, pairings, wrong codes and revocations
  are written to the audit log (`k: 'remote'`) of the owner's data set, so the Activity page and
  `sandbox audit --kind remote` show them. Owner calls through the token link are not "remote" and are not logged there.

## 6. Settings

All under `web.remote`, never in `LocalOverrides` (a repo's `.sandbox-config.json` cannot set any of it; a self-test
checks that), with the defaults keeping today's behaviour:

| Setting | Default | What |
| --- | --- | --- |
| `web.remote.rememberDays` | `30` | 1-90 days, fixed: a paired device or a web user's sign-in. |
| `web.remote.lan.enabled` | `false` | The HTTPS listener for devices on your network. |
| `web.remote.lan.port` | `47801` | 1024-65535, not `web.port`. |
| `web.remote.lan.address` | `""` | Empty: this PC's private address; else one of them. |

Web users are not settings: they are in `<storage>\web\users.json`, managed with `sandbox web user-*` and the Remote
access page.

Every setting but a short list of harmless ones is owner-only on every remote surface.

## Threats and answers

| Threat | Answer |
| --- | --- |
| Someone on the internet | Not reachable: private address only, Private profile + LocalSubnet rule, non-local peers dropped in the server, no tunnels or port mapping. |
| Another local user without a grant | Nothing works without a token or a web user's password: scrypt, 5 wrong a name in 15 minutes, 30 a minute in all. |
| A local process steals a web user's cookie (via another 127.0.0.1 port) | The cookie only works from the Windows account that signed in (when HostTools runs). |
| A local user squats the port while the web UI is off and fakes the sign-in page | They learn a web-UI-only password; set a new one if it happened. |
| Someone locks out the owner with wrong tries | The owner's token tries from their own account are never counted; password limits are separate. |
| Someone on the LAN | Needs a device credential; allowing a device needs a 5-minute one-time code from the owner's screen; limits. |
| MITM on the LAN while allowing a device | Not fully solvable in a page. The certificate warning, the fingerprint on the PC, the device's address shown on the PC, default role view, "a later warning means stop". |
| The sandbox reaches the LAN listener | Peers from `vEthernet` subnets and non-on-link peers are dropped, and it still needs a credential. |
| A stolen phone | Its role at most (never owner): no new devices, no secrets, no settings beyond the harmless ones; revoke it; it expires. |
| A control user escalates to owner | Operations are owner by default; control is an explicit short list; settings only the harmless keys. What remains is documented: they can read what the agents can. |
| Revoked but still connected | Its sockets are closed; every call re-checks. |
| A repo turns it on | `web.*` is not in `LocalOverrides`. |
| Brute force | Codes: 40 bits, 5 wrong a minute per address, void after 10, 5 minutes; device tokens 256 bits. |
| DNS rebinding, CSRF, other sites | Host must be our loopback or LAN `address:port`; Origin checked; CSRF header; `SameSite=Strict`; no CORS. |

## Second opinion

(Written for the Windows sign-in; the pipe rows below are history. Web users replaced it, see section 1.)

An Opus advisor reviewed the first draft of this design. Their findings and what changed:

| | Finding | Answer |
| --- | --- | --- |
| C1 | The owner's existing loopback cookie is sent to every port of 127.0.0.1, so another local server the owner visits can take it and replay it. | True today, outside this change. Passed to the security sweep (it owns `auth.ts`); recommended fix: the login as a header or WebSocket protocol from port-scoped storage. Windows cookies get the per-connection user check; device cookies are refused on loopback and from this PC's own addresses. |
| C2 | "control" was nearly owner: settings like mappings, roots, agents' folders and environment, secrets stripping, network, storage, audit, the updater and the folder picker let a control user escalate or take secrets. | Adopted: operations are owner unless they say control; control is a short explicit list; `settings.set`/`reset` allow control only for harmless keys; documented that control reads what agents read. |
| C3 | A TCP connection's session is not an identity (WSL relay, `ssh -L`, tunnels, the sandbox's port forwards, PID reuse). | Adopted: identity from a named pipe client's token (`ImpersonateNamedPipeClient`, integrity and AppContainer checks), handing out a one-time link; the TCP check is kept only as the second layer for Windows cookies (full 4-tuple, process start time). |
| H1 | Revocation must reach open sockets. | Adopted: sockets carry their credential, are closed on change and checked every 30 s; every RPC call re-checks the role; the terminal bridge drops a viewer's keystrokes. |
| H2 | The sandbox can reach the host's LAN address from the Default Switch subnet. | Adopted: on-link peers of the chosen adapter only, `vEthernet` subnets listed at every check and refused. |
| H3 | Each listener must accept a fixed set of credentials. | Adopted (see "What each listener accepts"). |
| H4 | The pairing MITM cannot be fixed in the page. | Agreed: default role view, a long-lived certificate never replaced quietly, the device's address on the PC, "a later warning means stop". A PC-side approval step is an open decision for the user (they asked for the simpler of code or approval). |
| H5 | The firewall rule is loose; a laptop on a wrong "Private" network. | The rule is kept to Private + LocalSubnet + this Node; LAN mode starts only on a Private network and only the one it was turned on for. A rule only while running would need UAC at every start: not done. |
| M1 | View is about integrity, not confidentiality. | Documented; no secret values, tokens or endpoints reach non-owners. "View without terminals" is an open decision. |
| M2 | `sandbox remote` races; does it bypass `ownerRule`? | The pipe check replaces the port check; the record folder is not writable by the group; a control role may do more than a borrower, by the owner's choice (documented). |
| M3 | Epochs for credentials. | Adopted. |
| M4 | A global lockout lets any LAN host block pairing. | Adopted: per-address limits; a code is void after 10 wrong tries, and the PC says so. |
| L1-L4 | Exact Origin/Host on `/api/pair`; notify sign-ins; DER encoder tested against `X509Certificate`; a test that control cannot set protected settings. | Adopted (notifications as audit lines and the devices list). |

A second pass (on the revised section 3) added:

| | Finding | Answer |
| --- | --- | --- |
| C1+ | `sandbox web open` can hand the token link to a squatter on the web port. | Passed to the security sweep with C1 (check that the listening socket's process is the owner's before putting a token in a URL; the helper's `peer` check can do it). |
| H2 | The TCP-table lookup can race (process exit, PID or port reuse). | Adopted in the helper's `peer` check: table, then session, then table again; same PID, ESTABLISHED, the server-side row is ours; users compared by SID, not session number. |
| H6 | The guest reaches the LAN listener through the Default Switch's forwarding. | Adopted: the firewall rule also names the local address; every accepted socket's `localAddress` must be the address we bound; peers in any `vEthernet` subnet are dropped. |
| M1 | Names in `web.remote.users` are ambiguous. | Adopted: names are turned into SIDs by Windows (`LookupAccountName`) and SIDs are compared. |
| M4 | A helper process per connection invites a denial of service. | Adopted: one long-running helper (`HostTools web-helper`, JSON lines on stdin/stdout) serves the pipe, the peer checks and the name lookups; its queue is capped. |
| M7 | Another HTTPS server on the same address (a forwarded sandbox port) would receive the device cookie. | Documented. |
| L1 | `localhost` in `hostAllowed` lets a squatter on `[::1]` catch requests. | Passed to the security sweep (it owns `auth.ts`). |
| L2 | Certificates: SAN IP entries, serverAuth, at most 397 days (Apple). | Adopted: 397 days; the PC shows when it ends; renewed only on request. |
| L3 | Code attempts with no code pending must not count. | Adopted. |
| L4 | The elevated script must hash the bytes it reads. | Adopted: it reads the request once, checks its SHA-256 (given as a parameter) and parses those bytes. |

## Phases

1. Settings and this document.
2. The access store (devices, sealed token hashes, codes, expiry, epochs, revocation), the roles in the shared core,
   `createRpcHost` and the RPC socket, the audit lines.
3. Web users: the users table, password sign-in, `sandbox remote` with a password (replaced Windows sign-in).
4. LAN mode: address and peer checks, certificate, the HTTPS listener, the network profile and firewall scripts.
5. The Remote access page (web, menu, CLI) with "Allow a new device", the address and the devices; the phone's code
   screen.
