# Agent accounts

Use more than one account for an agent, each started by its own command, in any tab, at the same time.
Claude logins you saved on your PC get their commands by themselves. Other logins you make inside the sandbox with
[`agent-account`](#logins-made-inside-the-sandbox).

## Your saved logins

**Save a second login.** First save the one you have: `sandbox account save work`. Then, in a sandbox, type `/login`
in Claude, sign in with the other account, and on your PC run `sandbox account save home`. (If the other account is
the one Claude uses on this PC, `sandbox account save home --from-host` takes it from there; read **This PC's own
Claude** below.) The menu does the same: **Accounts > claude**, then **Save a login**.

Every Claude login saved on your PC (menu **Accounts > claude**, or `sandbox account save <name>`) has a command in
every sandbox terminal: `claude-` and the login's name. A login saved as `alt-new` starts with:

```
claude-alt-new
```

The menu, the web UI and `sandbox account list` show the command of each login. There is no second sign-in. A login
you save, rename or remove while the sandbox runs gets, changes or loses its command there too.

**Several at once.** Open a tab for each and use them side by side. Plain `claude` still uses your default (or "used
now") login, and switching it does not change the tabs already open.

**What is shared:** conversations, settings, plugins, the MCP servers you added and which folders you trust.

**What is per login:** the sign-in and its usage and limits, plugin secrets, and the sign-in to each remote MCP server
(you do that once for every login that uses the server).

**Names.** The command is the name in lowercase, with `_` turned into `-`. A login gets no command when that would be
`claude-mem`, `claude-code`, `claude-desktop` or `claude-user...`, or when another saved login already has it (the
first by name keeps it). Rename the login. An `agent-account` login with the same name stays as `claude-user-<name>`.
A command that another program in the sandbox already has is left to that program.

**Who can read them.** The agent in **every** sandbox can read **all** your saved Claude logins, API keys included.
To turn this off (then only the login in use goes to the sandbox, and there are no `claude-<name>` commands):

```powershell
sandbox config set claudeProfile.loginCommands false                  # every project
sandbox config set claudeProfile.loginCommands false --scope project  # this project's sandboxes
```

A project can only turn it off, never on. When you start several projects together, one that turns it off turns it off
for the whole sandbox. Nothing is handed over either when agent state is not kept (`storage.persistAgentState: false`).

**`/logout` ends that saved login everywhere,** on your PC too. Close the tab instead. If a login has ended, start it
and type `/login`. If you sign in to another account in such a tab, it is saved as a new login, `kept-1`.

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
