// The pure half of the registry: every operation, query and view by id, and the web UI's navigation. The browser
// bundle imports this file (and through it only *.def.ts files); app/registry.ts adds the run functions on the Node
// side. A new feature adds its definitions here and its implementations there.
import {
  accessNeeded,
  allows,
  type AnyDefinition,
  type AnyView,
  type Caller,
  type OperationDef,
  type QueryDef,
} from '../kernel/index.js';
import { addAgent, agentsView, listAgents, makeDefaultAgent, removeAgent, startAgent } from './agents/agents.def.js';
import { agentEnv, agentEnvView, agentsEnvSet } from './agents/env.def.js';
import {
  claudeRuleAllow,
  claudeRuleAsk,
  claudeRuleDeny,
  claudeSettings,
  claudeSettingsEdit,
  claudeSettingsGet,
  claudeSettingsSet,
  claudeSettingsUnset,
  claudeSettingsView,
} from './claude/claude.def.js';
import {
  accountsView,
  defaultAccount,
  listAccounts,
  removeAccount,
  renameAccount,
  saveAccount,
  useAccount,
} from './accounts/accounts.def.js';
import { listServices, serviceImport, serviceLogin, serviceLogout } from './accounts/services.def.js';
import { appsView, listApps, requestApp, setCustomApps, toggleApp } from './apps/apps.def.js';
import { browseFolder } from './files/files.def.js';
import { checkEngine, cleanEngine, engineLeftovers, engineStatus, engineView } from './engine/engine.def.js';
import { checkHealth, enableSandbox, healthView, lastHealth, repairHealth } from './health/health.def.js';
import { cleanData, dataView, pruneStorage, showData } from './data/data.def.js';
import {
  changeDataFolder,
  containedOff,
  containedOn,
  containedStatus,
  moveStorage,
  showStorage,
  storageView,
  useStorage,
  buildDiskReset,
  buildDiskStatus,
  buildDiskView,
} from './storage/storage.def.js';
import { cleanUpSandbox, vmDumps } from './sandbox/recovery.def.js';
import { hideWindow, sandboxStatus, sandboxView, showWindow, stopSandbox } from './sandbox/sandbox.def.js';
export { syncProblem } from './sandbox/sandbox.def.js';
export { attentionItems } from './sandbox/overview.def.js';
import {
  addProject,
  allProjects,
  chooseProjects,
  excludeProject,
  includeProject,
  listProjects,
  projectRoots,
  projectsView,
  removeProject,
} from './projects/projects.def.js';
import { listLogs, logsView, tailLog } from './logs/logs.def.js';
import {
  gitState,
  gitStatus,
  gitLog,
  gitCommit,
  gitDiff,
  gitFile,
  gitBlame,
  gitTree,
  gitMessage,
  gitIdentities,
  gitStage,
  gitUnstage,
  gitStageHunk,
  gitCommitChanges,
  gitPush,
  gitIdentityAdd,
  gitIdentityRemove,
  gitIdentityUse,
} from './git/git.def.js';
import { auditView, listAudit } from './audit/audit.def.js';
import { closeSession, listSessions, restartSessions, sessionsView, startShell } from './sessions/sessions.def.js';
import { agentCommandsOff, agentCommandsOn, agentCommandsStatus } from './agent-commands/agent-commands.def.js';
import { vpnLogin, vpnLogout, vpnStatus, vpnView } from './vpn/vpn.def.js';
import { githubLogin, githubLogout, githubStatus, githubView } from './github/github.def.js';
import {
  exportConfig,
  getSetting,
  importConfig,
  listSettings,
  resetSetting,
  setSetting,
  settingsView,
} from './settings/settings.def.js';
import { applyRecommendations, listRecommendations, resetToDefaults } from './settings/recommend.def.js';
import {
  migrateSettings,
  runUpdate,
  updatesStatus,
  updatesVersions,
  updatesView,
  versionsView,
} from './updates/updates.def.js';
import { openWeb, startWeb, stopWeb, webStatus, webView } from './web/web.def.js';
import {
  accessStatus,
  accessView,
  allowDevice,
  lanOff,
  lanOn,
  revokeAccess,
  revokeAllAccess,
} from './access/access.def.js';
import { addWebUser, listWebUsers, removeWebUser, setWebPassword, signOutWebUser } from './access/users.def.js';
import {
  forgetEngineFolder,
  openEpicLauncher,
  clearUnrealCache,
  registerEngineFolder,
  unrealOverview,
  unrealView,
} from './unreal/unreal.def.js';

import {
  addEditorBridge,
  openUnityHub,
  removeEditorBridge,
  unityOverview,
  unitySignIn,
  unityView,
} from './unity/unity.def.js';

