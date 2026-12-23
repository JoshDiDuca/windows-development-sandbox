// Shared types. Config and channel types come straight from the zod schemas, so each shape is defined exactly once.
import type { z } from 'zod';
import type { ClipboardPlan } from './clipboard.js';
import type { AutoToolchain, ToolchainDecision } from './detect/index.js';
import type { BootWant } from './local-config/index.js';
import type {
  ConfigSchema,
  GitAccessSchema,
  HarnessSchema,
  LocalOverridesSchema,
  MappingSchema,
} from './schema/index.js';

import type { ClaudeLogins } from '../shared/accounts/claude-logins.js';
import type { Payloads } from '../shared/accounts/payloads.js';
import type { ServiceKind } from '../shared/accounts/kinds.js';
import type { PcInstallManifest } from '../shared/paths/pc-installs.js';

export type {
  AttachEndpoint,
  GuestRequest,
  GuestResponse,
  SandboxStatus,
  SessionStatus,
} from '../shared/channel/index.js';

export type Config = z.output<typeof ConfigSchema>;
export type Overrides = z.output<typeof LocalOverridesSchema>;
export type GitAccess = z.output<typeof GitAccessSchema>;
export type Harness = z.output<typeof HarnessSchema>;
export type Mapping = z.output<typeof MappingSchema>;
export type Toolchains = Config['toolchains'];
export type ClaudeProfileConfig = Config['claudeProfile'];

/** label: shown in the launch table, e.g. "outside the project, allowed". */
export interface ResolvedMapping {
  host: string;
  guest: string;
  readOnly: boolean;
  label?: string;
}
export interface LocalConfigFile {
  path: string;
  hash: string;
  data: unknown;
}
export interface LoadedConfig {
  config: Config;
  configPath: string | null;
  base: string;
  /**
   * The files the settings came from: the machine file (all-users install) and the user file, null when absent.
   * Optional so callers that build a LoadedConfig by hand (no files) keep compiling.
   */
  layers?: { machine: string | null; user: string | null };
  /**
   * Settings in those files that this version does not know (a newer version wrote them): ignored, never removed from
   * the file. Optional so callers that build a LoadedConfig by hand keep compiling.
   */
  ignoredKeys?: readonly string[];
}

export interface RunRequest {
  packageRoot: string;
  loaded: LoadedConfig;
  cwd: string;
  workspace?: string;
  harness?: string;
  noAgent: boolean;
  noLocalConfig: boolean;
  trustConfig: boolean;
  scripts: string[];
  headless?: boolean;
  /** --database: start these whatever the config and detection say. */
  databases?: string[];
  nodeVersion?: string;
  pythonVersion?: string;
  ask?: (question: string) => Promise<boolean>;
  /** `ask` can reach you (default: stdin is a terminal). Tests set it. */
  interactive?: boolean;
}
export interface ResolvedRun {
  config: Config;
  storageRoot: string;
  dataPath: string;
  workspaceHost: string;
  harnessName: string;
  scripts: string[];
  localConfigPath: string | null;
  notes: string[];
  versions: ToolVersions;
  /** Your config asks for guestWorkspace "mirror" (project roots then appear at their PC paths too). */
  mirror?: boolean;
  /** The project file's folders outside the project that you allowed (host paths; the launch table marks them). */
  outsideMappings?: string[];
}

/** A requested version plus where the request came from (shown to the user). */
export interface VersionSpec {
  spec: string;
  source: string;
}
export interface ToolVersions {
  node: VersionSpec;
  nodeExtra: string[];
  python: VersionSpec;
}

export interface HostProbe {
  nodeDir: string | null;
  harnessExe: { dir: string; file: string } | null;
  gitDir: string | null;
  nvmDir: string | null;
  hostNodeVersion: string;
  /** This PC's Node is one of nvm's versions, so it comes in with nvm and nodeDir stays unmapped. */
  nvmNode?: boolean;
  /** This PC has Volta / pyenv-win (VOLTA_HOME / PYENV set). */
  volta?: boolean;
  pyenv?: boolean;
}

/** A database the sandbox runs, and why ("compose.yaml: a compose service runs Postgres"). */
export interface DatabasePlan {
  database: 'postgres' | 'mysql' | 'sqlserver' | 'mongodb' | 'redis' | 'dynamodb';
  reasons: string[];
  version: string;
  port: number;
  adminPort?: number;
}

/** The VPN decided at launch (host/vpn/prepare.ts): its checked profile, and the login for the one-shot file. */
export interface PreparedVpn {
  session: GuestVpn;
  /** openvpn: the profile text, already checked (goes in the launch folder). */
  profile?: string;
  /** openvpn: the login (one-shot file). */
  credentials?: { username: string; password: string };
  /** wireguard-file: the checked config; holds the private key (one-shot file only). */
  wireguardConfig?: string;
}

