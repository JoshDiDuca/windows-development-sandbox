// How agent add-ons plug into the agents. Pure: the sandbox writes what these return (guest/setup/managed-policy.ts,
// guest/setup/addon-mcp.ts, guest/setup/headroom.ts, guest/boot/guide.ts), the self-test checks them. Everything goes
// into the sandbox's own Claude files (managed settings, its .claude.json), never into a file on this PC.
// - rtk documents its Claude Code hook as a PreToolUse entry for Bash that runs `rtk hook claude`.
// - Headroom is a proxy: Claude Code reaches the API through it (ANTHROPIC_BASE_URL in the managed settings' env).
// - MCP servers (Playwright, Context7, Perplexity ...) are user-scope servers named sbx-... in the sandbox's
//   .claude.json, and for the add-ons marked `codex` also [mcp_servers.sbx-...] tables in its Codex config.toml.
import { sandboxFolder } from '../paths/index.js';
import type { AddonMcp } from './catalogue.js';

/** One hook command in Claude Code's settings. */
interface ClaudeHook {
  readonly type: 'command';
  readonly command: string;
}

/** A hook entry: the tools it applies to (absent = the event has no matcher) and its commands. */
interface HookEntry {
  readonly matcher?: string;
  readonly hooks: readonly ClaudeHook[];
}

/** Claude Code's managed-settings.json as the sandbox writes it. */
export interface ManagedSettings {
  readonly permissions?: { readonly deny: readonly string[] };
  readonly hooks?: {
    readonly PreToolUse?: readonly HookEntry[];
    readonly SessionStart?: readonly HookEntry[];
    readonly SubagentStart?: readonly HookEntry[];
    readonly PostToolUse?: readonly HookEntry[];
  };
  readonly env?: Readonly<Record<string, string>>;
  /** Empty strings hide the commit trailer and the pull request line. */
  readonly attribution?: { readonly commit: string; readonly pr: string };
  /** The older switch for the trailer (ignored by a version that reads attribution). */
  readonly includeCoAuthoredBy?: boolean;
  /** Claude Code's auto-mode classifier notes (prose; "$defaults" keeps the built-in rules). */
  readonly autoMode?: { readonly environment: readonly string[]; readonly allow: readonly string[] };
}

/** A folder mapped into the sandbox from this PC (what session.json lists as mappedFolders). */
export interface MappedPlace {
  readonly guest: string;
  readonly readOnly: boolean;
}

/** What the auto-mode settings are built from: whether git access is full, and the session's mapped folders. */
export interface AutoModeContext {
  readonly gitFull: boolean;
  readonly folders: readonly MappedPlace[];
}

/**
 * What the auto-mode classifier is told about this machine (autoMode.environment), built from the session's real
 * mappings: the places that persist are the owner's real PC folders, and only the rest of C: is temporary.
 */
export function autoModeEnvironment(folders: readonly MappedPlace[]): string {
  const seen = new Set<string>();
  const places: string[] = [];
  for (const f of folders) {
    const guest = f.guest.replace(/[\\/]+$/, '');
    if (!guest || seen.has(guest.toLowerCase())) continue;
    seen.add(guest.toLowerCase());
    const real = sandboxFolder(guest);
    places.push(guest + (real !== guest ? ' (also ' + real + ')' : '') + (f.readOnly ? ' (read-only)' : ''));
  }
  return (
    "This machine is a disposable Windows Sandbox that is wiped when it closes. These places are the owner's real PC folders, so changes and deletions there are real and kept: the project folders under C:\\Projects and C:\\Workspace, C:\\AgentData" +
    (places.length ? ', and every mapped folder: ' + places.join('; ') : '') +
    ". Everything else on C: is temporary. C:\\Projects\\AgentProjects holds the owner's projects; the agent's own project and its worktrees are its working area."
  );
}

