// Every feature's implementation, by id (Node side; features/defs.ts is the pure half the browser uses). Surfaces run
// definitions only through here, so input and output are checked the same way everywhere.
import { reloadSettings, type AppContext } from './context.js';
import { fail } from '../core/util/errors.js';
import {
  claudeRuleAllowRun,
  claudeRuleAskRun,
  claudeRuleDenyRun,
  claudeSettingsEditRun,
  claudeSettingsGetRun,
  claudeSettingsRun,
  claudeSettingsSetRun,
  claudeSettingsUnsetRun,
} from './features/claude/claude.run.js';
import {
  accessNeeded,
  allows,
  invoke,
  OWNER,
  refusalText,
  type Caller,
  NO_QUESTIONS,
  onSurface,
  type AnyDefinition,
  type Implementation,
  type OperationIO,
  type OutputOf,
  type QueryDef,
  type RpcHost,
} from './kernel/index.js';
import {
  addAgentRun,
  agentEnvRun,
  agentsEnvSetRun,
  listAgentsRun,
  makeDefaultAgentRun,
  removeAgentRun,
  startAgentRun,
} from './features/agents/index.js';
import {
  defaultAccountRun,
  listAccountsRun,
  removeAccountRun,
  renameAccountRun,
  saveAccountRun,
  useAccountRun,
  listServicesRun,
  serviceImportRun,
  serviceLoginRun,
  serviceLogoutRun,
} from './features/accounts/index.js';
import { listAppsRun, requestAppRun, setCustomAppsRun, toggleAppRun } from './features/apps/index.js';
import { browseFolderRun } from './features/files/index.js';
import { cleanDataRun, pruneStorageRun, showDataRun } from './features/data/index.js';
import {
  changeDataFolderRun,
  containedOffRun,
  containedOnRun,
  containedStatusRun,
  buildDiskStatusRun,
  buildDiskResetRun,
  moveStorageRun,
  showStorageRun,
  useStorageRun,
} from './features/storage/index.js';
import {
  addProjectRun,
  allProjectsRun,
  chooseProjectsRun,
  excludeProjectRun,
  includeProjectRun,
  listProjectsRun,
  projectRootsRun,
  removeProjectRun,
} from './features/projects/index.js';
import { checkHealthRun, enableSandboxRun, lastHealthRun, repairHealthRun } from './features/health/index.js';
import {
  cleanUpSandboxRun,
  hideWindowRun,
  sandboxStatusRun,
  showWindowRun,
  stopSandboxRun,
  vmDumpsRun,
} from './features/sandbox/index.js';
import { listLogsRun, tailLogRun } from './features/logs/index.js';
import { listAuditRun } from './features/audit/index.js';
import { closeSessionRun, listSessionsRun, restartSessionsRun, startShellRun } from './features/sessions/index.js';
import {
  exportConfigRun,
  getSettingRun,
  importConfigRun,
  applyRecommendationsRun,
  listRecommendationsRun,
  listSettingsRun,
  resetToDefaultsRun,
  resetSettingRun,
  setSettingRun,
} from './features/settings/index.js';
import { migrateSettingsRun, runUpdateRun, updatesStatusRun, updatesVersionsRun } from './features/updates/index.js';
import { checkEngineRun, cleanEngineRun, engineLeftoversRun, engineStatusRun } from './features/engine/index.js';
import { openWebRun, startWebRun, stopWebRun, webStatusRun } from './features/web/index.js';
import { agentCommandsOffRun, agentCommandsOnRun, agentCommandsStatusRun } from './features/agent-commands/index.js';
import { vpnLoginRun, vpnLogoutRun, vpnStatusRun } from './features/vpn/index.js';
import {
  gitStateRun,
  gitStatusRun,
  gitLogRun,
  gitCommitRun,
  gitDiffRun,
  gitFileRun,
  gitBlameRun,
  gitTreeRun,
  gitMessageRun,
  gitIdentitiesRun,
  gitStageRun,
  gitUnstageRun,
  gitStageHunkRun,
  gitCommitChangesRun,
  gitPushRun,
  gitIdentityAddRun,
  gitIdentityRemoveRun,
  gitIdentityUseRun,
} from './features/git/index.js';
import { githubLoginRun, githubLogoutRun, githubStatusRun } from './features/github/index.js';
import {
  accessStatusRun,
  allowDeviceRun,
  lanOffRun,
  lanOnRun,
  revokeAccessRun,
  revokeAllAccessRun,
  addWebUserRun,
  listWebUsersRun,
  removeWebUserRun,
  setWebPasswordRun,
  signOutWebUserRun,
} from './features/access/index.js';
import {
  forgetEngineFolderRun,
  openEpicLauncherRun,
  clearUnrealCacheRun,
  registerEngineFolderRun,
  unrealOverviewRun,
} from './features/unreal/index.js';
import {
  addBridgeRun,
  openUnityHubRun,
  removeBridgeRun,
  unityOverviewRun,
  unitySignInRun,
} from './features/unity/index.js';