/** databases / pcLanguages: use these instead of scanning (tests). */
export interface GenerateOptions {
  packageRoot: string;
  run: ResolvedRun;
  harnessArgs: string[];
  probe: HostProbe;
  freeMemoryBytes?: number;
  /** A retry after a failed vGPU start: the sandbox gets at most this much memory (MB). */
  memoryCapMb?: number;
  /** This PC's total commit limit (RAM plus paging file), used as a stable auto-memory ceiling. */
  commitLimitMb?: number | null;
  /** This PC's current unused commit; used only for a hard launch floor, never to shrink auto RAM. */
  commitAvailableMb?: number | null;
  databases?: DatabasePlan[];
  pcLanguages?: AutoToolchain[];
  /**
   * More projects to map (a restart that adds one keeps the ones in use); knownProjects: instead of known-projects.json
   * (tests).
   */
  extraProjects?: string[];
  knownProjects?: string[];
  /** false: no agent session at boot. */
  autoSession?: boolean;
  /** The other projects mapped at boot with their effective configs: the sandbox boots with what they want too. */
  bootWants?: { projects: BootWant[]; keepOff: string[] };
  /** The VPN for this launch (vpn.enabled); its profile goes in the launch folder, its login in the one-shot file. */
  vpn?: PreparedVpn;
  /** The saved GitHub token (github.shareToken, host/github/deliver.ts): only ever written to the one-shot file. */
  githubToken?: string;
  /** Saved service sign-ins this launch hands over (accounts.<kind>.share): only ever in the one-shot file. */
  serviceAccounts?: Payloads;
  /** The saved Claude logins and their commands (claudeProfile.loginCommands): only ever in the one-shot file. */
  claudeLogins?: ClaudeLogins;
  /** The kinds whose lease this launch holds (a sign-in made or renewed there may come back). Names only. */
  accountLeases?: ServiceKind[];
  /** The launch's id, when the caller made it first (service-account leases name it). */
  launchId?: string;
  /** pcInstalls: this PC's games, engines and editors, read-only under C:\PcInstalls (host/pc-installs). */
  pcInstalls?: { mappings: ResolvedMapping[]; manifest: PcInstallManifest };
  /** The data set's mappings from a storage provider (contained storage); else the data folder is one mapping. */
  dataMappings?: ResolvedMapping[];
  /** Tests: free space on this PC's drive for the build disk's check (default: asked from the drive). */
  buildDiskProbes?: { freeBytes(dir: string): number | null };
}
export interface Generated {
  wsbPath: string;
  launchPath: string;
  launchId: string;
  sessionPath: string;
  memoryMb: number;
  /** The free memory (MB) the size was worked out from, measured before the start. */
  freeMbAtStart?: number;
  /** Plain words when the PC's commit made the memory much smaller than free RAM allowed. */
  memoryNote: string | null;
  /** Why this PC's Claude login was not copied in, when it was not; else null. */
  loginNote: string | null;
  /** The config the sandbox boots with: the launch folder's plus what the other projects mapped at boot want. */
  bootConfig: Config;
  /** Boot settings turned on for another project (setting -> project). */
  widened: Record<string, string>;
  mappings: ResolvedMapping[];
  profile: ProfileResult;
  databases: DatabasePlan[];
  /** Project roots and other projects mapped with the launch folder. */
  projects: { roots: { host: string; guest: string }[]; projects: { host: string; guest: string }[]; notes: string[] };
  toolchains: Record<AutoToolchain, ToolchainDecision>;
  /** Where extra folders went when their own path could not be used, and the optional ones skipped. */
  mappingNotes: string[];
  /** sandbox.clipboard as this launch really gets it. */
  clipboard: ClipboardPlan;
}
/** secretsRemoved: what secrets.strip kept on this PC, e.g. "settings.json env.AWS_SECRET_ACCESS_KEY". */
export interface ProfileResult {
  hostDir: string | null;
  staged: string[];
  skipped: string[];
  credentials: boolean;
  secretsRemoved: string[];
}

/** The VPN of one launch: what the guest needs besides the login (which comes in the one-shot secrets file). */
export interface GuestVpn {
  provider: Config['vpn']['provider'];
  protocol: Config['vpn']['protocol'];
  killSwitch: boolean;
  /** The server's name, for messages. */
  server: string;
  /** openvpn: the checked profile, relative to the launch folder (none for wireguard-file: its config is a secret). */
  profile?: string;
}

