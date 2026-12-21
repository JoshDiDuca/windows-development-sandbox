export { type InstallScope, InstallLayout, compareVersions, VERSION_PATTERN, NODE_PATTERN } from './layout.js';
export { shimText, rescueShimText, readBins, writeShims, removeStaleShims, REMOVED_COMMANDS } from './shims.js';
export { rescueGeneration, installRescue, hasRescue, type RescueResult } from './rescue.js';
export { InstallRecordFile, InstallRecordSchema, type InstallRecord } from './install-record.js';
export { UpdateTask } from './scheduled-task.js';
export {
  machineInstall,
  userInstall,
  managedInstalls,
  describeCopy,
  hiddenInstallLine,
  takeHiddenInstallNotice,
} from './copies.js';
export {
  saveSettingsSnapshot,
  probeSettings,
  withoutKeys,
  refusedKeys,
  findOwnSnapshot,
  settingsProblem,
  applySettingsOffer,
  restoreAsideSettings,
  markRestorePending,
  completePendingRestores,
  isInside,
  snapshotsDir,
  readManifest,
  type ProbeResult,
  type SettingsProblem,
} from './settings-snapshot.js';
