# Agent accounts: `claude-personal`, `codex-work` ... (plan, 2026-12-20)

Status: done in 1.37.0.

Owner's request: "being able to start claude and other agents with different credentials in the same sandbox via
commands like claude-personal or claude-alt, whatever the name is, kebab cased".

Planned on `release/next5` (1900c8a). One work package, `feat/agent-accounts`, for one Sonnet agent. Follow it
literally: where it says what to write, write that. Read the repo's `CLAUDE.md` in full first.

## 1. What exists (1.32.0) and what is missing

- `claude-user add <name>` runs `claude setup-token`, takes the pasted `sk-ant-oat...` token (hidden input) and saves
  it in `<state>\claude-users\<name>.json` (`src/guest/agents/claude-users.ts`, `ClaudeUserStore`, zod, 64 KiB bounded
  read). `claude-user-<name>` / `claude-user <name> [args]` starts Claude with `CLAUDE_CODE_OAUTH_TOKEN` set and
  `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` removed, sharing the main `CLAUDE_CONFIG_DIR`
  (`src/guest/agents/claude-user.ts`, entry `src/guest/entries/claude-user.ts`, bundled by `scripts/bundle.mjs`).
- The shims are written each boot by `writeClaudeUserCommands` in `src/guest/boot/boot.ts` (called from
  `writeAgentCommands` <- `writeDbCommand` <- the `dbCommands` boot task), into `C:\nvm\bin` (`localDir\bin`, first on
  PATH), only when `claude` is a configured agent. Synchronous (`fs.writeFileSync`, sync store reads).
- Tests: `src/selftest/claude-users.test.ts` (suite `claude-users`). Docs: `docs/toolchains.md` "Several Claude
  accounts" (~line 218).
- Host side is unrelated and stays so: `sandbox account` (src/host/profile/accounts.ts, agent-accounts.ts,
  src/app/features/accounts) saves the PC's or a sandbox's MAIN login of an agent (the files in `harness.home.loginFiles`),
  sealed with `SecretStore`, and copies one into `state\<agent>` at launch. That is "which login the main `codex` uses";
  this package is "a second, named login next to it, in the same sandbox, at the same time".

Missing: the `claude-<name>` name (it is `claude-user-<name>`), kebab-case names, collision guards, and every agent
other than Claude.

## 2. Per-agent findings

Every agent the default `harnesses` (`src/core/config/defaults.ts`, `config.example.json`) installs. "Home" means the
agent has a documented variable that moves its whole user folder (login, settings, history); a second account is a
second folder, signed in once inside the sandbox. "Token" means a documented variable that takes a credential and
overrides the stored login, so everything else stays shared.