/** Exceptions for routine work (autoMode.allow); the git line is left out unless git access is full. */
export function autoModeAllow(gitFull: boolean): string[] {
  return [
    ...(gitFull
      ? [
          'Local git housekeeping in a project folder is allowed: merge, commit, rebase of an unpushed branch, worktree add and remove, and deleting a local branch that is already merged into the current branch or into a pushed branch. Pushing is not covered by this.',
        ]
      : []),
    "Deleting files and folders the agent created in this session, and build output (node_modules, bin, obj, target, Intermediate, Binaries, dist), extracted downloads and scratch files, is allowed in the agent's own project folder and its .worktrees folder; also a git worktree that `git worktree list` of the agent's own project shows, wherever it sits (git worktree remove); C:\\nvm build caches; %TEMP%; and the scratchpad. Never allowed: files git tracks or that hold uncommitted changes, untracked files the agent did not create (so no git clean, git checkout -- ., git reset --hard or git stash drop), another project's source or work under C:\\Projects\\AgentProjects, C:\\AgentData\\state, C:\\PcInstalls, any other mapped PC folder, another Windows user's data, or pushing or force-pushing.",
    'Ending a process the agent itself started in this session, by its process id, is allowed.',
  ];
}

/** The command Claude Code runs for rtk's hook: the program by its full path (quoted, forward slashes for Git Bash). */
export function rtkHookCommand(exe: string): string {
  return '"' + exe.replace(/\\/g, '/') + '" hook claude';
}

/** The modes of AgentNotice.exe (sandbox\csharp\AgentNotice.cs) the managed settings call as hooks. */
export type NoticeMode = 'session-start' | 'subagent-start' | 'post-tool' | 'pre-file';

/** The command for one AgentNotice mode: full path in double quotes, forward slashes (Git Bash), like rtk's. */
export function noticeHookCommand(exe: string, mode: NoticeMode): string {
  return '"' + exe.replace(/\\/g, '/') + '" ' + mode;
}

/**
 * The post-tool command: the program starts only while the watch's flag file exists (it has something to say), so a
 * Bash call without news costs no .NET start. Otherwise the builtin `read` drains stdin (no broken pipe for Claude
 * Code) and the command ends with status 0. A stale flag is harmless: the program checks the status age itself.
 */
export function noticeGatedCommand(exe: string, mode: NoticeMode, flag: string): string {
  return (
    'if [ -e "' +
    flag.replace(/\\/g, '/') +
    '" ]; then exec ' +
    noticeHookCommand(exe, mode) +
    "; else read -r -d '' _ || true; fi"
  );
}

/** The tools whose file path the fence checks (NotebookEdit and MultiEdit may not exist in every version: harmless). */
export const FILE_FENCE_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit';

/** AgentNotice's hooks: disk numbers at session and subagent start, warnings after shell tools, the file fence. */
function noticeHooks(exe: string, fence: boolean, dueFlag: string | null): NonNullable<ManagedSettings['hooks']> {
  const one = (mode: NoticeMode): readonly ClaudeHook[] => [{ type: 'command', command: noticeHookCommand(exe, mode) }];
  const post: readonly ClaudeHook[] = dueFlag
    ? [{ type: 'command', command: noticeGatedCommand(exe, 'post-tool', dueFlag) }]
    : one('post-tool');
  return {
    SessionStart: [{ hooks: one('session-start') }],
    SubagentStart: [{ hooks: one('subagent-start') }],
    PostToolUse: [{ matcher: 'Bash|PowerShell', hooks: post }],
    ...(fence ? { PreToolUse: [{ matcher: FILE_FENCE_MATCHER, hooks: one('pre-file') }] } : {}),
  };
}

/**
 * The managed settings for the git deny rules, rtk's Bash hook when rtk is installed (`rtkExe`) and the Headroom proxy
 * when it runs (`headroomUrl`). With `noAttribution` the keys that turn Claude's commit and pull request attribution
 * off (managed settings win over the user's and the project's; empty strings work in every version, `false` needs
 * 2.1.281), and with `autoMode` (null = off) the autoMode notes for the classifier.
 * Null when there is nothing to write (the file is removed then).
 */