export type { UnrealOverview } from './unreal/unreal.def.js';
export type { UnityOverview } from './unity/unity.def.js';
export type { AgentRow, AgentsList } from './agents/agents.def.js';
export type { AccountRow, AccountsList, AgentAccounts } from './accounts/accounts.def.js';
export type { AppRow, AppsList, CustomAppRow } from './apps/apps.def.js';
export type { FolderEntry, FolderListing } from './files/files.def.js';
export type { LogFileRow, LogFiles, LogTail } from './logs/logs.def.js';
export type { AuditList, AuditRow, AuditSession } from './audit/audit.def.js';
export type { ProjectRow, ProjectsList } from './projects/projects.def.js';
export type { SandboxStatus } from './sandbox/sandbox.def.js';
export type { SessionRow, SessionsList } from './sessions/sessions.def.js';
export type { SettingRow, SettingsList } from './settings/settings.def.js';
export type { VpnStatus } from './vpn/vpn.def.js';
export type { GithubStatus } from './github/github.def.js';
export type { ServiceRow, ServicesList } from './accounts/services.def.js';
export type { AccessStatus } from './access/access.def.js';
export type { WebUsers } from './access/users.def.js';

export const OPERATIONS = [
  gitStage,
  gitUnstage,
  gitStageHunk,
  gitCommitChanges,
  gitPush,
  gitIdentityAdd,
  gitIdentityRemove,
  gitIdentityUse,
  cleanEngine,
  showWindow,
  hideWindow,
  stopSandbox,
  cleanUpSandbox,
  vmDumps,
  restartSessions,
  startShell,
  closeSession,
  startAgent,
  addAgent,
  makeDefaultAgent,
  removeAgent,
  agentsEnvSet,
  claudeSettingsSet,
  claudeSettingsUnset,
  claudeSettingsEdit,
  claudeRuleAllow,
  claudeRuleAsk,
  claudeRuleDeny,
  setSetting,
  resetSetting,
  exportConfig,
  importConfig,
  applyRecommendations,
  resetToDefaults,
  saveAccount,
  useAccount,
  defaultAccount,
  renameAccount,
  removeAccount,
  toggleApp,
  setCustomApps,
  requestApp,
  chooseProjects,
  addProject,
  removeProject,
  includeProject,
  excludeProject,
  allProjects,
  projectRoots,
  checkHealth,
  repairHealth,
  enableSandbox,
  cleanData,
  pruneStorage,
  runUpdate,
  migrateSettings,
  moveStorage,
  useStorage,
  changeDataFolder,
  containedOn,
  containedOff,
  buildDiskReset,
  startWeb,
  openWeb,
  stopWeb,
  vpnLogin,
  vpnLogout,
  agentCommandsOn,
  agentCommandsOff,
  githubLogin,
  githubLogout,
  serviceImport,
  serviceLogin,
  serviceLogout,
  allowDevice,
  revokeAccess,
  revokeAllAccess,
  lanOn,
  lanOff,
  addWebUser,
  setWebPassword,
  signOutWebUser,
  removeWebUser,
  registerEngineFolder,
  forgetEngineFolder,
  openEpicLauncher,
  clearUnrealCache,
  openUnityHub,
  unitySignIn,
  addEditorBridge,
  removeEditorBridge,
] as const;
export const QUERIES = [
  gitState,
  gitStatus,
  gitLog,
  gitCommit,
  gitDiff,
  gitFile,
  gitBlame,
  gitTree,
  gitMessage,
  gitIdentities,
  sandboxStatus,
  listSessions,
  listAgents,
  agentEnv,
  claudeSettings,
  claudeSettingsGet,
  listSettings,
  listRecommendations,
  getSetting,
  browseFolder,
  listAccounts,
  listApps,
  listProjects,
  lastHealth,
  showData,
  showStorage,
  containedStatus,
  buildDiskStatus,
  listLogs,
  tailLog,
  listAudit,
  updatesStatus,
  updatesVersions,
  engineStatus,
  checkEngine,
  engineLeftovers,
  webStatus,
  vpnStatus,
  agentCommandsStatus,
  githubStatus,
  listServices,
  accessStatus,
  listWebUsers,
  unrealOverview,
  unityOverview,
] as const;
export const VIEWS = [
  sandboxView,
  sessionsView,
  agentsView,
  agentEnvView,
  claudeSettingsView,
  settingsView,
  accountsView,
  appsView,
  projectsView,
  healthView,
  dataView,
  storageView,
  buildDiskView,
  logsView,
  auditView,
  updatesView,
  versionsView,
  engineView,
  webView,
  vpnView,
  githubView,
  accessView,
  unrealView,
  unityView,
] as const;

export type Operation = (typeof OPERATIONS)[number];
export type Query = (typeof QUERIES)[number];
export type View = (typeof VIEWS)[number];
export type OperationId = Operation['id'];
export type QueryId = Query['id'];
export type ViewId = View['id'];
export type OperationById<Id extends OperationId> = Extract<Operation, { id: Id }>;
export type QueryById<Id extends QueryId> = Extract<Query, { id: Id }>;
export type ViewById<Id extends ViewId> = Extract<View, { id: Id }>;

export const DEFINITIONS: readonly AnyDefinition[] = [...OPERATIONS, ...QUERIES];

export function definitionById(id: string): AnyDefinition | undefined {
  return DEFINITIONS.find((d) => d.id === id);
}

