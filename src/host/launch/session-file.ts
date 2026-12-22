// What the guest reads at boot: session.json (the whole launch, decided on this side) and env.cmd for logon.cmd.
import fs from 'node:fs';
import path from 'node:path';
import type {
  DatabasePlan,
  GenerateOptions,
  Generated,
  GuestSession,
  HostProbe,
  ProfileResult,
  ResolvedMapping,
} from '../../core/types.js';
import { clipboardLine, type ClipboardPlan } from '../../core/clipboard.js';
import { resolveToolchains } from '../../core/detect/index.js';
import { BUILD_DISK_IMAGES_GUEST, hubName, PROJECTS_GUEST, substDrives } from '../../shared/paths/index.js';
import { hostClaudeDir } from '../profile/index.js';
import type { BootProjects } from './boot-projects.js';
import { databaseCatalog } from './database-plan.js';
import { GUEST } from './wsb-file.js';

/** What generateSandbox has decided or staged before it writes session.json. */
export interface SessionParts {
  readonly launchId: string;
  readonly launchPath: string;
  readonly harness: GuestSession['harness'];
  readonly boot: BootProjects;
  readonly mappings: readonly ResolvedMapping[];
  readonly profile: ProfileResult;
  readonly databases: DatabasePlan[];
  readonly toolchains: Generated['toolchains'];
  /** The sandbox's memory (MB), for the agents' memory limit. */
  readonly memoryMb: number;
  /** What sandbox.clipboard really gives this launch. */
  readonly clipboard: ClipboardPlan;
}

/** session.json's buildDisk: only when this launch really maps the image folder (the PC's checks passed). */
function buildDiskSession(
  b: GenerateOptions['run']['config']['storage']['buildDisk'],
  mappings: readonly ResolvedMapping[],
): Pick<GuestSession, 'buildDisk'> {
  const mapped = mappings.some((m) => m.guest === BUILD_DISK_IMAGES_GUEST && !m.readOnly);
  if (!b.enabled || !mapped) return {};
  return {
    buildDisk: { maxGb: b.maxGb, minFreeGb: b.minFreeGb, folders: [...b.folders], copyBinaries: b.copyBinaries },
  };
}

/** What was found on this PC to copy instead of download. */
export function hostToolsOf(probe: HostProbe): GuestSession['hostTools'] {
  return {
    node: Boolean(probe.nodeDir),
    nodeVersion: probe.nodeDir || probe.nvmNode ? probe.hostNodeVersion.replace(/^v/, '') : null,
    harnessExecutable: probe.harnessExe?.file ?? null,
    git: Boolean(probe.gitDir),
    nvm: Boolean(probe.nvmDir),
    volta: Boolean(probe.volta),
    pyenv: Boolean(probe.pyenv),
  };
}

/** A setting that is a number or "off", as the guest reads it (null = off). */
function offAsNull(value: number | 'off'): number | null {
  return value === 'off' ? null : value;
}