export function claudeManagedSettings(
  deny: readonly string[],
  rtkExe: string | null,
  headroomUrl: string | null = null,
  noAttribution = false,
  /** Tell auto mode it is in a disposable sandbox: null = off. */
  autoMode: AutoModeContext | null = null,
  /** AgentNotice.exe (null = no notice hooks) and whether its file fence (sandbox.keepAgentsInProjects) is on. */
  notice: { readonly exe: string; readonly fence: boolean; readonly dueFlag?: string } | null = null,
): ManagedSettings | null {
  if (!deny.length && !rtkExe && !headroomUrl && !noAttribution && autoMode === null && !notice) return null;
  const rtkEntries: readonly HookEntry[] = rtkExe
    ? [{ matcher: 'Bash', hooks: [{ type: 'command', command: rtkHookCommand(rtkExe) }] }]
    : [];
  const noticeSet = notice ? noticeHooks(notice.exe, notice.fence, notice.dueFlag ?? null) : {};
  const preToolUse = [...rtkEntries, ...(noticeSet.PreToolUse ?? [])];
  const hooks = { ...noticeSet, ...(preToolUse.length ? { PreToolUse: preToolUse } : {}) };
  return {
    ...(deny.length ? { permissions: { deny } } : {}),
    ...(Object.keys(hooks).length ? { hooks } : {}),
    ...(headroomUrl ? { env: { ANTHROPIC_BASE_URL: headroomUrl } } : {}),
    ...(noAttribution ? { attribution: { commit: '', pr: '' }, includeCoAuthoredBy: false } : {}),
    ...(autoMode !== null
      ? {
          autoMode: {
            environment: ['$defaults', autoModeEnvironment(autoMode.folders)],
            allow: ['$defaults', ...autoModeAllow(autoMode.gitFull)],
          },
        }
      : {}),
  };
}

/** The line every agent's sandbox guide gets while rtk is installed (Claude's commands go through it on their own). */
export const RTK_GUIDE_LINE =
  "- rtk is on PATH and compacts command output: Claude Code's Bash commands go through it on their own; in other agents prefix shell commands with `rtk` (`rtk git status`, `rtk cargo test`, `rtk ls`).";

/** Headroom listens here, on loopback only (its default port). */
export const HEADROOM_PORT = 8787;
/** The only upstream Headroom forwards to: Anthropic's API, set on its command line. */
export const HEADROOM_UPSTREAM = 'https://api.anthropic.com';

/** Claude Code's ANTHROPIC_BASE_URL while the proxy runs. */
export function headroomUrl(port: number = HEADROOM_PORT): string {
  return 'http://127.0.0.1:' + port;
}

/**
 * The compressors that run offline. Kompress is left out: it needs a model download that HEADROOM_OFFLINE refuses, so
 * it only warned (about 200 lines a boot) and compressed nothing.
 */
export const HEADROOM_COMPRESSORS = 'smart_crusher,code_aware,search,log,tabular,config,html,image';

/**
 * `headroom proxy` on loopback, forwarding only to Anthropic's API, with no telemetry and none of the polling that
 * HEADROOM_OFFLINE refuses anyway (subscription usage).
 *
 * `--lossless`: nothing is cut out of what the model sees. By default the proxy drops rows and leaves a retrieval
 * marker, and while a request holds one it asks the API for the whole answer at once, so nothing shows until the model
 * has finished. (`--no-ccr` streams too, but what it drops cannot be fetched back.)
 */
export function headroomArgs(port: number = HEADROOM_PORT): string[] {
  return [
    'proxy',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--anthropic-api-url',
    HEADROOM_UPSTREAM,
    '--no-telemetry',
    '--no-subscription-tracking',
    '--lossless',
    '--compressor',
    HEADROOM_COMPRESSORS,
  ];
}

/**
 * Headroom's own switches: HEADROOM_OFFLINE refuses every connection Headroom would make on its own (telemetry, update
 * checks, model downloads, usage polling) and keeps only the forwarding of the agent's requests.
 */
