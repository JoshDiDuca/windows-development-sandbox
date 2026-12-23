# Configuration

## Your settings

The easiest way is the menu: `sandbox`, then **Settings**. Every setting is listed with its value and what it does.
Pick one to change it or reset it. Changes are saved to your settings file, keeping its comments, and only when the
result is valid.

From the command line:

- `sandbox config set sandbox.memoryMb 8192`, `get`, `reset` and `list` change and show single settings.
- `sandbox config init` creates `~/.agent-sandbox/config.json` with every setting and its default (see
  [config.example.json](../config.example.json)). Keep only what you change. Comments and trailing commas are allowed.
- `sandbox config show` prints your settings with the defaults filled in.
- `sandbox config schema` shows how to get help and autocomplete in VS Code.
- `--config <file>` or `AGENT_SANDBOX_CONFIG` uses another file.

**Sharing settings with a team.** `sandbox config export team.json` writes only what differs from the defaults.
`sandbox config import team.json` shows each change (`sandbox.memoryMb: 8192 -> 4096`) and asks; a change that loosens one of your protections (the ones a project file
may only tighten, other users' access) is listed apart and asked about on its own, and `--yes` never makes it. Secrets
(API keys), the data folder (`storage.root`) and folders or files of this PC are never exported or imported
(`--with-paths` exports the folders and files). Both commands say what they skipped. The menu has the same under
Settings > General.

**`auto`.** Type `auto` for any number setting. Where the setting takes it (`sandbox.memoryMb`, `pageFileMb`,
`agentMemoryHeadroomMb`) `"auto"` is stored; for the others (`sandbox.maxMemoryMb`, `reserveHostMb`, `cpuLimit`, ports ...)
it puts the default back, which removes the line from your file (in a project file: not set, so your own setting
applies). `sandbox config set sandbox.maxMemoryMb auto`, the menu and the web all do the same. The menu shows an unset
number as `auto (default: 128 GB)`.

**Recommended settings.** `sandbox config recommend` looks at this PC (memory, processors, graphics card, disks), lists
the settings worth changing with the reason for each, and asks which to apply (`--apply` applies all, or name the ones
you want). `sandbox config recommendations` only shows the list (`--json` for scripts). It looks at your own settings
only, and never turns on or loosens a protection.

**Reset to defaults.** `sandbox config defaults [setting or group] [--category <id>] [--scope project]` puts one setting,
a group, a category or every setting back to its default. It shows the list and asks first (`--yes` answers it). The data
folder and secrets are kept. Settings that would loosen a protection (networking, git access, clipboard ...) are asked in
a second question that `--yes` never answers; without that answer they stay, and naming one setting resets just it.

Both keep your old file next to it as `config.json.bak-<date>-<time>`; the newest 5 stay (a project file's backups go
to `<user folder>\backups\project-config\`, outside the repository). The menu has them under
Settings > General (Reset to defaults is also on the "This project" tab); the web has them as Settings actions.

## Common settings

| Setting                                        |                                                                                                                                                                         |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultHarness`                               | the agent `sandbox launch` starts (default `claude`)                                                                                                                    |
| `toolchains.<lang>.enabled`                    | `true`, `false` or `"auto"` (only when the project uses it). Every tool works like this, Bun, uv and VS Code too. A project file can set it                             |
| `toolchains.<lang>.version`                    | default versions; the project's version files still win                                                                                                                 |
| `toolchains.environment`                       | extra environment variables, such as registry mirrors (not for secrets)                                                                                                 |
| `toolchains.node.maxHeapMb`                    | Node's memory ceiling in MB for the agent and every terminal (`NODE_OPTIONS=--max-old-space-size`); default 4096, 0 = Node's own default                                |
| `databases.<db>.enabled`, `.port`              | `true`, `false` or `"auto"`, and the port inside                                                                                                                        |
| `apps.install`, `apps.custom`                  | apps from the catalogue, and programs of your own ([apps](toolchains.md#apps-and-tools))                                                                                |
| `sandbox.memoryMb`, `.headless`, `.networking` | RAM (`"auto"`, see [CPU, RAM and GPU](#cpu-ram-and-gpu)), no window, internet on or off                                                                                 |
| `sandbox.clipboard`                            | `"text"` (default), `"shared"` or `"off"` ([Copy and paste](#copy-and-paste)). `true` / `false` from older versions mean `"text"` / `"off"` |
| `sandbox.clipboardDirection`                   | `"both"` (default), `"toPc"` or `"toSandbox"`; only for `"text"`                                                                          |
| `sandbox.vGpu`                                 | give the sandbox your GPU (default off). With some graphics drivers, heavy use can freeze the whole PC: leave it off unless a program needs the GPU                     |
| `sandbox.keepAwake`                            | keep this PC from sleeping while a sandbox runs (default on). The screen may still turn off, and closing a laptop lid still sleeps it                                   |
| `attach.auto`                                  | starting an agent attaches this terminal (like `-t`)                                                                                                                    |
| `attach.autoHide`                              | hide the sandbox window whenever a terminal attaches (`sandbox show` brings it back)                                                                                    |
| `attach.confirmCtrlC`                          | (default on) a single Ctrl+C (also Ctrl+D, Ctrl+Z, Ctrl+\) is held back, and not sent to the agent (a hint points at Esc), so no Ctrl key cancels its work or its subagents. Off: a lone Ctrl+C is sent again. Esc still stops an agent. After you copy (select with the mouse: the sandbox window copies on select) or the agent copies, Ctrl+C is not sent until you press another key or click, also in the web terminal and whatever this setting says; Esc still stops an agent |
| `provisioning.git.access`                      | `full`, `readonly` or `none` ([git access](security.md#git-access))                                                                                                     |
| `provisioning.git.attribution`                | (default **off**) AI attribution in commits and pull requests. Off = none from any agent: see [AI attribution](#ai-attribution). A project file cannot turn it on |
| `provisioning.claude.autoModeSandboxContext`  | (default **on**) tells Claude Code's auto mode it runs in a disposable sandbox: see [Auto mode](#auto-mode-in-the-sandbox). A project file cannot turn it on |
| `secrets.allow`, `secrets.patterns`            | let named variables through, or strip more ([secrets](security.md#secrets))                                                                                             |
| `downloads.requireChecksum`                    | refuse downloads that have no published checksum (default off; downloads that have one are always checked)                                                              |
| `sharing.otherUsers`                           | let other Windows users of this PC use a sandbox you start ([several users](security.md#several-users-on-one-pc)). Default off; your settings only                      |
| `web.enabled`, `web.port`, `web.openOnLaunch`  | **(Beta)** the [web UI](web-ui.md) on `127.0.0.1:47800`. With `web.enabled` on, every sandbox start also starts it; `web.openOnLaunch` also opens your browser          |
| `web.remote.*`                                 | **(Beta)** [remote access](web-ui.md#remote-access) to the web UI. All off by default                                                                                   |
| `agentCommands.enabled`, `.agents`             | [agent commands](#agent-commands); `.agents` is `"auto"` (every agent on this PC) or a list such as `["claude", "codex"]`                               |
| `sandbox.engine`                               | **(Alpha)** `"windows-sandbox"` (default) or `"hcs"` (see [the HCS engine](#the-hcs-engine-alpha))                                                                      |
| `harnesses`                                    | the agents and how they are installed ([agent settings](#agent-settings))                                                                                               |

Settings for one toolchain (MSVC, Unreal, Rust, Mesa, CLI tools, and the game ones) are in
[toolchains](toolchains.md).

Many settings are **yours only**: a project's `.sandbox-config.json` cannot set them. These include storage, sharing,
secrets, the audit log, the web UI, agent commands, agents (`harnesses`), the engine, the CPU and memory limits,
`projects.*`, `resume.*`, `github.*`, `git.*`, `pcInstalls`, most of `network` and the agent add-ons. A project can only turn
off `accounts.*.share` and never accept a licence (`toolchains.*.acceptLicense`). See [project settings](#project-settings).

## Paths

| Setting            | Default                                       |                                                                                                                                                                                                                            |
| ------------------ | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `storage.root`     | `%ProgramData%\AgentSandbox\users\%USERNAME%` | everything kept on your PC between sandboxes ([where your data is kept](#where-your-data-is-kept)). `AgentSandbox` is the old name, kept on purpose                                                                        |
| `storage.dataName` | `default`                                     | the data set (`C:\AgentData` inside). Give an untrusted project its own to keep its tools separate                                                                                                                         |
| `guestWorkspace`   | `"auto"` (`C:\Workspace\<folder>`)            | where the project appears inside. `"mirror"` uses the same path as on your PC (e.g. `F:\Projects\game`; not for `C:\Users\...`). With several projects: [projects](projects.md#where-a-project-appears-inside-the-sandbox) |
| `mappings`         | none                                          | more folders from your PC, read-only or read/write (below)                                                                                                                                                                 |

A mapping looks like `{ "host": "F:\\SteamLibrary\\steamapps\\common\\Game", "readOnly": true }`. `optional: true`
skips a folder that is not on this PC. Where it appears:

- **Without `guest`:** at the same path as on your PC (`C:\SteamGame` stays `C:\SteamGame`). A folder inside the
  project needs no mapping: it comes with the project. (With `workspaceFilter` on, map a git-ignored folder to a `guest`
  path outside the project to bring it in.)
- **With `guest`:** exactly there, on `C:` or any drive from D: to Z:.
- **A folder that cannot appear at its path stops the launch**, with the reason and the fix. That includes relative
  paths, drive roots, `A:`/`B:`, paths already used, and the folders the sandbox keeps for itself (`C:\Windows`,
  `C:\Program Files*`, `C:\ProgramData`, `C:\Users`, `C:\AgentData`, `C:\AgentLaunch`, `C:\HostTools`, `C:\nvm`,
  `C:\Mirror`, `C:\Projects`). `sandbox config check` shows where each folder will appear before you launch.

Windows Sandbox can only map folders onto C:. So a path on F: is mapped to `C:\Mirror\F\...`, and `subst F: C:\Mirror\F`
runs at boot. Tools that resolve real paths may print the `C:\Mirror` form. A drive letter the sandbox already has is
left alone.

Under `storage.root` you find `data\<name>` (tools, databases, logins, logs), `launches` (one per start, cleaned after 7
days), `accounts`, `sync`, `known-projects.json` and `run\projects.json`. The last two are for your PC only: the
sandbox cannot read or change them.

### Where your data is kept

New installs keep everything in `%ProgramData%\AgentSandbox\users\<you>`. Only you, SYSTEM and administrators can read
it. The same folder works for an install for just you and one for everyone, so switching needs no move.

- **Upgrading** from a version that used `%LOCALAPPDATA%\AgentSandbox`: nothing moves. `storage.root` is pinned to the
  old folder in your `config.json`, and the next command asks once whether to move it ("Move now", "Not now" for two
  weeks, "Don't ask again").
- **Moving later:** `sandbox storage` shows where the data is, and `sandbox storage move <folder>` moves it. On the same
  drive it is a rename; to another drive, a checked copy. It warns above 5 GB or 200,000 files, and refuses when the
  target lacks room or a sandbox runs. If a move fails, nothing changes. The menu has the same under Settings > General
  > Data folder.
- **Always pinned:** after a move or `sandbox storage use`, `storage.root` is written to your `config.json`, so an older
  version finds the data too.

### Build disk

`storage.buildDisk` keeps build outputs (Unreal `Intermediate`, `Binaries`, `DerivedDataCache`) in a
disk image that the **sandbox** makes and mounts as a local drive (`C:\BuildDisk`), instead of writing thousands of
small files through the shared project folder. Paths do not change: the same folders show the disk's files. Small-file
work is 5 to 50 times faster; a real Unreal build is about 10 % faster (compiling is CPU-bound). Off by default, and
yours only: a project's `.sandbox-config.json` cannot turn it on.

| Setting                            | Default | Meaning                                                                                              |
| ---------------------------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `storage.buildDisk.enabled`        | `false` | Use it.                                                                                              |
| `storage.buildDisk.maxGb`          | `128`   | 16 to 2048. Size of the disk; the file on this PC grows up to this. A change needs `sandbox build-disk reset`. |
| `storage.buildDisk.minFreeGb`      | `30`    | 5 to 500. Not made or used when this PC's drive has less free space.                                |
| `storage.buildDisk.folders`        | `[]`    | Extra folder names in the project root to keep on the disk (`node_modules`, `obj`). Never `.git`, `Source`, `Content`, `Config`. |
| `storage.buildDisk.copyBinaries`   | `true`  | After a build, copy Unreal `Binaries` back into the project folder so the editor on this PC finds them. |

- **The file** is `<storage>\build-disk\build.disk` (no `.vhdx` on purpose: double-clicking does nothing). Never
  attach it by hand in Disk Management. Keep the storage root out of OneDrive and similar sync tools: it is one large,
  constantly changing file. The default storage root is on the Windows drive: check there is room, move the storage
  root first (Maintenance > Storage), or lower `maxGb`.
- **It cannot fill your drive unnoticed.** A new file is sized to leave `minFreeGb` free at that moment. The file
  only grows, so while a sandbox runs it watches your drive: below `minFreeGb` + 10 GB you get a notice, and below
  `minFreeGb` copying to the disk and back pauses (the status says why). `sandbox status` and `sandbox build-disk` warn
  when the file is over 80 % of `maxGb`. The file never shrinks by itself: the way back to a small file is
  `sandbox build-disk reset` (the PC never opens the image, so it cannot compact it).
- **Changes on this PC:** the project's `Intermediate` and `Binaries` there stop changing while the sandbox builds (see
  `copyBinaries`). Source, Content, Config and `.git` always stay in the project folder. A folder with files tracked by
  git is never moved to the disk.
- **`sandbox build-disk`** shows whether it is on, the file's size and what the sandbox says; **`sandbox build-disk
  reset`** deletes the file (asks first; refuses while a sandbox runs). That is the way to shrink it, apply a new
  `maxGb`, or start over after a build that fails oddly following a crash. `sandbox status` has a "Build disk" row.
- **To undo:** turn it off and reset. Your project folders were never changed by it.
- Safety: [security](security.md#build-disk).

### Contained storage (Beta)

**Beta, not yet tried on a real PC.** The code is tested with a fake disk and the scripts in a dry-run mode.

Normally the sandbox's tools, state, logs, databases and caches are loose folders in `<storage>\data\<name>`: many
files that scanners check one by one. With `storage.contained: "vhdx"` they live in one disk image instead.

- **The image** is `<storage>\images\<name>.vhdx`. It grows as it fills, up to `storage.containedMaxGb` (default 64).
  It is mounted on the folder `<storage>\mounts\<name>` (**no drive letter**) while a sandbox runs.
- **The sandbox sees the same folders as before** (`C:\AgentData\tools` ...). `run` stays a normal folder, because this
  tool reads it.
- **Turning it on and off:** `sandbox storage contained on` makes the image, offers to move your files in and sets the
  setting. `off` moves everything back, dismounts, and then asks before it deletes the image. `status` shows the
  setting, the image and whether it is mounted.
- **Permission prompts:** mounting needs admin rights, so Windows asks when a sandbox starts and when it ends. Declining
  the second leaves the image mounted; `sandbox repair` dismounts it later. With the **storage helper** of an all-users
  install there is no prompt ([install](install.md#just-me-or-everyone)). The helper reads only your usual settings
  file, so a command run with `--config`, `AGENT_SANDBOX_CONFIG` or `AGENT_SANDBOX_HOME` still uses the prompt.
- **Limits:** while the image is mounted, `sandbox storage move` and `use` wait. It needs `diskpart` and does not work
  inside a Windows Sandbox. `sandbox data`, `sandbox clean` and the menu's data screens still look only at the plain
  folders, so they do not show what is in the image.

Security: [security](security.md#contained-storage-beta). Problems: [troubleshooting](troubleshooting.md#contained-storage-beta).

## Machine settings (everyone installs)

An all-users install writes `%ProgramData%\AgentSandbox\config.json` (only admins can change it). Your own file is read
on top of it, so your settings win. The installer writes:

```json
{ "storage": { "root": "%ProgramData%\\AgentSandbox\\users\\%USERNAME%" }, "sharing": { "otherUsers": false } }
```

`%USERNAME%` is filled in for each user, so everyone gets a private folder. Paths in this file must be full paths.
Whether updates install themselves is not a setting: it lives in the install folder's `install.json` and is changed
with `sandbox update --auto on|off`.

## Network

The **Network** category, or `network` in your file:

| Setting              |                                                                                                                                                                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blockPrivateRanges` | your LAN (and SMB) cannot be reached from the sandbox; DNS to the gateway still works (default on)                                                                                                                                                          |
| `allowOnly`          | only these hosts can be reached once setup is done (tools still download first). `*.example.com` covers subdomains; `@developer` adds package registries, GitHub/GitLab, toolchain downloads and the AI providers. Refused hosts are in `logs\netproxy.log` |
| `blockHosts`         | names that go nowhere, such as production servers or telemetry (exact names, no wildcards)                                                                                                                                                                  |
| `forwardPorts`       | `{ "pc": 3000, "sandbox": 5173 }`: `http://localhost:3000` on your PC reaches port 5173 inside, even for a server that listens only on localhost there. Only this PC can use it                                                                             |
| `dns`                | DNS servers for the sandbox, e.g. `["1.1.1.1", "9.9.9.9"]`                                                                                                                                                                                                  |
| `proxy`              | your HTTP proxy for everything in the sandbox, e.g. `http://proxy.corp:8080`. No `user:password@`: the agent could read it, so it is refused                                                                                                                |

These rules run inside the sandbox, where the agent is an administrator. They keep a well-behaved agent and its tools
in bounds, but a determined one could undo them. Only `sandbox.networking: false` is hard isolation. A project file may
add `blockHosts` and turn on `blockPrivateRanges`, nothing else here.

## VPN

**(Alpha)** The `vpn` settings send the sandbox's traffic, and only the sandbox's, through a VPN. The settings, setup
steps and what is not tested yet are in [vpn.md](vpn.md). A project file can turn `vpn.killSwitch` on, never off, and
can never choose a VPN, server, profile or login.

## GitHub token

Off by default. To make `gh` and https `git` work inside without logging in
each time, save a token made only for sandboxes:

1. Run `sandbox github login` (or Settings > Security & privacy > Set GitHub token…, or Settings > GitHub in the web
   UI). It prints the steps. In short: at <https://github.com/settings/personal-access-tokens/new> make a
   **fine-grained** token, pick only the repositories the agent should reach, give only the permissions it needs (for
   example Contents and Pull requests read and write, Actions read) and set an expiry. Paste it when asked. It is typed
   hidden, kept encrypted for your Windows user, and never printed. A classic token (`ghp_`) gets a warning. An OAuth
   token (`gho_`, from `gh auth token`) is refused, because it reaches everything your account can.
2. Run `sandbox config set github.shareToken true`.

**Or use the login from your PC.** If `gh` is signed in on this PC, `sandbox config set github.usePcLogin true` hands
that login to sandboxes instead, so nobody runs `gh auth login` in each one. A token saved above wins when both are
on; with no gh login on the PC nothing happens. It is the same OAuth token as on your PC and reaches everything your
account can: a fine-grained token is safer. Only github.com is copied.

The token is given only to sandboxes whose git access is `full`; otherwise the launch says why not. **The agent can read
the token** and use it for everything it allows. `sandbox github logout` deletes it from this PC; revoke it on GitHub
too. How it is kept and handed over: [security](security.md#github-cli).

## Git (commits and push from this PC)

The web UI and the menu can show a project's history and changes and commit staged files on this PC (see [git](git.md)). These settings are yours only; a project file cannot set them.

| Setting | Default | What it does |
| --- | --- | --- |
| `git.identities` | none | names and emails you can commit as, besides your PC's own: `{ "id": "work", "name": "...", "email": "..." }` (up to 20) |
| `git.projectIdentity` | none | which identity each project (folder on this PC) commits as; `"pc"` is your PC's own |
| `git.trustedPushHosts` | none | hosts you push to without being asked about the address each time, besides `github.com` |

## Agent settings

`harnesses` lists the agents and how to install them (`npmPackage` / `npmBin`, `uvPackage` / `uvBin` or
`hostExecutable`). Add your own agents there, or with **Add an agent…** in the menu.

- `home` says where an agent keeps its login, so logins can be saved and switched (`sandbox account`). An agent with no
  variable for that lists `profileDirs` (folders in the sandbox's user profile, such as `.qwen`), which are kept in the
  data set so its login survives.
- `home.hostDir` is the agent's own folder on this PC, so `sandbox account save <name> --from-host --agent <agent>`
  can save this PC's login (Codex, Gemini, Copilot, Continue, opencode, Kilo). When the login sits at another place on
  this PC than in the sandbox, `home.hostFiles` maps each login file to its path below `hostDir` (opencode and Kilo:
  `hostDir` `~`, `auth.json` at `.local/share/<agent>/auth.json`). `home.providersFile` names a login file that is a JSON
  object keyed by provider id (opencode's `auth.json`): the accounts list shows those ids (`anthropic, openai`), never a
  token.
- `home.copyPcLogin` (`harnesses.<agent>.home.copyPcLogin`, default `false`; Accounts page: "Copy this PC's login at every
  launch") puts this PC's current login for that agent into the sandbox at every launch, in place of a saved login. It
  is the same safe path a saved login takes (the agent's state folder, never `session.json` or the launch folder), and
  `sandbox launch --account <name>` still wins. Claude has its own, `claudeProfile.copyCredentials`. Only your own
  settings can turn it on: a project's `.sandbox-config.json` cannot change `harnesses`.
- `localState` is for agents that keep SQLite databases (Codex). SQLite cannot run in the shared data folder, so the
  agent runs from a copy on the sandbox's own disk, restored at start and saved after the agent exits.
- Every configured agent is a command in every terminal tab (`claude`, `codex` ...). One that is not installed yet
  installs on first use (`sbx-agent list` shows them). These commands come first on PATH, so they win over a copy
  installed with `npm i -g` in Node's folder.
- Agents update themselves when the sandbox starts (`provisioning.updateAgents`, default `true`): Claude Code from
  Anthropic's releases (checked against the release's SHA-256), npm agents from npm (a pinned `npmPackage` version
  stays). A failed check only warns; the agent starts with the version it has. To update in a running sandbox, type
  `claude update` (or `sbx-agent update <agent>`, `sbx-agent update` for every installed agent). The update goes into
  persistent storage, so it survives the sandbox. While a Claude session runs, Windows keeps its program locked: the
  new version waits beside it and takes over at the next `claude` you start after they all close, or the next sandbox.

### Agent environment variables

`harnesses.<agent>.environment` holds variables for one agent, such as an API key. Their values show as `***` in
`sandbox config show`, the settings screen and every `--json` output. They reach the sandbox in a one-shot file that the
sandbox reads and deletes, never in `session.json` or the launch folder. The agent can read its own environment (that is
the point), and so can anything it runs.

**Claude environment.** Agents > Claude > Environment… (menu and web) lists the variables of Claude Code worth
setting, in groups (subagents, models, limits, behaviour, privacy, network, providers) with plain labels. Numbers are
checked, flags are on or off, and an empty value removes the variable. "Subagents at once"
(`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`; 10 unless you set it: the sandbox default, because Claude's own limit is at least 20, set by Anthropic for your plan, and hits rate limits; type `default` for Claude's own limit) is also on the Agents page. Secrets are never shown
again once saved; an API key must be one from the Claude Console (any prefix, no spaces, 20 characters or more). "Your own variables" holds
any other name. On the command line: `sandbox config set harnesses.claude.environment.NAME value`.

### Codex settings

The `codex` section (Settings > Agents & sessions > Codex) says how Codex runs inside the sandbox. Windows Sandbox is
already the sandbox, and Codex's own Windows sandbox only slows it down (it sets up users and firewall rules and
re-grants file permissions over your profile at every start), so the default is no inner sandbox.

- `codex.sandboxMode` (`danger-full-access`, `workspace-write`, `read-only`) and `codex.approvalPolicy` (`never`,
  `on-request`, `on-failure`, `untrusted`) become launch flags on every Codex start: a new tab, a restart and the
  `codex` command of a terminal. Flags beat `config.toml` and the permissions a resumed thread saved. Full access with
  `never` uses `--dangerously-bypass-approvals-and-sandbox`, which skips the Windows sandbox setup for certain.
- The same settings are also written at the top of `config.toml` (`sandbox_mode`, `approval_policy`, and `model`,
  `model_reasoning_effort` when set), under a `# Set by the sandbox` comment, so a Codex started without the flags
  (say, one you installed yourself with `npm i -g @openai/codex`) obeys them too. The sandbox replaces those marked
  lines at every boot; a line of your own for the same key (without the comment above it) is kept and wins.
- `codex.model` (empty = Codex's default) and `codex.reasoningEffort` are passed as `-c` overrides.
- `codex.windowsSandbox` (`off`, `unelevated`, `elevated`): `off` removes `[windows] sandbox` from `config.toml`.
- `codex.mcpLoginsInFile` (default on) sets `mcp_oauth_credentials_store = "file"` unless you set it yourself.

Only your own settings change these; a project's `.sandbox-config.json` cannot. Every other line of `config.toml` is
left as it is.

## Claude settings

Claude Code's own settings (`settings.json`) can be edited at two levels, on the command line (`sandbox claude-settings`),
in the menu (Agents > Claude settings) and in the web UI (Workspace > Claude settings):

- **All projects**: your sandbox's own Claude settings. They are kept on this PC in `<storage>\claude\sandbox-settings.json`
  (never in the data folder) and put over the `settings.json` copied from your PC (`claudeProfile.include`) at every
  start: objects merge, your values win, the permission lists (`permissions.allow`, `ask`, `deny`,
  `additionalDirectories`) are added together, `env` merges by name. While a sandbox runs, saving also updates its live
  file, so Claude Code picks it up at once.
- **One project**: the project's `.claude/settings.json` (committed with it) or `.claude/settings.local.json` (yours alone;
  added to the project's `.gitignore` when it is a git project).

What wins, highest first: the sandbox's managed settings (Locked: git access, the rtk hook, Headroom, attribution off, the
auto mode notes), the project's local file, the project file, your sandbox settings, your PC's settings, Claude's default.
Every row shows where its value comes from. A locked row is changed through the sandbox setting that controls it
(for example `provisioning.git.attribution`).

The list of settings comes from Claude Code's published schema (pinned in `src/app/features/claude/schema`); the ones people
use are grouped with short names, the rest are under Other ("Show all settings"). Keys this version does not know stay
untouched in the file. Values are checked before they are written, and a file changed meanwhile is refused.

Secrets never go into a settings file: an `env` entry that looks like a secret is refused. Set those under Agents > Claude
environment (they travel in the one-shot secrets file). A project's files are the project's: they are read as data with a
size limit and never run on this PC (hooks and status lines only run in the sandbox).

## Audit log

The audit log is **on by default** (`audit.enabled`; menu: Settings > Security & privacy > Audit log). It records what
your agents did, on your PC in `<storage>\audit\<data set>`, where the sandbox cannot reach it. Turn it off with
`sandbox config set audit.enabled false`.

What it records:

- **Programs started** in the sandbox, with their command lines (`audit.processes`). Windows' own background programs
  are left out. **Secrets are hidden** first: tokens and keys by their shape, passwords in URLs, `Authorization:`
  headers, and values after names like `--password`, `--token=` or `API_KEY=` become `***`.
- **Files changed** in the projects while the sandbox runs (`audit.files`), seen from your PC.
- **Git commits** made in the projects (`audit.commits`): id, first line of the message and author, read from each
  project's reflog.
- **Sessions** starting and ending, and what the **repo guard** caught.

**Which agent did it.** A program is linked to the agent session whose terminal started it, directly or further down.
Programs the sandbox runs itself are "not linked to a session". A commit is linked to the session that ran the
`git commit` (or merge, cherry-pick ...). A file change is linked only when exactly one session was running in that
project, and then shown as _likely_ (`?`), since you may have changed it yourself. Nothing else is guessed.

**Size.** One short line per event; repeats within a minute become one line with a count; at most 300 lines a minute.
Finished days are compressed. Days past `audit.days` (default 7, at most 30) or beyond `audit.maxMb` (default 100) are
deleted, oldest first.

See it on the web UI's **Activity** page, in the menu (Maintenance > Activity) or with `sandbox audit`:

```powershell
sandbox audit                            # the last 24 hours
sandbox audit --days 7 --kind commit
sandbox audit --session 4f2c --grep "git push"
sandbox audit --agent codex --project api
sandbox audit --json                     # for scripts
```

**How far to trust it.** File changes, sessions and repo-guard findings are seen from your PC. Program lines come from
the sandbox and are checked, but an agent with admin rights there could leave things out or link them wrongly (it
cannot invent a session). Commits come from the reflog, which the sandbox can also write: a listed commit is a record,
not proof.

## Git-ignored files

`workspaceFilter.enabled: true` keeps what your `.gitignore` lists out of the sandbox: `.env` files, your
`node_modules`, build output, local notes. The sandbox then works on a copy of the project (in
`<storage>\views\<project>`) without those files. The two are kept in step both ways while the sandbox runs (within
about a second, with a full check every minute and at close):

- Your edits reach the sandbox; the agent's edits, new files and deletions reach your project. The exception is `.gitignore`:
  the sandbox can never change what it is allowed to see, so a `.gitignore` it edits or adds is not copied to your project
  (yours replaces it in the copy).
- A file the agent deletes is moved to `<storage>\views\<project>.trash\<time>`, not destroyed. If one pass would delete more
  than a quarter of your project's files (and at least 25), nothing is deleted and a note says so.
- Ignored files the sandbox makes (its own `node_modules`, `target`, `dist` ...) stay in the copy, so they never mix
  with your PC's builds, and are there again next time.
- If a file changes on both sides at once, yours is kept and the sandbox's is saved next to it as
  `<name>.sandbox-conflict-<time><ext>`.
- Git works as usual: the real `.git` is mapped next to the workspace (`C:\Workspace\<name>.git`), so commits and
  branches made inside are in your repository. With git access `none`, no `.git` is mapped.
- The rules are git's own: every `.gitignore`, `!` exceptions and `.git/info/exclude`. `workspaceFilter.exclude` keeps
  more out (`secrets/`, `*.pem`); `workspaceFilter.include` lets in something git ignores (`.env.example`).

It applies to the folder you start from. Projects that join a running sandbox, and a project that is a git worktree, are
mapped as they are. A project file can turn the filter on and add `exclude` patterns, never turn it off.
`sandbox data clean views` removes the copies (your projects are not touched).

## Project settings

A project can carry a `.sandbox-config.json` (see the [example](../.sandbox-config.example.json)) for its agent,
toolchains and versions, databases, git access, extra folders and setup scripts. `sandbox config check` checks one
without starting anything.

A repo can ship this file, so it is **untrusted**:

- **You approve it** the first time and again whenever it changes. The approval prompt flags read/write folders and is
  shown without colours or escape codes, so the file cannot hide lines.
- **It can only make protections stricter:** read-only, git `readonly`/`none`, the LAN block, protected client, and
  narrowing the clipboard (`"shared"` -> `"text"` -> `"off"`, `sandbox.clipboardDirection`) and turning off network,
  microphone, camera, printers, vGPU, login copying, copying tools from this PC
  (`provisioning.copyFromHost`) and history or claude-mem sync, and turning on `downloads.requireChecksum`. A looser
  value is used only if you allow it: an interactive launch asks once ("Allow these for this project?"), and the answer
  is kept on this PC for that exact file. `--trust-config` never allows one. Or set it in your own settings.
- **Folders outside the project** (after `%VARIABLES%` and links are resolved) follow `projects.allowOutsideMappings`
  in your settings: `"ask"` (default) asks at an interactive launch, once per file and folder; `true` allows them;
  `false` refuses them. Without a terminal, `"ask"` stops the launch. Answers are kept in
  `<storage>\allowed-requests.json`, which no repo or sandbox can write. A folder inside the project mapped a second
  time is refused while `workspaceFilter` is on.
- **Its `scripts`** must be files inside the project.
- **Its `toolchains.environment`** cannot set variables that the sandbox sets, that carry logins or that redirect a
  server: `AGENT_*`, `GIT_*`, `GH_*`, `NODE_*`, `PATH`, `BASH_ENV`, proxies (`*_PROXY`), `*_BASE_URL` / `*_ENDPOINT`,
  certificate bundles, `ANTHROPIC_*`, `CLAUDE*`, `OPENAI_*` and other agent and cloud prefixes. Registry mirrors such as
  `NPM_CONFIG_REGISTRY` or `PIP_INDEX_URL` are fine.
- **Apps:** it may add catalogue apps (`apps.install`, added to yours), but never programs of its own (`apps.custom`)
  and never the agent add-ons (`rtk`, `headroom`, `ccusage`, `playwright-mcp`, `context7`, the Perplexity and
  browser MCP servers) or Comet.
- **Never:** storage, agent executables, secrets handling, CPU, memory, the paging file, host folders for tools or
  Claude settings, or any setting marked "yours only" above.

## Several projects in one sandbox

How projects join a running sandbox is in [projects](projects.md). These settings decide which folders are mapped at
every start. They are yours only, because they map folders of your PC.

| Setting                         | Default |                                                                                                                                                                                    |
| ------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projects.roots`                | none    | folders whose subfolders are your projects (e.g. `F:\Code`), mapped read/write at every start as `C:\Projects\<name>`. Every project inside opens without a restart, also new ones |
| `projects.all`                  | `false` | also map every project you have started before (`sandbox projects choose` / `all on`)                                                                                              |
| `projects.exclude`              | none    | projects left out of `all`                                                                                                                                                         |
| `projects.askToAddRoot`         | `true`  | when you start a project whose parent is not a root, ask once whether to add it                                                                                                    |
| `projects.declinedRoots`        | none    | parents you said no to (not asked again)                                                                                                                                           |
| `projects.allowOutsideMappings` | `"ask"` | may a project file map folders outside its project? `"ask"`, `true` or `false` ([project settings](#project-settings))                                                             |
| `projects.wsbShare`             | `true`  | on Windows 11 24H2+ with the updated Windows Sandbox, add folders live with `wsb share` (untested)                                                                                 |
| `projects.liveFolders`          | `"off"` | **(Alpha, untested on a real PC)** `"hcs"` adds folders live through HCS where `wsb share` is missing ([live folders](projects.md#live-folders-through-hcs-alpha))                 |

## Reopening sessions

Your settings only.

| Setting                    | Default | What it does                                                                                                                                                                                           |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `resume.sessions`          | `"ask"` | when a sandbox starts after one that had agent sessions: `"ask"` lists them and asks; `"always"` reopens them; `"afterCrash"` reopens them only after a crash; `"never"` leaves it to `sandbox resume` |
| `resume.restartAfterCrash` | `false` | when Windows Sandbox crashes or runs out of memory, start it again and reopen its sessions. At most 3 times in 6 hours                                                                                 |

Each session reopens in its own folder and continues its own conversation when the agent can open one by id
(`harnesses.<agent>.resumeOneArguments`; Claude: `--resume {id}`), else the agent's last one (`resumeArguments`). Only
sessions this tool started are reopened, not terminal tabs you opened yourself.

## Accounts

```powershell
sandbox account save personal          # save the login now in the sandbox
sandbox account save work --from-host  # or this PC's login
sandbox account save credits --api-key # or an Anthropic API key you paste in (not shown)
sandbox account default personal       # every launch starts on it (the running sandbox switches too)
sandbox account use work               # switch now: Claude restarts and continues the conversation
sandbox claude --account work          # this launch only
```

The same works for every agent that keeps a login (`--agent codex` and so on). `use` lasts until the next launch;
`default` stays. When sessions are running, both offer to restart them under the new login (`--no-restart` skips that).

Every saved Claude login also has its own command in the sandbox, `claude-<name>`, to use several at once
([agent accounts](agent-accounts.md#your-saved-logins)). `claudeProfile.loginCommands` (default on) controls it: it
hands all of them to the sandbox, where the agent can read them. A project file can only turn it off.

No switch loses a login. Before it replaces the sandbox's login, that login is saved to the account it belongs to (told
by its account ID or e-mail, or by unchanged tokens), never over a newer copy. A login that belongs to no saved account
is kept as a new one, `kept-1`, and the switch says so: rename or remove it like any account. Only the login is
replaced; MCP server sign-ins stay.

Service sign-ins (Epic, Steam, Unity, a FiveM server key, Perplexity) are in Accounts too:
`sandbox account status | import | login | logout <service>`, and `accounts.<service>.share` (default off) lets
sandboxes have one (`accounts.perplexityapp.fromPc`, default off, also copies this PC's Perplexity app sign-in). A project file can only turn them off. See [accounts](accounts.md).
A Claude account is one of three kinds, and `account list`, the menu and the web UI say which:

- **subscription**: a Claude Pro, Max, Team or Enterprise login (`/login` with your Claude account).
- **Console**: a Claude Console (platform) login. Claude Code makes an API key for it; that key is what is saved.
- **API key**: an Anthropic API key from the Claude Console, for free or paid API credits. Any key from the Console is accepted, whatever its prefix (`sk-ant-api03-...`, `skt-ant-usr-...`).

`save` takes whichever login the sandbox (or, with `--from-host`, this PC) has. `--api-key` saves a key instead: you
paste it in (it is not shown), or with `--from-host` it takes this PC's Console key, else its `ANTHROPIC_API_KEY`. A key
must be one from the Claude Console: text with spaces, or under 20 characters, is refused. Only the key's prefix (`sk-ant-...`) and its last 4 characters are ever shown. Using an API key
account puts the key where Claude Code keeps a Console login's key, already approved, so Claude does not ask "Do you
want to use this API key?". It also takes the subscription out of the sandbox, because Claude prefers a subscription
over a key. Switching back to a subscription takes the key out again. An `ANTHROPIC_API_KEY` you set in the agent's
`environment` comes before any saved account (Claude asks once whether to use it).

Your PC's plugins (`plugins` in `claudeProfile.include`) are copied at launch, with their paths rewritten to the
sandbox's Claude folder. The copy is limited to 250 MB. Leftovers Claude never reads (`temp_*` folders from interrupted
clones, `*.backup` and `*.staging` marketplaces) are always left out; if the rest is still over the limit, git history
(`.git`) is left out, then `node_modules`. Only when it still does not fit is `plugins` skipped, and the launch says so.

**What you change inside the sandbox stays.** Plugins you install, enable or disable there, their marketplaces and the
`env` keys of `settings.json` survive every restart. Each boot compares, key by key, what this PC had at the last boot,
what it has now and what the sandbox has: a key you changed inside wins, every other key follows this PC (so changes and
removals made here still arrive). At the first boot with this rule, everything the sandbox already has wins and this PC's
others are added. The sandbox remembers the last boot in `sandbox-plugin-base.json` (names and hashes, never a value).
A plugin whose files are missing is left off, and one plugin name from two marketplaces is on only once. Nothing is ever
written to this PC's `.claude`. The other keys of `settings.json` still follow this PC: set those under All projects.

Plugins installed in the sandbox stay when you switch accounts, because all accounts of a data set share one Claude
folder (so do `claude-<name>` sessions). claude.ai plugins (`name@synced`) are kept in one folder per claude.ai account,
so one account's are not shown to or removed by another; whether each is off is one setting for all of them. They do not reach another data set. Set `claudeProfile.sharePluginsAcrossAccounts: true` to copy them into a
data set that has none yet (the plugins folder and the plugin entries of `settings.json`; logins are not touched). The
copy is limited to 1 GB / 20,000 files and a project file cannot turn this on. Plugins are code: with this on, a plugin
installed in one sandbox runs in your other sandboxes too.

## Installs on this PC

`pcInstalls` maps games, engines and editors already installed on this PC into sandboxes, read-only under
`C:\PcInstalls` (nothing is copied, nothing lands on the sandbox's disk). All off by default; yours only.

| Setting                    |                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------- |
| `pcInstalls.steamGames`    | `true` (every Steam library) or a list of app IDs, e.g. `[480]`                  |
| `pcInstalls.epicGames`     | `true` or a list of Epic app names                                               |
| `pcInstalls.unrealEngines` | `"auto"` (default: whenever the sandbox is set up for Unreal), `true`, `false`, or a list of versions, e.g. `["5.4"]` |
| `pcInstalls.unrealEngineFolders` | a list of engine folders of this PC, mapped writable (a source build, or a copy of an engine) |
| `pcInstalls.unrealAssets`  | `"auto"` (default), `true` or `false`: the launcher's vault cache (Fab and Marketplace packs), read-only |
| `pcInstalls.unityEditors`  | `"auto"` (default: whenever the sandbox is set up for Unity), `true`, `false`, or a list of versions, e.g. `["6000.0.32f1"]` |
| `pcInstalls.unityAssets`   | `"auto"` (default), `true` or `false`: this PC's Asset Store downloads (`.unitypackage`), read-only |

Unreal is described in [game engines](game-engines.md), Unity in [Unity](unity.md). The agent can read what is mapped.

## Unity

`toolchains.unity` sets Unity up for a project: its editor and modules, the Unity CLI, and the agents' MCP server and
skills. Your licence is accepted with `toolchains.unity.acceptLicense` (a project file cannot accept it for you).
Editors, modules, licence and the Asset Store are in [Unity](unity.md). These four are the agent settings:

| Setting                          | Default              | What it does                                                                                                   |
| -------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------- |
| `toolchains.unity.mcp`           | `true`               | the Unity CLI's MCP server as `sbx-unity` in Claude Code and Codex (read-only tools; the open editor's tools need the Unity Pipeline package) |
| `toolchains.unity.agentSkills`   | `true`               | Unity's skills for Claude Code and Codex, synced every boot                                                    |
| `toolchains.unity.cliVersion`    | `"1.0.0-beta.16"`    | the Unity CLI version, checked against the SHA-256 Unity publishes: a version, or `"latest"`. It never updates itself |
| `toolchains.unity.assetCache`    | `"persisted"`        | where Asset Store downloads made in the sandbox go: `"persisted"` (`tools\unity\asset-store`, kept), `"pc"` (this PC's downloads, read-only) or `"local"` (lost on close) |

The other keys (`enabled`, `acceptLicense`, `version`, `modules`, `hub`, `keepVersions`) are described in
[Unity](unity.md).

## Hooks

`.ps1`, `.mjs` or `.cmd` files in `~/.agent-sandbox/hooks/pre-provision`, `pre-agent` or `post-agent` run inside the
sandbox at that point, in name order. Use them for real installers (MSI, winget), which must run again every boot.

The hooks keep their contract with the parallel boot: `pre-provision` runs before any developer tool is set up, and
`pre-agent` runs alone, after everything else the boot does before the agent starts (the toolchains, the environment,
Git, the VPN, Claude's settings and the agent's install); the agent starts after it. Visual Studio (and what needs it:
Unreal, Rust with the MSVC host) is the one exception: the first time, unless a VPN or `network.allowOnly` is on, it
installs in the background after the agent has started, so `pre-agent` hooks do not wait for it. The sandbox's log says
when it is done. Later boots put the saved copy back in seconds, before the agent starts.

## Agent commands

Turn them on with the **Agent commands** switch (menu: Agents > On this PC; web: Agents), `sandbox agent-commands on` or `agentCommands.enabled`. They make the agents installed on this PC start in the sandbox.
Type `claude` (or `codex`, `gemini` ...) in any project folder, and it starts in a hidden sandbox for that folder and
attaches your terminal, like `sandbox claude -t --headless`. Arguments go to the agent.

- It writes a small forwarding command for each agent on your PATH into `<storage>\agent-commands`, and puts that folder
  first on **your** PATH (nothing else changes). Open a new terminal afterwards.
- `$env:SANDBOX_AGENT_DIRECT=1` (cmd: `set SANDBOX_AGENT_DIRECT=1`) runs the real agent on this PC instead.
- `sandbox agent-commands off` removes the commands and the PATH entry. `status` shows what is forwarded.
- Agents installed later are picked up at your next launch. An agent on the machine-wide PATH is not overridden.
- The commands call the installed program's own launcher, so they keep working after an update. If the program is
  uninstalled or moved, `claude` simply runs the real agent again; the uninstaller also removes the commands and the PATH
  entry.
- Changing `agentCommands.*` anywhere (menu, web, `sandbox config set`) updates the files and your PATH at once.
- Arguments are passed on as typed. `cmd.exe` expands an unquoted `%` or `^` before the command runs, as it does for any
  `.cmd` file; quote such arguments.

## The HCS engine (Alpha)

`sandbox.engine: "hcs"` runs agents in a headless, Hyper-V isolated Windows Server Core container instead of Windows
Sandbox. **Starting it is not enabled yet in this alpha**: a launch passes the check and stops with that message.

- It needs Windows features you turn on yourself (Containers, and Hyper-V or Virtual Machine Platform), an account in
  Administrators or Hyper-V Administrators, and a Server Core (ltsc2022) image already on this PC (for example pulled by
  Docker Desktop, or a folder named in `AGENT_SANDBOX_HCS_IMAGE`).
- `sandbox engine check hcs` lists what is missing, with the exact commands. It changes nothing.
- It has no desktop, GPU, shared clipboard (text copies through attached terminals), audio, camera or network yet.

How it compares with Windows Sandbox: [security](security.md#the-hcs-engine-alpha-compared-with-windows-sandbox).
Design: [design/engines.md](design/engines.md).

## Copy and paste

`sandbox.clipboard` sets how text moves between your PC and the sandbox. `"off"` means no clipboard at all.

- `"text"` (default): text only, through this tool, and Protected Client stays on. A copy in the sandbox reaches your PC
  only while the sandbox window is in front (or within 2 seconds after you leave it). A paste in the sandbox asks your PC
  for its newest text at that moment, also only while the sandbox window is in front. When your PC does not answer within
  a second, the paste gives nothing, never an older text. Copies are text only, at most 1 MB. It needs
  `sandbox.networking`: with that off, nothing is copied, and the launch says so.
- `"shared"`: Windows Sandbox's own clipboard, for text, images and files, all the time. Protected Client blocks it, so
  that sandbox starts with Protected Client off, and the launch says so in one line.

`sandbox.clipboardDirection` (only for `"text"`) can limit copying to `"toPc"` or `"toSandbox"`. A project file can only
narrow these: `"shared"` -> `"text"` -> `"off"`, and `both` -> one way -> `"off"`.

- HCS has no shared clipboard: text copies through attached terminals.
- A headless sandbox has no window to switch to: use `sandbox attach`. The agent's copy reaches your PC there.
- Refused copies are counted, never logged with their text, in the watcher log `host-sync-<data>.log`.

## CPU, RAM and GPU

A project file may ask for `memoryMb` and `vGpu` (a looser value needs your approval). Everything else here is yours
only.

| Setting                         | Default  |                                                                                                                                                                                    |
| ------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox.cpuLimit`              | `"none"` | the most of your PC's CPU the sandbox may use, in percent; `"none"` = every processor, like your PC (a number keeps the rest free for you)                                                                                                   |
| `sandbox.memoryMb`              | `"auto"` | the sandbox's RAM. `"auto"` uses total RAM and the total commit limit for stable sizing, then applies the resident-memory safety cap; momentary free RAM does not change the size. |
| `sandbox.reserveHostMb`         | `8192`   | RAM kept for your PC (at least this, and never less than 12.5 % of your RAM; 4 GB more with vGPU)                                                                                                                                                               |
| `sandbox.maxMemoryPercent`      | `90`     | the most of your RAM the sandbox may get                                                                                                                                           |
| `sandbox.maxMemoryMb`           | `131072` | the most RAM the sandbox may get, in MB (128 GB); resident and total commit limits still apply                                                                                       |
| `sandbox.pageFileMb`            | `"auto"` | a fixed paging file sized up to the sandbox's assigned RAM, capped by C: space (free plus the current paging file) while keeping the larger of 26 GB and 65% of C: free (Rust's local build folder needs 25 GB free); a number sets a fixed size, `0` leaves Windows' own (~1 GB)           |
| `sandbox.pressureResponse`      | `true`   | slow the heaviest builds down when memory runs low (the governor), and hold new compilers for a moment when memory grows very fast (the memory gate)                                                                                                                  |
| `sandbox.nativeImages`          | `true`   | precompile the sandbox's own .NET helpers in the background after boot (about 20 s of CPU at low priority, once per boot, only while 2 GB or more of memory is free): each helper call then starts in about 55 ms instead of 120-190 ms |
| `sandbox.gitGcWhenQuiet`        | `true`   | run `git gc --auto` (low priority, at most 60 s) in the repos of this sandbox's projects on your PC when their sessions end (2 minutes with none) and before an orderly close (`sandbox stop`, a headless idle shutdown). Only repos with a `.git` folder and `provisioning.git.access` `full`. Yours only: a project file cannot change it|
| `sandbox.removeMergedWorktrees` | `true`   | remove git worktrees in `<repo>\.worktrees` of this sandbox's projects when their sessions have been quiet for 2 minutes: only if the branch is merged into the default branch, the tree is clean (the only ignored entries are whole folders named `node_modules`, `dist`, `build`, `out`, `target`, `bin`, `obj`, `.next`, `.turbo`, `.cache` or `coverage`; any other ignored file keeps it), no session, running program (command line, path or working folder inside it) or local bind uses it and it was untouched for 2 hours. While the build disk has any bound folder, every worktree is kept. The branch is kept; never at a close. A project file can turn it off, never on. |
| `sandbox.agentMemoryHeadroomMb` | `"auto"` | the last-resort backstop: how far below the sandbox's commit limit the agents' programs are stopped from taking more (`"auto"` = the larger of 1536 MB and 3 %; `"none"` = off)    |
| `sandbox.endSessionProcesses`   | `true`   | when a session ends or its terminal is closed, everything it started ends too (see [Programs an agent leaves running](troubleshooting.md#programs-an-agent-leaves-running))                                                                                  |
| `sandbox.strayProcessMinutes`   | `60`     | `5`-`1440` or `"off"`: minutes after which an orphaned program that does nothing is ended (read by the stray-process watcher that ships next; never one that works, listens or shows a window)                                                                          |
| `sandbox.idleProcessNoticeMinutes` | `120` | `30`-`10080` or `"off"`: minutes of doing nothing after which the agent is told about a program it started (told, never ended)                                                                                                                                      |
| `sandbox.diskWarnGb`            | `8`      | (from the next update) `1`-`100` or `"off"`: agents are warned when C: (the sandbox's own disk) has less free                                                                                                                                                                              |
| `sandbox.diskCleanGb`           | `4`      | (from the next update) `1`-`100` or `"off"`, at most `diskWarnGb`: below this, old temp files and download caches on C: are cleaned (never project or build folders)                                                                                                                       |
| `sandbox.keepAgentsInProjects`  | `true`   | (from the next update) Claude's Write and Edit tools only write in project folders, `C:\AgentData`, the temp folder and `C:\nvm\work`                                                                                                                                                       |
| `sandbox.vGpu`                  | `false`  | the GPU, on or off                                                                                                                                                                 |

- **CPU.** By default the sandbox uses every processor, like your PC: builds are not throttled and no build job counts
  are set. With a number in `sandbox.cpuLimit`, the sandbox caps itself with a Windows job object and everything this
  tool starts inside inherits the cap (agents, installs, builds, its terminal tabs). Programs started from the
  sandbox's own Start menu are not covered.
- **RAM** is fixed when the sandbox starts. `"auto"` gives the sandbox your RAM minus the larger of `reserveHostMb`
  and 12.5 % of your RAM (and 4 GB more with vGPU), limited by `maxMemoryPercent`, `maxMemoryMb` and the commit limit.
  Example, a 64 GB PC with the defaults: 64 - 8 = 56 GB (52 GB with vGPU). Memory beyond RAM goes to the sandbox's
  paging file.
- **GPU and memory.** With vGPU, Windows must be able to map all of the sandbox's memory directly, so the size follows the memory Windows can hand out at launch (read from its own counters in the background while the launch prepares; when the last sandbox closed less than 2 minutes ago it first waits, at most 30 s, for that VM's memory to come back). The first start on a PC is at most the free memory minus 6 GB, as before. A learned size is never more than the free memory minus 4 GB for the vGPU, so probing upward can not starve your PC (`sandbox.reserveHostMb` is already out of the size the sandbox asks for). If Windows refuses the start (Hyper-V event 3275, "not enough resources"), the launch closes the failed attempt and retries about 8 % smaller until it starts (within 4 minutes), and says so. It keeps the size that worked and the size that was refused as ratios of the free memory (`vgpu-start-ratio.json` in the storage folder); each launch that worked is followed by one 3 % bigger, never at or above a refusal, and a refusal is forgotten after 3 days. A start that fails is reported as "did not start" with the size asked and the free memory. The version, the size asked, the free memory and the biggest programs go to the host memory log at launch and when this PC runs low.
- **GPU.** Windows Sandbox can only turn it on or off. vGPU does not lower the CPU or memory the sandbox gets.
  Browsers in the sandbox (Edge, Chrome) never use the GPU, because a browser next to a game on the vGPU has crashed
  the whole sandbox; they draw in software, and WebGL still works.

How the sandbox behaves under heavy load: [troubleshooting](troubleshooting.md#the-sandbox-closes-under-heavy-load).

## AI attribution

`provisioning.git.attribution` is off by default: no agent signs its commits or pull requests (no `Co-Authored-By: Claude`, no
"Generated with Claude Code"). It is on or off for every session and agent of the sandbox, in this order of strength:

- **Claude Code:** the sandbox writes `attribution` (empty commit and pull request text) and `includeCoAuthoredBy: false` into its
  managed settings, which win over your user and project settings.
- **Aider:** `AIDER_ATTRIBUTE_CO_AUTHORED_BY`, `AIDER_ATTRIBUTE_AUTHOR` and `AIDER_ATTRIBUTE_COMMITTER` are `false` (a value of
  your own in the agent's environment wins).
- **Codex** has no attribution switch in the installed version (it is told in its prompt), and the other agents have
  none either: the hook below is what covers them.
- **Every agent:** a global `core.hooksPath` points at a sandbox folder (`~\.sandbox-githooks`) whose `commit-msg` hook removes
  `Co-authored-by:` lines that name Claude, Anthropic, Codex, OpenAI, Copilot, Gemini, Cursor or Aider, and
  "Generated with [Claude Code]" lines. Other co-authors stay. Every other standard hook name in that folder runs the
  repo's own hook of that name (`.git/hooks/<name>`, also in worktrees) with the same arguments and input, so the
  hooks of a repo keep working. A repo with its own `core.hooksPath` (husky) does not look in that folder, so the same
  script is also a hook in the Git configuration (`hook.sandbox-attribution`), which Git 2.54 and later run there too.

Limits: an older Git (some apps bring their own) misses repos with their own `core.hooksPath`; the hook does not
rewrite a pull request text made by an agent (`gh pr create --body`); a commit made on this PC is not touched. A
project's `.sandbox-config.json` cannot turn attribution on.

## Auto mode in the sandbox

Claude Code's auto mode runs a safety check on each action, and it does not know it is inside a disposable sandbox, so it
sometimes asked you to approve local merges, worktree removal or cleanup. While `provisioning.claude.autoModeSandboxContext`
is on (the default), the sandbox writes `autoMode.environment` and `autoMode.allow` into Claude's managed settings. Both
start with `"$defaults"`, so Claude's built-in rules stay. They say: this is a disposable Windows Sandbox; the project
folders, `C:\AgentData` and every folder mapped from your PC (listed from this launch's real mappings, such as `F:\`
and its `C:\Mirror\F` form, `C:\PcInstalls` and `sandbox.folders`) are your real PC folders, so changes there are
real, and only the rest of `C:` is temporary; and the following are allowed: local git housekeeping in a project folder
(merge, commit, rebase of an unpushed branch, worktree add and remove, and deleting a local branch that is already
merged into the current branch or into a pushed branch), deleting what the agent created, build output, downloads
and scratch files (recursively) and `git worktree remove` in the agent's own project and its worktrees (also a
worktree that `git worktree list` shows, wherever it sits), in `C:\nvm` build caches, `%TEMP%` and the scratchpad
(never files git tracks or with uncommitted changes, `git clean`, a reset or checkout that discards changes, another
project's work, `C:\AgentData\state`, `C:\PcInstalls`, other mapped PC folders or another user's data), and ending a
process the agent started, by its process id. Pushing is not
covered, and the git sentence is left out when `provisioning.git.access` is `readonly` or `none` (the git deny rules still
apply in every mode). No shell allow rules are added. Check with `claude auto-mode config`. Turn it off with
`"provisioning": { "claude": { "autoModeSandboxContext": false } }`. A project's `.sandbox-config.json` cannot turn it on.