/** Written by the host to C:\AgentLaunch\session.json (read-only for the guest): everything the guest needs to know. */
export interface GuestSession {
  launchId: string;
  project: string;
  workspace: string;
  workspaceHost: string;
  /**
   * The launch folder's project id (file-name safe; status files and sessions use it). Older launch folders lack it.
   */
  projectId?: string;
  /**
   * Where project roots appear (C:\Projects), and the guest folders of the roots and the projects mapped at boot. Older
   * launch folders lack them.
   */
  projectsDir?: string;
  roots?: string[];
  /** The same folders with the PC folder each shows (roots first), for the sandbox guide. */
  mappedProjects?: { host: string; guest: string; root?: boolean }[];
  /** false: start no agent session at boot (a restart that adds a project opens its sessions itself). */
  autoSession?: boolean;
  harnessName: string;
  harness: Harness | null;
  harnessArguments: string[];
  persistAgentState: boolean;
  networking: boolean;
  headless: boolean;
  /**
   * sandbox.clipboard "text": the bridge runs in the daemon (older launch folders lack it).
   * line: the boot summary's words.
   */
  clipboard?: { bridge: boolean; toPc: boolean; toSandbox: boolean; line: string };
  network: Config['network'];
  provisioning: Config['provisioning'];
  toolchains: Toolchains;
  databases: DatabasePlan[];
  versions: ToolVersions;
  /** Every database `sbx-db start` can run later (older launch folders lack it). */
  databaseCatalog?: DatabasePlan[];
  attach: Config['attach'];
  hooks: Config['hooks'];
  downloads: Config['downloads'];
  /** Set when the VPN is on for this launch (older launch folders lack it). */
  vpn?: GuestVpn;
  /** nodeVersion: this PC's Node (e.g. 22.11.0), found under nvm\v<version> when nvm is mapped, else under node. */
  /** volta / pyenv: this PC uses them (their "auto" settings turn them on in the sandbox too). */
  hostTools: {
    node: boolean;
    nodeVersion: string | null;
    harnessExecutable: string | null;
    git: boolean;
    nvm: boolean;
    volta?: boolean;
    pyenv?: boolean;
  };
  claudeProfile: {
    overwrite: boolean;
    items: string[];
    credentials: boolean;
    hostConfigDir: string | null;
    syncClaudeMem: boolean;
  };
  personalization: boolean;
  /**
   * Drives other than C: that bootstrap.ps1 makes with subst before anything uses them: letter D-Z onto
   * C:\Mirror\<letter>.
   */
  substDrives?: { letter: string; target: string }[];
  /** Every folder mapped from this PC at launch (not the launch folder or the host tools): the owner's real folders. */
  mappedFolders?: { guest: string; readOnly: boolean }[];
  /**
   * sandbox.cpuLimit as a number (null = no cap); sandbox\scripts\set-cpu-cap.ps1 applies it before anything starts.
   */
  cpuLimitPercent?: number | null;
  /** sandbox.pageFileMb ('auto' or fixed MB; 0 = Windows' own); set as a fixed pagefile at logon. */
  pageFileMb?: 'auto' | number;
  /**
   * sandbox.agentMemoryHeadroomMb: how far below the sandbox's commit limit the last-resort backstop of the agents'
   * job sits ("auto", MB, or "none"). ptyhost reads the commit limit in the sandbox and sets it once, on the job it
   * creates.
   */
  agentBackstop?: 'auto' | 'none' | number;
  /** The codex settings: the flags every Codex start gets and what boot writes to its config.toml. */
  codex?: Config['codex'];
  /** sandbox.pressureResponse: the daemon slows builds down when memory runs low. */
  pressureResponse?: boolean;
  /** sandbox.nativeImages: the daemon precompiles the helpers in the background (missing = true). */
  nativeImages?: boolean;
  /** sandbox.gitGcWhenQuiet: git gc --auto in the projects' repos when their sessions end (absent: on). */
  gitGcWhenQuiet?: boolean;
  /** sandbox.removeMergedWorktrees: remove merged, clean, quiet worktrees of the repo's .worktrees (absent: on). */
  removeMergedWorktrees?: boolean;
  /** The agent-hygiene settings (null = "off"); launch folders of older versions lack it: the defaults apply. */
  hygiene?: {
    endSessionProcesses: boolean;
    strayMinutes: number | null;
    noticeMinutes: number | null;
    diskWarnGb: number | null;
    diskCleanGb: number | null;
    keepInProjects: boolean;
  };
  /** Apps to install (catalogue ids and your own programs); missing in launch folders of older versions. */
  apps?: Config['apps'];
  /** audit.enabled and audit.processes: the sandbox reports the programs it starts (host keeps the log). */
  auditProcesses?: boolean;
  /** Every agent's home variables (CODEX_HOME ...) -> folder below the state folder; older launch folders lack it. */
  agentHomes?: Record<string, string>;
  /** Per agent: folders of the user profile (.qwen ...) linked into the persistent state at boot. */
  agentProfileDirs?: Record<string, string[]>;
  /** Every configured agent (without its environment): a terminal command each; older launch folders lack it. */
  agents?: Record<string, Harness>;
  /** pcInstalls: what is mapped read-only under C:\PcInstalls (paths in the sandbox only); older launches lack it. */
  pcInstalls?: PcInstallManifest;
  /**
   * The build disk this launch uses (storage.buildDisk): present only when the PC prepared the image folder and mapped
   * it at C:\AgentBuildDisk. Never read from a project file. copyBinaries: copy Unreal Binaries back after a build.
   */
  buildDisk?: { maxGb: number; minFreeGb: number; folders: string[]; copyBinaries: boolean };
  /** Service sign-ins whose lease this launch holds: the sandbox hands renewed ones back (names only). */
  accountLeases?: ServiceKind[];
}