export const HEADROOM_ENV: Readonly<Record<string, string>> = {
  HEADROOM_OFFLINE: '1',
  HEADROOM_TELEMETRY: 'off',
  HEADROOM_BEACON: 'off',
  HEADROOM_UPDATE_CHECK: 'off',
  DO_NOT_TRACK: '1',
  HF_HUB_OFFLINE: '1',
  PYTHONIOENCODING: 'utf-8',
};

/** Variables the proxy never gets: keys, tokens and passwords of the agents (it only forwards what Claude sends). */
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;

/** The environment Headroom starts with: the sandbox's, minus anything secret, plus its own switches. */
export function headroomEnv(base: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base))
    if (value !== undefined && !SECRET_NAME.test(name) && !/^(ANTHROPIC|OPENAI|CLAUDE)_/i.test(name)) env[name] = value;
  return { ...env, ...HEADROOM_ENV };
}

/** The guide line while the proxy runs. */
export function headroomGuideLine(logFile: string): string {
  return (
    "- Headroom compresses Claude Code's requests: Claude Code reaches the API through its proxy on " +
    headroomUrl() +
    ' (log: `' +
    logFile +
    '`). If Claude Code cannot reach the API, the proxy stopped: it starts again with the next sandbox, or turn Headroom off in Apps.'
  );
}

/** A user-scope MCP server in Claude Code's .claude.json: a program it starts, or a remote server over HTTP. */
export type McpServerConfig =
  | {
      readonly type: 'stdio';
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
    }
  | { readonly type: 'http'; readonly url: string };

/** The name prefix of the sandbox's own MCP servers: names with it are the sandbox's to add and remove. */
export const ADDON_MCP_PREFIX = 'sbx-';

/** What the sandbox knows about an installed add-on beyond its folder: its program, and variables found at boot. */
export interface AddonPlace {
  /** The add-on's program (for `program` servers). */
  readonly exe?: string | null;
  /** Variables only the sandbox can tell (a path), added to the entry's fixed ones. */
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * The MCP server of an installed add-on: `node <folder>\<script> <args>` (Node is on PATH in every sandbox), its own
 * program, or its remote address. Null when a program server's program is missing.
 */
export function addonMcpServer(folder: string, mcp: AddonMcp, place: AddonPlace = {}): McpServerConfig | null {
  if (mcp.url) return { type: 'http', url: mcp.url };
  const env = { ...(mcp.env ?? {}), ...(place.env ?? {}) };
  if (mcp.program) return place.exe ? { type: 'stdio', command: place.exe, args: [...(mcp.args ?? [])], env } : null;
  if (!mcp.script) return null;
  const script = folder.replace(/[\\/]+$/, '') + '\\' + mcp.script.replace(/\//g, '\\');
  return { type: 'stdio', command: 'node', args: [script, ...(mcp.args ?? [])], env };
}

/** An add-on's server as Codex runs it: the Claude Code one, plus the agent variables Codex must pass on. */
export type CodexMcpServer = McpServerConfig & { readonly envVars?: readonly string[] };

/** A TOML string (JSON's escapes are TOML's basic-string escapes). */
const tomlString = (s: string): string => JSON.stringify(s);
/** A TOML key: bare when it can be, else quoted. */
const tomlKey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));