/** session.json. The key order is the file's byte order: keep it. */
export function guestSession(o: GenerateOptions, parts: SessionParts): GuestSession {
  const { config, workspaceHost, harnessName } = o.run;
  const { profile } = parts;
  return {
    launchId: parts.launchId,
    project: path.basename(workspaceHost),
    projectId: hubName(workspaceHost, []),
    workspace: config.guestWorkspace,
    workspaceHost,
    projectsDir: PROJECTS_GUEST,
    // Every folder mapped for other projects (roots and projects mapped at boot): the guest accepts projects in them.
    roots: [...parts.boot.roots, ...parts.boot.projects].map((r) => r.guest),
    mappedProjects: [
      ...parts.boot.roots.map((r) => ({ host: r.host, guest: r.guest, root: true })),
      ...parts.boot.projects.map((r) => ({ host: r.host, guest: r.guest })),
    ],
    ...(o.autoSession === false ? { autoSession: false } : {}),
    harnessName,
    // The environment (it may hold API keys) travels in a one-shot file in <data>\secrets, never in this file.
    harness: parts.harness ? { ...parts.harness, environment: {} } : null,
    harnessArguments: o.harnessArgs,
    persistAgentState: config.storage.persistAgentState,
    networking: config.sandbox.networking,
    headless: config.sandbox.headless,
    clipboard: {
      bridge: parts.clipboard.bridge,
      toPc: parts.clipboard.toPc,
      toSandbox: parts.clipboard.toSandbox,
      line: clipboardLine(parts.clipboard, config.sandbox.engine),
    },
    network: config.network,
    provisioning: config.provisioning,
    // "auto" is decided here, so the guest and the launch table agree.
    toolchains: resolveToolchains(config.toolchains, parts.toolchains),
    databases: parts.databases,
    databaseCatalog: databaseCatalog(config.databases),
    versions: o.run.versions,
    attach: config.attach,
    hooks: config.hooks,
    downloads: config.downloads,
    ...(o.vpn ? { vpn: o.vpn.session } : {}),
    hostTools: hostToolsOf(o.probe),
    claudeProfile: {
      overwrite: config.claudeProfile.overwrite,
      items: profile.staged,
      credentials: profile.credentials,
      hostConfigDir: profile.hostDir ?? hostClaudeDir(config.claudeProfile),
      syncClaudeMem: config.claudeProfile.syncClaudeMem,
    },
    personalization: fs.existsSync(path.join(parts.launchPath, 'personalize', 'personalize.reg')),
    substDrives: substDrives(parts.mappings.map((m) => m.guest)),
    mappedFolders: parts.mappings
      .filter((m) => m.guest !== GUEST.launch && !m.guest.toLowerCase().startsWith(GUEST.hostTools.toLowerCase()))
      .map((m) => ({ guest: m.guest, readOnly: m.readOnly })),
    cpuLimitPercent: config.sandbox.cpuLimit === 'none' ? null : config.sandbox.cpuLimit,
    pageFileMb: config.sandbox.pageFileMb,
    agentBackstop: config.sandbox.agentMemoryHeadroomMb,
    hygiene: {
      endSessionProcesses: config.sandbox.endSessionProcesses,
      strayMinutes: offAsNull(config.sandbox.strayProcessMinutes),
      noticeMinutes: offAsNull(config.sandbox.idleProcessNoticeMinutes),
      diskWarnGb: offAsNull(config.sandbox.diskWarnGb),
      diskCleanGb: offAsNull(config.sandbox.diskCleanGb),
      keepInProjects: config.sandbox.keepAgentsInProjects,
    },
    codex: config.codex,
    pressureResponse: config.sandbox.pressureResponse,
    nativeImages: config.sandbox.nativeImages,
    gitGcWhenQuiet: config.sandbox.gitGcWhenQuiet,
    removeMergedWorktrees: config.sandbox.removeMergedWorktrees,
    apps: config.apps,
    auditProcesses: config.audit.enabled && config.audit.processes,
    agentHomes: Object.assign({}, ...Object.values(config.harnesses).map((h) => h.home?.env ?? {})),
    agentProfileDirs: Object.fromEntries(
      Object.entries(config.harnesses).flatMap(([name, h]) =>
        h.home?.profileDirs?.length ? [[name, h.home.profileDirs]] : [],
      ),
    ),
    agents: Object.fromEntries(Object.entries(config.harnesses).map(([name, h]) => [name, { ...h, environment: {} }])),
    ...(o.pcInstalls?.manifest.items.length ? { pcInstalls: o.pcInstalls.manifest } : {}),
    ...buildDiskSession(config.storage.buildDisk, parts.mappings),
    ...(o.accountLeases?.length ? { accountLeases: [...o.accountLeases] } : {}),
  };
}

/**
 * env.cmd, which logon.cmd calls before it opens Windows Terminal: Terminal expands "%AGENT_WORKSPACE%" (the starting
 * folder of new tabs) from its own environment, and the runtime only sets the variable machine-wide after Terminal
 * started. `%` is doubled for cmd; a Windows path holds no quotes.
 */
export function logonEnv(workspace: string): string {
  return '@set "AGENT_WORKSPACE=' + workspace.replace(/[\r\n"]/g, '').replace(/%/g, '%%') + '"\r\n';
}