export const IMPLEMENTATIONS: readonly Implementation<AnyDefinition, AppContext>[] = [
  sandboxStatusRun,
  showWindowRun,
  hideWindowRun,
  stopSandboxRun,
  cleanUpSandboxRun,
  vmDumpsRun,
  listSessionsRun,
  restartSessionsRun,
  startShellRun,
  closeSessionRun,
  startAgentRun,
  addAgentRun,
  makeDefaultAgentRun,
  removeAgentRun,
  listAgentsRun,
  agentEnvRun,
  agentsEnvSetRun,
  claudeSettingsRun,
  claudeSettingsGetRun,
  claudeSettingsSetRun,
  claudeSettingsUnsetRun,
  claudeSettingsEditRun,
  claudeRuleAllowRun,
  claudeRuleAskRun,
  claudeRuleDenyRun,
  listSettingsRun,
  getSettingRun,
  setSettingRun,
  resetSettingRun,
  exportConfigRun,
  importConfigRun,
  listRecommendationsRun,
  applyRecommendationsRun,
  resetToDefaultsRun,
  browseFolderRun,
  listAccountsRun,
  saveAccountRun,
  useAccountRun,
  defaultAccountRun,
  renameAccountRun,
  removeAccountRun,
  listAppsRun,
  toggleAppRun,
  setCustomAppsRun,
  requestAppRun,
  listProjectsRun,
  chooseProjectsRun,
  addProjectRun,
  removeProjectRun,
  includeProjectRun,
  excludeProjectRun,
  allProjectsRun,
  projectRootsRun,
  lastHealthRun,
  checkHealthRun,
  repairHealthRun,
  enableSandboxRun,
  showDataRun,
  cleanDataRun,
  pruneStorageRun,
  showStorageRun,
  moveStorageRun,
  useStorageRun,
  changeDataFolderRun,
  containedStatusRun,
  containedOnRun,
  containedOffRun,
  buildDiskStatusRun,
  buildDiskResetRun,
  listLogsRun,
  tailLogRun,
  listAuditRun,
  runUpdateRun,
  migrateSettingsRun,
  updatesStatusRun,
  updatesVersionsRun,
  engineStatusRun,
  checkEngineRun,
  engineLeftoversRun,
  cleanEngineRun,
  startWebRun,
  openWebRun,
  stopWebRun,
  vpnStatusRun,
  vpnLoginRun,
  vpnLogoutRun,
  agentCommandsStatusRun,
  agentCommandsOnRun,
  agentCommandsOffRun,
  gitStateRun,
  gitStatusRun,
  gitLogRun,
  gitCommitRun,
  gitDiffRun,
  gitFileRun,
  gitBlameRun,
  gitTreeRun,
  gitMessageRun,
  gitIdentitiesRun,
  gitStageRun,
  gitUnstageRun,
  gitStageHunkRun,
  gitCommitChangesRun,
  gitPushRun,
  gitIdentityAddRun,
  gitIdentityRemoveRun,
  gitIdentityUseRun,
  githubStatusRun,
  githubLoginRun,
  githubLogoutRun,
  listServicesRun,
  serviceImportRun,
  serviceLoginRun,
  serviceLogoutRun,
  webStatusRun,
  accessStatusRun,
  allowDeviceRun,
  revokeAccessRun,
  revokeAllAccessRun,
  lanOnRun,
  lanOffRun,
  listWebUsersRun,
  addWebUserRun,
  setWebPasswordRun,
  signOutWebUserRun,
  removeWebUserRun,
  unrealOverviewRun,
  registerEngineFolderRun,
  forgetEngineFolderRun,
  openEpicLauncherRun,
  clearUnrealCacheRun,
  unityOverviewRun,
  openUnityHubRun,
  unitySignInRun,
  addBridgeRun,
  removeBridgeRun,
];

export function implementationOf(id: string): Implementation<AnyDefinition, AppContext> | undefined {
  return IMPLEMENTATIONS.find((i) => i.def.id === id);
}

/** Runs a definition by id: input checked before, output checked after. */
export function runDefinition(id: string, ctx: AppContext, input: unknown, io: OperationIO): Promise<unknown> {
  const impl = implementationOf(id);
  if (!impl) throw new Error('No implementation for ' + id);
  return invokeAndRefresh(impl, ctx, input, io);
}

/** invoke(), then reads the settings again after an operation: the next read of any page sees what it saved. */
async function invokeAndRefresh(
  impl: Implementation<AnyDefinition, AppContext>,
  ctx: AppContext,
  input: unknown,
  io: OperationIO,
): Promise<unknown> {
  try {
    return await invoke(impl, ctx, input, io);
  } finally {
    if (impl.def.kind === 'operation') reloadSettings(ctx);
  }
}

/** Reads a query in-process (the menu): typed output, and no questions. */
export async function readQuery<D extends QueryDef>(
  def: D,
  ctx: AppContext,
  input: unknown = {},
): Promise<OutputOf<D>> {
  return (await runDefinition(def.id, ctx, input, NO_QUESTIONS)) as OutputOf<D>;
}

/**
 * What the web server may run: the registered definitions whose surfaces include the web, each refused to a caller
 * whose role does not reach what it needs (docs/design/remote-access.md).
 */
export function createRpcHost(ctx: AppContext): RpcHost {
  const allowed = (id: string): Implementation<AnyDefinition, AppContext> | undefined => {
    const impl = implementationOf(id);
    return impl && onSurface(impl.def, 'web') ? impl : undefined;
  };
  return {
    kind: (id) => allowed(id)?.def.kind,
    liveMs: (id) => {
      const def = allowed(id)?.def;
      return def?.kind === 'query' ? def.live?.everyMs : undefined;
    },
    need: (id, input) => {
      const impl = allowed(id);
      return impl ? accessNeeded(impl.def, input) : undefined;
    },
    run: async (id, input, io, caller: Caller = OWNER) => {
      const impl = allowed(id);
      if (!impl) throw new Error('Not allowed on the web: ' + id);
      const need = accessNeeded(impl.def, input);
      if (!allows(caller, need)) fail(refusalText(caller, need));
      return invokeAndRefresh(impl, ctx, input, io);
    },
  };
}