/** A table header's dotted key, its parts unquoted ([mcp_servers."sbx-x".env] -> mcp_servers, sbx-x, env). */
function headerPath(line: string): string[] | null {
  const m = /^\s*\[\[?\s*(.*?)\s*\]\]?\s*(#.*)?$/.exec(line);
  if (!m) return null;
  const parts: string[] = [];
  const re = /\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*(\.|$)/y;
  let at = 0;
  while (at < m[1].length) {
    re.lastIndex = at;
    const part = re.exec(m[1]);
    if (!part) return null;
    try {
      parts.push(part[1] !== undefined ? (JSON.parse('"' + part[1] + '"') as string) : (part[2] ?? part[3]));
    } catch {
      return null; // An escape JSON does not know: not one of the sandbox's names.
    }
    at = re.lastIndex;
    if (!part[4]) break;
  }
  return parts;
}

/** The TOML tables of one server. */
function codexServerToml(name: string, server: CodexMcpServer): string[] {
  const head = '[mcp_servers.' + tomlKey(name) + ']';
  const mark = '# Set by the sandbox while this add-on is on in Apps (removed when it is off).';
  if (server.type === 'http') return [head, mark, 'url = ' + tomlString(server.url)];
  const lines = [
    head,
    mark,
    'command = ' + tomlString(server.command),
    'args = [' + server.args.map(tomlString).join(', ') + ']',
  ];
  if (server.envVars?.length) lines.push('env_vars = [' + server.envVars.map(tomlString).join(', ') + ']');
  const env = Object.entries(server.env);
  if (env.length)
    lines.push(
      '',
      '[mcp_servers.' + tomlKey(name) + '.env]',
      ...env.map(([k, v]) => tomlKey(k) + ' = ' + tomlString(v)),
    );
  return lines;
}

/**
 * Codex's config.toml with the add-ons' servers as [mcp_servers.<name>] tables: every table of a `known` sbx-...
 * server is removed first (an add-on turned off), then the servers on are added at the end. Your own servers and
 * settings stay as they are. A server whose name is used some other way in the file (an inline table, dotted keys)
 * is left out (`skipped`), so the file never gets the same key twice. `changed` is false when nothing changes.
 */
export function codexWithAddonMcpServers(
  toml: string,
  servers: Readonly<Record<string, CodexMcpServer>>,
  known: readonly string[],
): { toml: string; changed: boolean; skipped: string[] } {
  const ours = (p: string[] | null): boolean =>
    p !== null && p[0] === 'mcp_servers' && p.length >= 2 && known.includes(p[1]) && p[1].startsWith(ADDON_MCP_PREFIX);
  const kept: string[] = [];
  let skipping = false;
  for (const line of toml.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) skipping = ours(headerPath(line));
    if (!skipping) kept.push(line);
  }
  while (kept.length && kept[kept.length - 1].trim() === '') kept.pop();
  const rest = kept.join('\n');
  const skipped: string[] = [];
  const blocks: string[] = [];
  for (const [name, server] of Object.entries(servers)) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
    if (new RegExp('(^|[\\s.{,])["\']?' + escaped + '["\']?\\s*[.=]', 'm').test(rest)) {
      skipped.push(name);
      continue;
    }
    blocks.push(codexServerToml(name, server).join('\n'));
  }
  const text = [rest, ...blocks].filter((b) => b !== '').join('\n\n') + '\n';
  const normalised = toml.replace(/\r\n/g, '\n');
  const changed = text !== normalised && !(text === '\n' && normalised === '');
  return { toml: changed ? text : toml, changed, skipped };
}

/**
 * The user-scope MCP servers with the add-ons' servers set: every sbx-... server that `known` lists and that is not in
 * `servers` is removed (an add-on turned off); servers of your own are never touched.
 */
export function withAddonMcpServers(
  current: Readonly<Record<string, unknown>>,
  servers: Readonly<Record<string, McpServerConfig>>,
  known: readonly string[],
): Record<string, unknown> {
  const kept = Object.fromEntries(Object.entries(current).filter(([name]) => !known.includes(name) || name in servers));
  return { ...kept, ...servers };
}

/** The guide line for the add-ons' MCP servers and tools (none: no line). */
export function addonGuideLine(mcpNames: readonly string[], ccusage: boolean): string[] {
  return [
    ...(mcpNames.length ? ['- MCP servers in Claude Code from Apps: ' + mcpNames.join(', ') + '.'] : []),
    ...(ccusage ? ['- ccusage is on PATH: `ccusage daily` (or `monthly`, `session`) reports token use and cost.'] : []),
  ];
}