export function operationById(id: string): OperationDef | undefined {
  return OPERATIONS.find((d) => d.id === id);
}

export function queryById(id: string): QueryDef | undefined {
  return QUERIES.find((d) => d.id === id);
}

export function viewById(id: string): AnyView | undefined {
  return VIEWS.find((v) => v.id === id);
}

/** What a view id may look like in an address (/v/<id>): letters and digits, a letter first (agentEnv). */
export const VIEW_ID_PATTERN = '[a-zA-Z][a-zA-Z0-9-]{0,40}';

/**
 * May this caller open the page: every query it reads is open to the caller's role. A device sees only the pages it
 * can read, on every surface (the web hides the rest instead of showing a refusal).
 */
export function mayOpenView(view: AnyView, caller: Caller): boolean {
  return Object.values(view.queries).every((q) => allows(caller, accessNeeded(q, {})));
}

/** The navigation as this caller may use it: pages it cannot read are dropped, and entries left empty with them. */
export function navFor(nav: readonly NavSection[], caller: Caller): NavSection[] {
  const owner = caller.kind === 'owner';
  const kept: NavSection[] = [];
  for (const section of nav) {
    if (section.tabs) {
      const tabs = navFor(section.tabs, caller);
      if (!tabs.length) continue;
      kept.push({ ...section, view: tabs[0].view, tabs });
      continue;
    }
    const view = section.view ? viewById(section.view) : undefined;
    if (section.view && (!view || !mayOpenView(view, caller))) continue;
    if (!section.view && !owner) continue;
    kept.push(section);
  }
  return kept;
}

/** One entry of the web UI's navigation (a place in the sidebar), or one tab inside an entry. */
export interface NavSection {
  readonly label: string;
  /** The view this entry opens (the first tab's view for an entry with tabs). */
  readonly view?: ViewId;
  /** A line is drawn above this entry in the sidebar. */
  readonly separated?: boolean;
  /** Where the area is today when it has no view yet. */
  readonly elsewhere?: string;
  /** Views of this place, shown as tabs above its page; each has its own address (/v/health). */
  readonly tabs?: readonly NavSection[];
  /** Views shown as more categories inside this entry's page (Settings: VPN, GitHub), not as entries of their own. */
  readonly embeds?: readonly { readonly label: string; readonly view: ViewId }[];
}

/** Every entry of the navigation, tabs included, in order. */
export function navSections(nav: readonly NavSection[]): NavSection[] {
  return nav.flatMap((n) => [n, ...navSections(n.tabs ?? [])]);
}

/** Every view the web's navigation opens. */
export function navViews(nav: readonly NavSection[]): ViewId[] {
  const views = navSections(nav).flatMap((n) => [...(n.view ? [n.view] : []), ...(n.embeds ?? []).map((e) => e.view)]);
  return [...new Set(views)];
}

/** The entry of the sidebar a view belongs to: its own, or the one whose tabs hold it. */
export function navEntryOf(nav: readonly NavSection[], view: string): NavSection | undefined {
  return (
    nav.find((n) => n.view === view || n.tabs?.some((t) => t.view === view)) ??
    nav.find((n) => n.embeds?.some((e) => e.view === view))
  );
}

/** The entry whose page shows this view as one of its categories (VPN: Settings), if any. */
export function embeddingOf(nav: readonly NavSection[], view: string): NavSection | undefined {
  return navSections(nav).find((n) => n.embeds?.some((e) => e.view === view));
}

/**
 * The web's eight places; the first is the one the app opens on. An entry with `tabs` opens its first tab; the tabs are
 * views with addresses of their own.
 */
export const NAV: readonly NavSection[] = [
  { label: 'Overview', view: 'sandbox' },
  { label: 'Sessions', view: 'sessions' },
  { label: 'Projects', view: 'projects' },
  {
    label: 'Agents',
    tabs: [
      { label: 'Agents', view: 'agents' },
      { label: 'Environment', view: 'agentEnv' },
      { label: 'Sign-ins', view: 'accounts' },
      { label: 'Claude settings', view: 'claudeSettings' },
    ],
  },
  {
    label: 'Apps',
    tabs: [
      { label: 'Apps', view: 'apps' },
      { label: 'Unreal Engine', view: 'unreal' },
      { label: 'Unity', view: 'unity' },
    ],
  },
  { label: 'Activity', view: 'audit' },
  {
    label: 'Settings',
    view: 'settings',
    separated: true,
    embeds: [
      { label: 'VPN', view: 'vpn' },
      { label: 'GitHub', view: 'github' },
      { label: 'Remote access', view: 'access' },
    ],
  },
  {
    label: 'System',
    tabs: [
      { label: 'Health', view: 'health' },
      { label: 'Updates', view: 'updates', embeds: [{ label: 'Versions', view: 'versions' }] },
      { label: 'Storage', view: 'storage' },
      { label: 'Build disk', view: 'buildDisk' },
      { label: 'Data', view: 'data' },
      { label: 'Logs', view: 'logs' },
      { label: 'Engine', view: 'engine' },
    ],
  },
];
