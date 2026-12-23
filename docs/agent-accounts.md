# Agent accounts

Use more than one account for an agent, each started by its own command, in any tab, at the same time.
Claude logins you saved on your PC get their commands by themselves. Other logins you make inside the sandbox with
[`agent-account`](#logins-made-inside-the-sandbox).

## Your saved logins

Every Claude login saved on your PC (menu **Accounts > claude**, or `sandbox account save <name>`) has a command in
every sandbox terminal. A login saved as `alt` starts with:

```
claude-alt
```

It runs beside plain `claude`, which stays on your main login (your default, or "used now", one), and there is no second
sign-in. Open a tab for each login and use them side by side. `claude-<main login>` is the same as plain `claude`: the
same sign-in, in the same files. A login you save, rename or remove while the sandbox runs gets, changes or loses its
command there too. The menu, the web UI and `sandbox account list` show the command of each login.

**The command** is `claude-` and the login's name in lowercase, with `_` turned into `-`, repeated `-` as one and none at
the ends: a login saved as `Alt_New` starts with `claude-alt-new`. A login gets no command when that would be
`claude-mem`, `claude-code`, `claude-desktop` or `claude-user...`, or when another saved login already has it (the first
by name keeps it). Rename the login. An `agent-account` login with the same name stays as `claude-user-<name>`. A command
that another program in the sandbox already has is left to that program.

### Save a second login

1. Save the one you have: `sandbox account save work`.
2. In a sandbox, type `/login` in Claude and sign in with the other account.
3. On your PC, run `sandbox account save home`. The menu does the same: **Accounts > claude**, then **Save a login**.

After step 2 your PC may already have kept the new sign-in as `kept-1` by itself. It is then listed under both names:
remove or rename `kept-1`. If the other account is the one Claude uses on this PC, `sandbox account save home --from-host`
takes it from there (read **This PC's own Claude** below).

### Switching the main login

`sandbox account use` or `default` changes the account of plain `claude`. An open `claude-<name>` tab keeps its own
account. An open tab of the login you switch away from is first moved to that login's own files, and only then is the
switch made. If the sandbox does not answer within 45 seconds, or cannot move the tab, the switch stops and nothing is
changed:

```
The sandbox did not let go of the login in use, so nothing was switched.
Run it again in a moment, or close the claude-<name> tabs and restart the sandbox.
```

Nothing is asked of the sandbox when none runs, when it was started by an older version, or when no tab of the main login
was opened in it. If a login is being renewed at that moment, the switch says so: run it again.

**`/login` in plain `claude`** as another account also reaches an open `claude-<main login>` tab, since they are one
sign-in: that tab runs on the new account for up to about a minute, until your PC has seen the change and put the tab
back on its own login.

### Messages when a command starts

- **"The saved login "<name>" has ended: type /login to sign in to it again."** The server no longer accepts that
  sign-in (you typed `/logout`, or a renewal was refused). The tab starts: type `/login` there and sign in with the same
  account. It goes to this login.
- **""<name>" is signed in to another account now, so it was not started."** Somebody signed in to a different account
  under this login. Your PC saves that account as a login of its own: try again in a minute.
- **"It cannot be told which account "<name>" is signed in to, so it was not started."** Try again in a moment. If it
  stays, sign in to that account with `/login` in plain `claude`, then run `sandbox account save <name>` on your PC.

`/logout` ends that saved login **everywhere**, on your PC too: close the tab instead. If you sign in to another account
in a `claude-<name>` tab, it is saved to that account's login, or as a new one, `kept-1`.

### Shared, per login, and who can read it

**What is shared:** conversations, settings, plugins, the MCP servers you added and which folders you trust.

**What is per login:** the sign-in and its usage and limits, plugin secrets, and the sign-in to each remote MCP server
(you do that once for every login that uses the server).

**Who can read them.** While this is on, the agent in **every** sandbox can read **all** your saved Claude logins, API
keys included ([security](security.md)). To turn it all off (then only the login in use goes to the sandbox, and there
are no `claude-<name>` commands):

```powershell
sandbox config set claudeProfile.loginCommands false                  # every project
sandbox config set claudeProfile.loginCommands false --scope project  # this project's sandboxes
```

A project can only turn it off, never on. When you start several projects together, one that turns it off turns it off
for the whole sandbox. Nothing is handed over either when agent state is not kept (`storage.persistAgentState: false`).

**This PC's own Claude.** If a saved login is also the one Claude uses on this PC (saved with `--from-host`), there are
two copies of it, and one can end the other: the one that renews first wins. To avoid that, give the sandbox a login of
its own.

## Logins made inside the sandbox

For a second account you do not want to save on your PC, and for other agents. `claude-personal` and `codex-work` are
examples: you choose the name.

### Quick start

Inside a sandbox terminal:

```
agent-account add claude personal     # browser sign-in, then paste the token Claude prints
claude-personal                       # starts Claude with that account

agent-account add codex work          # makes the account
codex-work                            # the first start asks you to sign in
```

The commands work in cmd, PowerShell, Git Bash and Claude's Bash tool.

**Do not type `/login` or `/logout` inside the `claude-<name>` of an `agent-account` token.** It shares the main Claude folder, so they sign the _main_
login out or replace it, and the token account stays as it is. When the token stops working (after a year, or revoked),
run `agent-account add claude <name>` again with a new one.

The browser sign-in makes a token for whichever account the browser is signed in to: use a private window for the
second account. A token copied from a narrow window may span lines; paste all of it.

`agent-account list` shows what is saved, `agent-account agents` shows which agents can have accounts, and
`agent-account remove <agent> <name>` deletes one.

### Which agents

| Agent    | Command                  | How you sign in                                                       | Shared with the main login                                 |
| -------- | ------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------- |
| Claude   | `claude-<name>`          | Browser sign-in once, paste the token it prints (Pro, Max, Team, Enterprise; lasts a year) | Conversations, settings, MCP servers, plugins. The token only makes model requests: no Remote Control, no claude.ai connectors |
| Amp      | `amp-<name>`             | Paste an access token from https://ampcode.com/settings               | Settings                                                   |
| Codex    | `codex-<name>`           | The first start asks you to sign in                                   | Nothing                                                    |
| Gemini   | `gemini-<name>`          | The first start: pick Sign in with Google                             | Nothing                                                    |
| Copilot  | `copilot-<name>`         | The first start: type `/login`                                        | Nothing                                                    |
| Crush    | `crush-<name>`           | The first start: pick a provider and paste its key                    | Nothing                                                    |
| Continue | `cn-<name>`              | The first start asks you to sign in                                   | Nothing                                                    |
| Cline    | `cline-<name>`           | The first start asks you to sign in                                   | Nothing                                                    |
| Kimi     | `kimi-<name>`            | The first start: type `/login`                                        | Nothing                                                    |
| Reasonix | `reasonix-<name>`        | The first start asks for your provider key                            | Nothing                                                    |

Agents that cannot have accounts:

- opencode and kilo: they keep their sign-in in their conversations database.
- qwen and deepseek: their sign-in folder cannot be moved.
- aider: it has no account sign-in. Give a second key its own agent under `harnesses` instead.

Codex rebuilds its thread list from the saved session files at the first start after each boot.

A `claude-<name>` session uses the main Claude folder: one `settings.json` and one plugins folder, so what is installed,
enabled or turned off counts for every account, at once, and survives restarts (see docs/configuration.md). Claude itself
writes those files; the sandbox merges them only at boot, before any session. A token account may not get its own
claude.ai plugins (the token only makes model requests).

### Names

1 to 32 lowercase letters and digits, in groups joined by single hyphens: `personal`, `work-2`. Capitals, underscores,
leading, trailing or double hyphens are refused. Command words (`add`, `list`, `login`, `update`, `mcp` ...) are
reserved. A name whose command already exists is refused too: `claude-mem`, a configured agent's own command, a
program on PATH, a command the sandbox did not write.

`claude-user <name>` and `claude-user-<name>` still work for Claude accounts. Old accounts saved by `claude-user add` move
to the new place at the next boot (names lowercased, `_` becomes `-`); one that does not fit stays where it is, with a
warning in the boot log: add it again with `agent-account add claude <name>`.

### Where they are kept

`C:\AgentData\state\agent-accounts\<agent>\<name>`, kept between sandboxes (not when agent state is not kept). Tokens are
never shown, printed or logged. `agent-account remove` deletes an account with its sign-in and conversations. Your PC
never reads these files.

### How it works

A token account starts the agent with its token variable set (`CLAUDE_CODE_OAUTH_TOKEN`, `AMP_API_KEY`) and the variables
that would outrank it removed (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`). A home account starts the agent with its
folder variable pointing at the account's own folder (`CODEX_HOME`, `GEMINI_CLI_HOME`, `COPILOT_HOME`, `CRUSH_GLOBAL_*`,
`CONTINUE_GLOBAL_DIR`, `CLINE_DIR`, `KIMI_CODE_HOME`, `REASONIX_HOME`) and the agent's API key variables removed. Codex's
SQLite database for an account lives on the sandbox's disk. Ctrl+C goes to the agent, not to the wrapper.
