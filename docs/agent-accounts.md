# Agent accounts

A second login for an agent, next to the main one, started by its own command, in any tab, at the same time as the
main one. `claude-personal` and `codex-work` are examples: you choose the name.

## Quick start

Inside a sandbox terminal:

```
agent-account add claude personal     # browser sign-in, then paste the token Claude prints
claude-personal                       # starts Claude with that account

agent-account add codex work          # makes the account
codex-work                            # the first start asks you to sign in
```

The commands work in cmd, PowerShell, Git Bash and Claude's Bash tool.

**Do not type `/login` or `/logout` inside `claude-<name>`.** It shares the main Claude folder, so they sign the _main_
login out or replace it, and the token account stays as it is. When the token stops working (after a year, or revoked),
run `agent-account add claude <name>` again with a new one.

The browser sign-in makes a token for whichever account the browser is signed in to: use a private window for the
second account. A token copied from a narrow window may span lines; paste all of it.

`agent-account list` shows what is saved, `agent-account agents` shows which agents can have accounts, and
`agent-account remove <agent> <name>` deletes one.

## Which agents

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

## Names

1 to 32 lowercase letters and digits, in groups joined by single hyphens: `personal`, `work-2`. Capitals, underscores,
leading, trailing or double hyphens are refused. Command words (`add`, `list`, `login`, `update`, `mcp` ...) are
reserved. A name whose command already exists is refused too: `claude-mem`, a configured agent's own command, a
program on PATH, a command the sandbox did not write.

`claude-user <name>` and `claude-user-<name>` still work for Claude accounts. Old accounts saved by `claude-user add` move
to the new place at the next boot (names lowercased, `_` becomes `-`); one that does not fit stays where it is, with a
warning in the boot log: add it again with `agent-account add claude <name>`.

## Where they are kept

`C:\AgentData\state\agent-accounts\<agent>\<name>`, kept between sandboxes (not when agent state is not kept). Tokens are
never shown, printed or logged. `agent-account remove` deletes an account with its sign-in and conversations. Your PC
never reads these files.

## How it works

A token account starts the agent with its token variable set (`CLAUDE_CODE_OAUTH_TOKEN`, `AMP_API_KEY`) and the variables
that would outrank it removed (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`). A home account starts the agent with its
folder variable pointing at the account's own folder (`CODEX_HOME`, `GEMINI_CLI_HOME`, `COPILOT_HOME`, `CRUSH_GLOBAL_*`,
`CONTINUE_GLOBAL_DIR`, `CLINE_DIR`, `KIMI_CODE_HOME`, `REASONIX_HOME`) and the agent's API key variables removed. Codex's
SQLite database for an account lives on the sandbox's disk. Ctrl+C goes to the agent, not to the wrapper.