| Agent (command) | Supported | How | What the owner does once | Shared with the main login | Source |
| --- | --- | --- | --- | --- | --- |
| claude (`claude`) | yes, token | `CLAUDE_CODE_OAUTH_TOKEN`; remove `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` (they outrank it) | `agent-account add claude personal`: browser sign-in, paste the token `claude setup-token` prints (Pro/Max/Team/Enterprise; valid one year) | everything: conversations, settings, MCP servers, plugins (same `CLAUDE_CONFIG_DIR`). The token only makes model requests: no Remote Control, no claude.ai connectors | [code.claude.com/docs/en/authentication](https://code.claude.com/docs/en/authentication) (precedence: auth token > API key > apiKeyHelper > OAuth token > /login) |
| amp (`amp`) | yes, token | `AMP_API_KEY` (takes precedence over the saved login) | paste an access token from https://ampcode.com/settings, signed in as that account | settings (`~/.config/amp`); threads are kept by Amp per account | [ampcode/amp-examples-and-guides CLI guide](https://github.com/ampcode/amp-examples-and-guides/blob/main/guides/cli/README.md) |
| codex (`codex`) | yes, home | `CODEX_HOME` = account folder; `CODEX_SQLITE_HOME` = a folder on the sandbox's disk (SQLite cannot run on the mapped share); remove `OPENAI_API_KEY`, `CODEX_API_KEY` | first start of `codex-work` shows Codex's sign-in (ChatGPT or API key) | nothing (own config, sessions, skills). The thread list (SQLite) is rebuilt from the saved session files at the first start after each boot: Codex's state DB is a projection of the rollout files | [Codex local storage: CODEX_HOME, CODEX_SQLITE_HOME](https://vibe-replay.com/blog/codex-local-storage/), [multiple accounts = one CODEX_HOME each](https://aiswitcher.dev/blog/multiple-codex-cli-accounts/), [openai/codex#31433](https://github.com/openai/codex/issues/31433) |
| gemini (`gemini`) | yes, home | `GEMINI_CLI_HOME` = account folder (Gemini makes `.gemini` inside); remove `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS` | first start: pick "Sign in with Google" (or paste a key) | nothing | [geminicli.com/docs/cli/enterprise](https://geminicli.com/docs/cli/enterprise/), [configuration](https://geminicli.com/docs/reference/configuration/) |
| copilot (`copilot`) | yes, home | `COPILOT_HOME` = account folder; remove `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` (they silently override a stored login; the sandbox's GitHub sign-in can set them) | first start: `/login` (device code in the browser) | nothing | [GitHub Docs: CLI config dir](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference), [authenticate Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli) |
| crush (`crush`) | yes, home | `CRUSH_GLOBAL_CONFIG` = `<home>\config`, `CRUSH_GLOBAL_DATA` = `<home>\data` | first start: pick a provider and paste its key | nothing | [charmbracelet/crush README](https://github.com/charmbracelet/crush/blob/main/README.md) |
| continue (`cn`) | yes, home | `CONTINUE_GLOBAL_DIR` = account folder; remove `CONTINUE_API_KEY` | first start: `cn login` / sign-in prompt | nothing | Continue source `core/util/paths.ts`, `extensions/cli/src/env.ts` (per [DoubleAgent review](https://seanthegeek.net/doubleagent/research/continue.html)); already used by our default harness |
| cline (`cline`) | yes, home | `CLINE_DIR` = account folder | first start: Cline's auth prompt | nothing | [docs.cline.bot CLI reference](https://docs.cline.bot/cli/cli-reference) |
| kimi (`kimi`) | yes, home | `KIMI_CODE_HOME` = account folder | first start: `/login` | nothing | [kimi.com docs: env vars / data locations](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/env-vars.html) |
| reasonix (`reasonix`) | yes, home | `REASONIX_HOME` = account folder (keys only from `<home>\.env`, never the process environment) | first start: its setup asks for the provider key | nothing | [Reasonix CONFIG_PATHS.md](https://raw.githubusercontent.com/esengine/DeepSeek-Reasonix/master/docs/CONFIG_PATHS.md) |
| opencode (`opencode`) | **no** | login (`auth.json`, in 2.x `opencode.db`) sits in the XDG data folder, which is also its SQLite conversation database; the sandbox already runs that folder from a local copy (`XDG_DATA_HOME`, `localState`). A second account needs a second saved SQLite copy (local-state.ts work). `OPENCODE_AUTH_CONTENT` exists but is undocumented and a fork reports it gets written back to disk | - | - | [opencode auth.json in XDG data dir](https://github.com/vercel/ai/pull/24554), [OPENCODE_AUTH_CONTENT issue](https://github.com/ozgurulukir/opencode-personal/issues/689) |
| kilo (`kilo`) | **no** | an opencode fork: same layout, same reason | - | - | as opencode |
| qwen (`qwen`) | **no** | no documented variable moves `~/.qwen` (credentials are a fixed `~/.qwen/*.json`); one third-party page mentions `QWEN_HOME`, not confirmed upstream | - | - | [deepwiki QwenLM/qwen-code auth](https://deepwiki.com/QwenLM/qwen-code/2.2-authentication-setup) |
| deepseek (`codewhale`) | **no** | no documented home or token variable found | - | - | - |
| aider (`aider`) | **no** (not needed) | no account login: provider API keys only; a second key is a second `harnesses` entry with its own `environment` | - | - | - |

Notes that the plan relies on:
- Each "home" agent's MAIN login already lives on the mapped share through the same variable (`CODEX_HOME`,
  `GEMINI_CLI_HOME`, `COPILOT_HOME`, `CRUSH_GLOBAL_*`, `CONTINUE_GLOBAL_DIR`, `REASONIX_HOME`) or a profile link into it
  (cline `.cline`, kimi `.kimi-code`), so an account folder on the same share behaves the same way. Codex is the one
  agent with SQLite (`localState: CODEX_SQLITE_HOME`): its account database goes on the sandbox's disk.
- Codex's `bootReset` files (`.sandbox-secrets`, `.sandbox\setup_marker.json` ... DPAPI-bound) exist in an account's
  `CODEX_HOME` too: delete them at the first start of that account in each sandbox.

## 3. Decisions

- **One management command, `agent-account`**, for every agent; `claude-user` stays as an alias with its old
  grammar. Inside the sandbox only (the host's `sandbox account` is the main login and is not touched).
  ```
  agent-account [list]                         the saved accounts
  agent-account add <agent> <name> [--token-stdin]
  agent-account remove <agent> <name> [--yes]
  agent-account agents                         which agents can have accounts, and how
  agent-account run <agent> <name> [args]      what the <command>-<name> commands run
  ```
- **The start command is `<agent command>-<name>`**: `claude-personal`, `codex-work`, `gemini-alt`, `cn-work`
  (continue's command is `cn`). `claude-user-<name>` keeps working for Claude accounts (alias shim).
- **Names:** 1-32 characters, lowercase letters and digits in groups joined by single hyphens:
  `^[a-z0-9]+(-[a-z0-9]+)*$`. Refused: reserved words (section 4.1) and any name whose command would clash with a real
  command (known names, every configured agent's command, a file on PATH, a file in `C:\nvm\bin` the sandbox did not
  write as an account shim).
- **Storage:** `<state>\agent-accounts\<agent>\<name>\account.json` (+ `home\` for home kinds), `<state>` =
  `stateDir` (`C:\AgentData\state`, or `state-session` when `sandbox.persistAgentState` is off). Codex's database:
  `C:\nvm\agent-accounts\codex\<name>\sqlite` (sandbox disk, rebuilt each boot).
  Why a token may live there (CLAUDE.md "no secrets in files the guest keeps" is about `session.json`, the launch
  folder and `run\`, which the host writes and reads): the token is made inside the guest, used only inside the guest,
  and sits next to each agent's own login files (`state\claude\.credentials.json`, `state\codex\auth.json`) with the
  same protection. The host never reads `agent-accounts` (nothing under src/host, src/sync, src/app reads it; keep it
  that way), so there is nothing to seal: `SecretStore` is DPAPI on the PC, which the guest cannot use (a new machine
  each boot). Never printed, never logged, never in an error message, read through zod with a 64 KiB bound.
- **Migration:** the boot moves valid `state\claude-users\<name>.json` files into the new layout (name lowercased, `_`
  -> `-`), then deletes the old file. A name that does not fit stays where it is with a warning in the boot log.
- **Not built (proposals for the owner, section 8):** opencode/kilo accounts, accounts in the host menu / web UI, a
  Windows Terminal profile per account.

## 4. Package `feat/agent-accounts`

**Prerequisites (coordinator):** start after **Q4 (`qol/no-stubs`), Q1 (`qol/cli-truth`), P1 (`perf/daemon-io`) and
P2 (`perf/daemon-children`) are merged into `release/next5`**; branch from that merge. Why: Q4 owns `boot.ts`,
`docs/toolchains.md`, `docs/README.md`, `src/selftest/index.ts`, `layout.test.ts`; Q1 owns `README.md`; P1 adds
`readBoundedFileAsync` / `writeJsonAtomicAsync` (shared/io) used here; P2 owns `eslint.config.mjs`. If one of them is
not merged when you start, stop and report.

**Files owned (exclusive):**
- new `src/guest/agents/agent-accounts.ts` (pure, no side effects on import; replaces `claude-users.ts`)
- new `src/guest/agents/agent-account.ts` (the command; replaces `claude-user.ts`)
- new `src/guest/entries/agent-account.ts` (replaces `src/guest/entries/claude-user.ts`)
- delete `src/guest/agents/claude-users.ts`, `src/guest/agents/claude-user.ts`, `src/guest/entries/claude-user.ts`,
  `src/selftest/claude-users.test.ts`
- new `src/selftest/agent-accounts.test.ts`
- `src/guest/boot/boot.ts` (only `writeClaudeUserCommands`, its import and the `dbCommands` task)
- `scripts/bundle.mjs` (entry name), `eslint.config.mjs` (one line), `src/selftest/index.ts` (the suite import and
  list entry), `src/selftest/layout.test.ts` (the allowed-imports entry), `CLAUDE.md` (the allowed-imports list)
- new `docs/agent-accounts.md`; `docs/toolchains.md` (the "Several Claude accounts" section), `docs/README.md` (one
  row), `docs/security.md` (one bullet), `README.md` (one line)

Do not edit anything else (no schema, no `DEFAULTS`, no host, no app, no web). No CHANGELOG, no version bump: put a
changelog line in your report.

### 4.1 `src/guest/agents/agent-accounts.ts` (pure)

Header comment: `// Named second logins for agents (claude-personal, codex-work ...): which agents can have them and how, the`
`// saved accounts, their commands and the environment they start with. Tokens are secrets: never printed or logged.`
`// No side effects on import: the self-test imports this file.`

Imports: `node:fs` (promises only), `node:path`, `zod`, `readBoundedFileAsync` from `../../shared/io/bounded.js`,
`writeJsonAtomicAsync` from `../../shared/io/json.js`, `type Harness` from `../../core/types.js`, `agentCommand` from
`./agent-files.js`.

```ts
/** A token account: the credential goes in one variable and the agent's folder stays shared. */
export interface TokenKind {
  readonly kind: 'token';
  readonly variable: string;
  /** What a valid token starts with (null: any). */
  readonly prefix: string | null;
  /** Shown by `add`: where the owner gets the token (null: the command runs `<agent> setup-token`). */
  readonly howTo: string | null;
  readonly clear: readonly string[];
  readonly shared: string;
}
/** A home account: the agent's whole folder moves to the account's own folder. */
export interface HomeKind {
  readonly kind: 'home';
  /** Variable -> folder below the account's `home` ('' = home itself). */
  readonly homes: Readonly<Record<string, string>>;
  /** Variable -> folder below the account's folder on the sandbox's disk (SQLite). */
  readonly local?: Readonly<Record<string, string>>;
  /** True: the harness's bootReset paths, below the first home variable's folder, are deleted at the first start
   *  of each sandbox. */
  readonly resetMachineBound?: boolean;
  readonly clear: readonly string[];
  /** Shown by `add`: how the first start signs in. */
  readonly signIn: string;
}
export type AccountKind = TokenKind | HomeKind;

export const ACCOUNT_KINDS = {
  claude: { kind: 'token', variable: 'CLAUDE_CODE_OAUTH_TOKEN', prefix: 'sk-ant-oat', howTo: null,
    clear: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'], shared: 'conversations, settings and MCP servers' },
  amp: { kind: 'token', variable: 'AMP_API_KEY', prefix: null,
    howTo: 'Create an access token at https://ampcode.com/settings, signed in with that account.',
    clear: [], shared: 'settings' },
  codex: { kind: 'home', homes: { CODEX_HOME: '' }, local: { CODEX_SQLITE_HOME: 'sqlite' }, resetMachineBound: true,
    clear: ['OPENAI_API_KEY', 'CODEX_API_KEY'], signIn: 'Codex asks you to sign in.' },
  gemini: { kind: 'home', homes: { GEMINI_CLI_HOME: '' },
    clear: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'],
    signIn: 'Gemini asks how to sign in: pick Sign in with Google.' },
  copilot: { kind: 'home', homes: { COPILOT_HOME: '' }, clear: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
    signIn: 'Type /login in Copilot.' },
  crush: { kind: 'home', homes: { CRUSH_GLOBAL_CONFIG: 'config', CRUSH_GLOBAL_DATA: 'data' }, clear: [],
    signIn: 'Crush asks for a provider and its key.' },
  continue: { kind: 'home', homes: { CONTINUE_GLOBAL_DIR: '' }, clear: ['CONTINUE_API_KEY'],
    signIn: 'Continue asks you to sign in.' },
  cline: { kind: 'home', homes: { CLINE_DIR: '' }, clear: [], signIn: 'Cline asks you to sign in.' },
  kimi: { kind: 'home', homes: { KIMI_CODE_HOME: '' }, clear: [], signIn: 'Type /login in Kimi.' },
  reasonix: { kind: 'home', homes: { REASONIX_HOME: '' }, clear: [], signIn: 'Reasonix asks for your provider key.' },
} as const satisfies Readonly<Record<string, AccountKind>>;
export type AccountAgent = keyof typeof ACCOUNT_KINDS;

/** Why an agent cannot have accounts (shown by `add` and `agents`). */
export const NOT_SUPPORTED: Readonly<Record<string, string>> = {
  opencode: 'it keeps its sign-in in its conversations database',
  kilo: 'it keeps its sign-in in its conversations database',
  qwen: 'its sign-in folder cannot be moved',
  deepseek: 'its sign-in folder cannot be moved',
  aider: 'it has no account sign-in: give a second key its own agent under harnesses instead',
};

export function accountKind(agent: string): AccountKind | null  // ACCOUNT_KINDS own property only (Object.hasOwn)
```

Names and commands:

```ts
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_NAME = 32;
/** Words a name cannot be: the command's verbs and the agents' own subcommand words. */
export const RESERVED_NAMES = ['add', 'list', 'remove', 'run', 'agents', 'help', 'login', 'logout', 'auth', 'update',
  'upgrade', 'install', 'uninstall', 'setup', 'config', 'mcp', 'doctor', 'version', 'user', 'users', 'account',
  'accounts', 'code', 'mem', 'desktop', 'cli', 'exec', 'resume', 'serve', 'server', 'acp'] as const;
/** Commands that exist apart from any account (a name making one of these is refused). */
export const KNOWN_COMMANDS = ['claude-mem', 'claude-code', 'claude-user', 'claude-desktop', 'agent-account',
  'sbx-agent', 'sbx-db'] as const;

/** Why a name cannot be an account name, or null. */
export function nameProblem(name: string): string | null
//  !NAME or length > MAX_NAME -> 'An account name is up to 32 lowercase letters, digits and single hyphens, like personal or work-2.'
//  reserved -> '"<name>" is a command word: pick another name.'

/** The command that starts the account: `<agent command>-<name>` (claude-personal, cn-work). */
export function accountCommand(agent: string, harness: Harness, name: string): string
//  agentCommand(agent, harness).toLowerCase() + '-' + name

/** Why this command cannot be made, or null. `taken` = every command word that exists apart from account shims
 *  (lowercase, no extension): KNOWN_COMMANDS, the configured agents' commands, files found on PATH. */
export function commandProblem(command: string, taken: ReadonlySet<string>): string | null
//  taken.has(command) -> '"' + command + '" is already a command here: pick another name.'

/** The token as typed or pasted, trimmed; null when it is not one for this kind. */
export function cleanToken(kind: TokenKind, text: string): string | null
//  trim; length 20..500; no whitespace; starts with kind.prefix when set
```

The account file (zod, strict):

```ts
export const AccountFileSchema = z.strictObject({
  agent: z.string().regex(/^[a-z0-9]+$/).max(40),
  name: z.string().regex(NAME).max(MAX_NAME),
  savedAt: z.string().max(40),
  token: z.string().min(20).max(500).regex(/^\S+$/).optional(),
});
export type AccountFile = z.output<typeof AccountFileSchema>;
export interface Account extends AccountFile { readonly kind: AccountKind }
```

`AgentAccountStore` (class, state + behaviour; constructor
`(private readonly root: string, private readonly warn: (message: string) => void = () => undefined)`, root =
`<state>\agent-accounts`). All methods async (fs.promises):
- `folder(agent, name): string` = `path.join(root, agent, name)`; `homeDir(agent, name)` = `folder + '\home'`.
- `list(): Promise<Account[]>`: for each agent folder that is a key of `ACCOUNT_KINDS` (sorted), each subfolder
  (sorted, `withFileTypes`, directories only, never follow a link: skip `isSymbolicLink()`), read `account.json` with
  `readBoundedFileAsync(file, 64 * 1024)`, `JSON.parse` in try, `AccountFileSchema.safeParse`. Skip and
  `warn('Skipped an unreadable account: ' + agent + '\\' + folderName)` when: unreadable/oversized/invalid; `agent`
  or `name` do not equal the folder names; a token kind without `token`; a home kind with `token`. Missing root ->
  `[]`. The warning never includes file content.
- `get(agent, name): Promise<Account | null>`.
- `save(agent, name, token: string | null): Promise<Account>`: throws `Error(nameProblem)` / `Error('<agent> cannot
  have accounts.')` / for a token kind with a bad token `Error('That is not a token for <agent>.')` (never include the
  token). Writes `account.json` with `writeJsonAtomicAsync` (`{ agent, name, savedAt: new Date().toISOString(),
  token? }`); for home kinds creates `home` and each non-empty `homes` subfolder (`mkdir recursive`). Saving an existing
  account replaces the token and keeps the home folder.
- `remove(agent, name): Promise<boolean>`: false when absent; else `fs.promises.rm(folder, { recursive: true, force:
  true })`, then `fs.promises.access` the folder: still there -> throw `Error('Could not delete ' + folder + ': close the
  agent if it runs, then try again.')` (Git Bash `rm` can fail silently on the share; check).
- `migrateLegacy(legacyDir: string): Promise<void>` (legacy = `<state>\claude-users`): for each `*.json` there,
  bounded read, parse with the OLD schema (copy it in: `{ name: /^[A-Za-z0-9_-]{1,40}$/, token: startsWith
  'sk-ant-oat' max 500, savedAt }`), `next = name.toLowerCase().replace(/_/g, '-')`. If `nameProblem(next)` or
  `get('claude', next)` exists: `warn('Claude account "' + name + '" was not moved: add it again with agent-account
  add claude <name>.')` and leave the file. Else `save('claude', next, token)` then `fs.promises.rm(file)`. When the
  legacy folder ends up empty, remove it. Never throws (catch, warn with `errMsg`, continue).

Environment:

```ts
/** The environment for one start of this account: the caller's, minus the variables that would outrank the
 *  account (any case), plus the account's own. Never mutates `base`. */
export function accountEnv(base: NodeJS.ProcessEnv, account: Account,
  dirs: { readonly home: string; readonly local: string }): NodeJS.ProcessEnv
//  token kind: env[kind.variable] = account.token
//  home kind: env[v] = sub ? path.join(dirs.home, sub) : dirs.home for each homes entry;
//             env[v] = path.join(dirs.local, sub) for each local entry
//  removal compares upper-cased names (Windows variables are case-insensitive); also remove any existing variable
//  whose upper-cased name equals one being set, before setting it (no duplicate PATH-style keys)
```

Shims (`C:\nvm\bin`, CRLF, plain ASCII):

```ts
/** The first line of every shim this file writes: how sync knows its own files. */
export const SHIM_MARKER = '@rem agent-account';
export interface Runner { readonly node: string; readonly script: string }
/** `<command>.cmd` for one account. */
export function accountShimText(agent: string, name: string, runner: Runner): string
//  SHIM_MARKER + ' ' + agent + ' ' + name + '\r\n@"' + node + '" "' + script + '" run ' + agent + ' ' + name + ' %*\r\n'
/** `agent-account.cmd` and the `claude-user.cmd` alias. */
export function managerShimText(runner: Runner, legacy: boolean): string
//  SHIM_MARKER + '\r\n@"' + node + '" "' + script + '" ' + (legacy ? '--claude-user ' : '') + '%*\r\n'

export interface ShimPlan { readonly file: string; readonly text: string }
/** Every shim the saved accounts need: `<command>.cmd`, and `claude-user-<name>.cmd` for Claude accounts. Accounts of
 *  agents that are not configured, or whose command is taken, are left out and returned in `skipped`. */
export function planShims(accounts: readonly Account[], agents: Readonly<Record<string, Harness>>,
  taken: ReadonlySet<string>, runner: Runner): { shims: ShimPlan[]; skipped: { account: Account; reason: string }[] }

/** Writes the planned shims and deletes this file's old shims that are no longer planned. A file without the marker
 *  is never touched or overwritten (it goes to `skipped` in planShims via `taken`). */
export async function syncShims(binDir: string, shims: readonly ShimPlan[]): Promise<void>
//  readdir binDir (missing -> mkdir); for each *.cmd not planned and not agent-account.cmd / claude-user.cmd:
//  read its first 64 bytes (fs.promises.open + read), delete only when it starts with SHIM_MARKER + ' '.
//  Legacy shims from 1.32-1.35 (`@claude-user <name> %*`, no marker) named claude-user-*.cmd: delete too.
//  Then write every planned shim (fs.promises.writeFile).

/** `agent-account list`: Agent, Name, Command, Saved (date). Never a token. */
export function accountTable(accounts: readonly Account[], commandOf: (a: Account) => string): string
//  empty -> 'No accounts saved. Add one with: agent-account add <agent> <name>'

/** `agent-account agents`: one line per supported agent, then the ones that cannot, with why. */
export function agentsTable(): string

/** `claude-user ...` (1.32 grammar) as `agent-account ...` arguments. */
export function legacyArguments(argv: readonly string[]): string[]
//  [] | ['list'] -> ['list', 'claude']; ['add', n, ...r] -> ['add', 'claude', n, ...r];
//  ['remove', n] -> ['remove', 'claude', n]; ['help'|'--help'] -> ['help'];
//  [n, ...r] -> ['run', 'claude', n, ...r]   (old names may have capitals/underscores: run lowercases and maps _ -> -)
```

`list` takes an optional agent filter (`list claude` shows only Claude's).

### 4.2 `src/guest/agents/agent-account.ts` (the command)

Header: `// agent-account: named second logins for agents. Usage in USAGE below. Runs in a terminal tab: nothing waits on it.`
Imports `session`, `stateDir` from `../runtime/session.js`, `localDir` from `../runtime/paths.js`, `SYSTEM`, `warn`
(log), `agentCommand` and `codexConfigOwned` from `./agent-files.js` (not `agentArguments`: the main shim adds
codex's flags). **No `spawnSync` / `execSync`** (async `spawn` + a promise for its exit): then the file needs no
`BLOCKING_ALLOWED` entry.

```ts
const USAGE = [
  'Usage: agent-account [list [agent]]            the saved accounts',
  '       agent-account add <agent> <name>        save another login (then start it with <agent>-<name>)',
  '       agent-account remove <agent> <name>     delete one',
  '       agent-account agents                    which agents can have accounts',
  'Names: lowercase letters, digits and hyphens (personal, work-2). claude-user <name> still works for Claude.',
].join('\n');
```

- `binDir = path.join(localDir, 'bin')`, `store = new AgentAccountStore(path.join(stateDir, 'agent-accounts'), warn)`,
  `localRoot = path.join(localDir, 'agent-accounts')`.
- `takenCommands(): Promise<Set<string>>`: `KNOWN_COMMANDS`, `agentCommand` of every `session.agents` entry, and for
  each directory in `process.env.PATH` (split on `;`, deduped case-insensitively, at most 256, skipping `binDir`):
  `fs.promises.readdir` (errors ignored), each file whose extension is in `PATHEXT` (default
  `.COM;.EXE;.BAT;.CMD`) plus `.ps1` -> its lowercased base name. In `binDir`: every file WITHOUT the marker (read
  first 64 bytes) -> its base name. Not exported; the pure part (`commandProblem`) is what the tests cover.
- `add(agent, name, fromStdin)`:
  1. `accountKind(agent)` null -> if `NOT_SUPPORTED[agent]`: `'<agent> cannot have a second account: ' + reason +
     '.'`; else `'"' + agent + '" is not an agent that can have accounts. These can: ' + supported list + '.'`
     (exit 1).
  2. `session.agents?.[agent]` missing -> `'<agent> is not an agent of this sandbox (turn it on in the agent settings).'`.
  3. `nameProblem(name)`; then `commandProblem(accountCommand(...), await takenCommands())` -> print, exit 1.
  4. Token kinds: `--token-stdin` reads stdin (max 4096 chars, as today). Else, Claude (`howTo === null`): print
     `A browser sign-in opens next. Sign in with the Claude account for "<name>".` /
     `Claude then prints a token: copy it and paste it here.`, run `<binDir>\claude.cmd setup-token` with async spawn
     (`SYSTEM.cmd(), ['/d', '/c', shim, 'setup-token'], stdio inherit`), non-zero -> `claude setup-token did not
     finish.`; then `askHidden('Paste the token: ')` (keep the existing raw-mode reader). Amp: print `howTo`, then
     `askHidden`. `cleanToken` null -> `That is not a token for <agent>` + (claude: ` (it starts with sk-ant-oat).`
     else `.`).
  5. `store.save`, then `await refreshShims()` (same code path as the boot, 4.3), then print
     `Saved. Start it with: <command>` and for home kinds a second line `The first start signs in: <signIn> It stays
     signed in between sandboxes.` (when `session.persistAgentState === false` replace the last sentence with
     `Agent state is not kept between sandboxes here, so it lasts until this sandbox closes.`).
- `remove(agent, name, yes)`: absent -> `No <agent> account "<name>".`; home kind and TTY and not `--yes`: ask
  `Delete <agent> account "<name>" with its sign-in and conversations? [y/N] ` (one line from stdin; anything but
  `y`/`yes` -> `Kept.` exit 0); then `store.remove`, `refreshShims()`, `Removed <agent> account "<name>".`
- `run(agent, name, args)`:
  1. Lowercase `name`, `_` -> `-` (old Claude names). Unknown -> `No <agent> account "<name>". Saved: <names>. Add one
     with: agent-account add <agent> <name>` (the "Saved" part only when there are some) exit 1.
  2. Home kind: `home = store.homeDir`, `local = path.join(localRoot, agent, name)`; first start in this sandbox =
     `local` does not exist: create it (and each `local` subfolder); if `resetMachineBound`, delete (`fs.promises.rm`, force,
     recursive) `path.join(homeFolder, rel)` for each `rel` of `harness.bootReset ?? []`, where `homeFolder` is the
     folder of the first `homes` variable (codex: `home` itself). Do not import `bootResetPaths`. Codex only: when `session.codex`, apply `codexConfigOwned` to
     `<home>\config.toml` (bounded: skip over 1 MB, same as `codexBootConfig`; read/write with fs.promises).
  3. `env = accountEnv(process.env, account, { home, local })`.
  4. Title: when `process.stdout.isTTY`, write `'\u001b]0;' + agent name with a capital first letter + ' (' + name + ')\u0007'`
     (`Codex (work)`).
  5. Spawn `SYSTEM.cmd(), ['/d', '/c', path.join(binDir, agentCommand(agent, harness) + '.cmd'), ...args]`, stdio
     inherit, that env. The main shim installs the agent on first use, applies a waiting update and adds codex's
     flags, so nothing is duplicated. **While the child runs, `process.on('SIGINT', ignore)` and
     `process.on('SIGBREAK', ignore)`**: Ctrl+C belongs to the agent; the wrapper must not exit and leave the agent
     orphaned or the tab half-closed (the owner reports Ctrl+C killing agents). Resolve with the child's exit code
     (`code ?? 1`); `error` -> `Could not start <command>: <message>` exit 1.
- `runAgentAccount(argv): Promise<number>` exported: `--claude-user` first -> `legacyArguments(rest)`; dispatch
  `list`/`add`/`remove`/`agents`/`run`/`help`/`--help`/`-h`; unknown verb -> USAGE on stderr, exit 1. Every error
  message through `e instanceof Error ? e.message : String(e)`; never print an account file or token.

`src/guest/entries/agent-account.ts`: as the old `entries/claude-user.ts` (`dropInheritedModulePath()`, then
`runAgentAccount(process.argv.slice(2))`), header `// agent-account (and claude-user): named second logins for agents.`

### 4.3 Boot (`src/guest/boot/boot.ts`) and shims each boot

Export from `agent-account.ts`:

```ts
/** Boot and after add/remove: moves old claude-user accounts, then writes `agent-account.cmd`, `claude-user.cmd`
 *  and one shim per saved account of a configured agent; old ones go. Never throws; problems go to the log. */
export async function refreshShims(): Promise<void>
```
Body: `await store.migrateLegacy(path.join(stateDir, 'claude-users'))`; `accounts = await store.list()`;
`taken = KNOWN_COMMANDS + configured agents' commands + unmarked files in binDir` (the boot does NOT scan PATH: the
toolchains are still installing; `add` scans it); `runner = { node: process.execPath, script: path.join(
path.dirname(process.argv[1]), 'agent-account.js') }`; `planShims`; for each skipped, `warn('Account ' + agent + ' "'
+ name + '" has no command: ' + reason)`; `syncShims(binDir, [manager shim, legacy claude-user shim (only when claude
is configured), ...shims])`. `agent-account.cmd` is written whenever at least one configured agent has an
`ACCOUNT_KINDS` entry.

Caution: `process.argv[1]` is the entry script. At boot that is `runtime\main.js`; in the command it is
`runtime\agent-account.js`. Both live in the same folder, so `path.dirname(process.argv[1])` + `agent-account.js` is
right in both.

In `boot.ts`:
- Remove the `ClaudeUserStore, claudeUserCommandText, syncAccountShims` import, `writeClaudeUserCommands` and the
  `if (session.agents?.claude) writeClaudeUserCommands(dir);` line in `writeAgentCommands`.
- Import `refreshShims` from `../agents/agent-account.js`. That module reads `session` on import, as boot.ts already
  does, so the import is fine in boot; tests import only the pure `agent-accounts.ts`.
- The `dbCommands` task becomes async:
  ```ts
  dbCommands: async () => {
    if (dryRun) return;
    this.dbBin = writeDbCommand();
    await refreshShims();
  },
  ```
  Nothing in `graph.ts` changes (same task id, same stage).

### 4.4 Small edits

- `scripts/bundle.mjs`: entry `'claude-user'` -> `'agent-account'`.
- `eslint.config.mjs`: delete the `'src/guest/agents/claude-user.ts', // the interactive claude-user command` line
  from `BLOCKING_ALLOWED` (the new command is async).
- `src/selftest/index.ts`: `claudeUsersSuite` import/entry -> `agentAccountsSuite` from `./agent-accounts.test.js`.
- `src/selftest/layout.test.ts`: `'guest/agents/claude-users.js'` -> `'guest/agents/agent-accounts.js'`.
- `CLAUDE.md` "No side-effect imports" list: `agents/claude-users` -> `agents/agent-accounts`.

### 4.5 Tests: `src/selftest/agent-accounts.test.ts` (suite `agent-accounts`, not live, async run, temp folders only)

Title: `'agent accounts: names, commands, the store, environments and shims'`. Use `t.at` / `t.dir`; a fake runner
`{ node: 'C:\\n\\node.exe', script: 'C:\\r\\agent-account.js' }`; harnesses taken from `DEFAULTS.harnesses`.

Sections and assertions (each a `t.check` / `t.equal` with the quoted message):
- **names**: `personal`, `work-2`, `a`, 32 chars ok ("kebab-case names are fine"); `''`, `Personal`, `a_b`, `-a`,
  `a-`, `a--b`, 33 chars, `ä`, `a b`, `..` refused ("capitals, underscores, edge or double hyphens, long and non-ASCII
  names are refused"); every `RESERVED_NAMES` entry refused ("command words are reserved").
- **commands**: `accountCommand('claude', claude, 'personal') === 'claude-personal'`, `continue` -> `cn-work`
  ("the command is the agent's word, a hyphen and the name"); `commandProblem('claude-mem', taken)` not null,
  `commandProblem('claude-alt', taken)` null ("a name that makes an existing command is refused").
- **kinds**: every key of `ACCOUNT_KINDS` is a key of `DEFAULTS.harnesses` ("every supported agent is one the
  sandbox installs"); `accountKind('opencode') === null` and `NOT_SUPPORTED.opencode` set; `accountKind('toString')
  === null` ("only own entries count").
- **tokens**: Claude accepts `sk-ant-oat01-` + 20 chars, refuses `sk-ant-api...`, a token with a space, 501 chars;
  amp accepts 30 plain chars, refuses 10 ("tokens are checked per agent").
- **store**: empty root -> `[]`; save claude `personal` with a token, get it back; save again replaces (one account);
  `save('claude','x','secret-value-not-a-token')` rejects and the message does not contain `secret-value` ("an error
  never contains the token"); save codex `work` creates `home`; save crush creates `home\config`, `home\data`;
  write `account.json` with `{"agent":"claude","name":"bad"}` (no token) in `claude\bad`, a 70 KiB file in
  `claude\big`, a valid file whose name says `other` in `claude\mismatch`, a codex file WITH a token in `codex\tok`,
  a folder for agent `opencode` -> `list()` returns only the two saved accounts, four warnings, none of them contains
  a token ("invalid, oversized, mismatched and wrong-kind accounts are skipped"); `remove('codex','work')` true and
  the folder is gone; `remove('codex','nope')` false.
- **migration**: legacy dir with `Main.json` (name `Main`), `alt_2.json`, `bad.json` (invalid) -> after
  `migrateLegacy`: accounts `claude/main`, `claude/alt-2`; `Main.json` and `alt_2.json` gone, `bad.json` kept, one
  warning ("old claude-user accounts move to the new place; unreadable ones stay"); run it twice: no change, no
  error ("migration runs again safely").
- **environment**: claude: base `{ anthropic_api_key: 'k', ANTHROPIC_AUTH_TOKEN: 'k', PATH: 'p' }` -> no API key or
  auth token in any case, `CLAUDE_CODE_OAUTH_TOKEN` = token, `PATH` kept, base unchanged ("Claude: the token, and
  nothing that outranks it"); codex: `CODEX_HOME` = home, `CODEX_SQLITE_HOME` = `<local>\sqlite`, `OPENAI_API_KEY`
  removed, a base `codex_home` lower-case key replaced (only one key whose upper-case is CODEX_HOME) ("Codex: its own
  folder, its database on the sandbox's disk"); copilot: `GH_TOKEN`, `GITHUB_TOKEN`, `COPILOT_GITHUB_TOKEN` removed;
  crush: both variables point below home.
- **shims**: `accountShimText('codex','work',runner)` equals the exact two CRLF lines; `planShims` for claude
  `personal` + codex `work` + amp `x` (amp not configured in the given agents) -> files `claude-personal.cmd`,
  `claude-user-personal.cmd`, `codex-work.cmd`, and amp in `skipped` ("only configured agents get commands; Claude
  keeps its old command too"); with `taken` containing `codex-work` -> codex in `skipped`. `syncShims` in a temp bin
  holding `codex.cmd` (unmarked), `claude-mem.cmd` (unmarked), `old-gone.cmd` (marked), `claude-user-old.cmd`
  (`@claude-user old %*\r\n`, 1.32 style): afterwards `codex.cmd` and `claude-mem.cmd` unchanged, `old-gone.cmd` and
  `claude-user-old.cmd` gone, planned files present ("old shims go; files the sandbox did not write stay").
- **text**: `accountTable` of two accounts contains both names and commands and no token; empty table text equals the
  quoted line; `agentsTable()` mentions every `ACCOUNT_KINDS` key and `opencode`.
- **claude-user**: `legacyArguments` table of the five cases in 4.1 ("claude-user keeps its old grammar").

### 4.6 Docs

- New `docs/agent-accounts.md` (title `# Agent accounts`): what it is (two sentences: a second login next to the
  main one, started by its own command, in any tab, at the same time); quick start
  (`agent-account add claude personal` -> `claude-personal`; `agent-account add codex work` -> `codex-work`, first
  start signs in); the table "Agent | Command | How you sign in | Shared with the main login" for the ten supported
  agents (from section 2, plain words, no variable names except in a final "How it works" section); the agents that
  cannot, one line each with why; names (rules and examples, reserved words, clashing commands refused); where they
  are kept (`C:\AgentData\state\agent-accounts`, kept between sandboxes unless agent state is not kept; tokens never
  shown; deleting with `agent-account remove`); `claude-user` still works; Codex rebuilds its thread list after each
  boot. No `sbx-*` hints.
- `docs/toolchains.md`: replace the "Several Claude accounts" section with `### Several accounts per agent` and two
  sentences linking `agent-accounts.md` (`claude-personal`, `codex-work`).
- `docs/README.md`: row `| [agent-accounts.md](agent-accounts.md) | Second logins for agents: claude-personal, codex-work |`
  after `accounts.md`.
- `docs/security.md`: in the section on what the guest keeps, one bullet: agent account tokens
  (`state\agent-accounts`) stay in the guest's persistent state next to the agents' own logins; the PC never reads
  them.
- `README.md`: in the features list, one line: `Several logins per agent in one sandbox: claude-personal,
  codex-work ([agent-accounts.md](docs/agent-accounts.md))`, matching the surrounding format.

### 4.7 Acceptance

- `npm run build`, `npm run lint`, `npm run format:check` pass; `npm test` prints `ALL TESTS PASSED`. Quick loop:
  `npm test -- agent-accounts,layout,agent-commands`.
- `dist/runtime/agent-account.js` exists; `node dist/runtime/agent-account.js --help` prints USAGE; `node
  dist/runtime/agent-account.js agents` prints the table. Do NOT run `add`/`remove` here: they write the real
  `C:\AgentData\state` (allowed manual check: `list`, read-only).
- `rg -n "claude-users|ClaudeUserStore|writeClaudeUserCommands" src scripts CLAUDE.md` finds only the legacy folder
  name inside `migrateLegacy` / `refreshShims`.
- `rg -n "spawnSync|execSync" src/guest/agents/agent-account.ts src/guest/agents/agent-accounts.ts` finds nothing.
- `rg -n "agent-accounts" src/host src/sync src/app` finds nothing (the PC never reads them).
- One commit `Agent accounts: claude-personal, codex-work ... for ten agents` on `feat/agent-accounts`, with the
  attribution lines the coordinator gives. No push, no merge, no version bump.

### 4.8 Pitfalls

- Mapped share: no rename-over (`writeJsonAtomicAsync` handles it), `rm -rf` may fail silently (check the folder is
  gone), never `sed -i`. Write the TypeScript with Edit/Write (backslashes).
- Windows variables are case-insensitive: build the child env so that only one key per upper-cased name exists.
- Never put a token in a warning, error, log line, title, table or test message. `--token-stdin` stays for scripting.
- The command must not use `readBoundedFile` / `writeJsonAtomic` sync variants in `agent-accounts.ts` (the boot awaits
  it); the raw-mode reader in the command is fine.
- `C:\nvm\bin` holds the agents' own shims (`codex.cmd`) and `sbx-*.cmd`: sync deletes only files carrying the marker
  (or the exact 1.32 `@claude-user ` form named `claude-user-*.cmd`).
- `session.agents` may lack an agent whose accounts are saved (turned off since): keep the account, write no shim,
  `list` still shows it (Command column `(agent off)`).
- Do not add the account folders to `harness.home.loginFiles` or anything the host copies; do not touch
  `local-state.ts` (P1's), `environment.ts` (P2's) or host files.
- Old Claude names had capitals or `_`; `claude-user Main` must still start the migrated `main`.

## 5. What the owner must do

- Claude: `agent-account add claude <name>` in a sandbox terminal, sign in in the browser with that account, paste the
  token (needs a Pro, Max, Team or Enterprise plan; the token lasts a year, then add it again).
- Amp: create an access token at https://ampcode.com/settings while signed in as that account, then
  `agent-account add amp <name>` and paste it.
- Codex, Gemini, Copilot, Crush, Continue, Cline, Kimi, Reasonix: `agent-account add <agent> <name>`, then start
  `<command>-<name>` and sign in once in the agent (Copilot and Kimi: type `/login`).

## 6. Proposals (not built; owner decision)

1. opencode and kilo accounts: a second `XDG_DATA_HOME` per account with its own saved SQLite copy (needs the
   local-state copy/save logic to take account folders).
2. Accounts in `sandbox account` / the menu / the web UI (list and start; adding stays in the sandbox because the
   sign-in happens there).
3. A Windows Terminal profile per account ("Claude (personal)") in the new-tab menu.
4. Saving Codex's per-account SQLite between sandboxes (today rebuilt from the session files; only Codex "goals" are
   lost).
