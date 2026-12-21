// Built-in defaults and loading the user config (~/.agent-sandbox/config.json). Shapes live in schema.ts.
export { DEFAULTS } from './defaults.js';
export { RETIRED_SETTINGS, dropRetired, retiredIn } from './retired.js';
export {
  userDir,
  userConfigPath,
  machineRoot,
  machineConfigPath,
  mergeConfig,
  validateConfig,
  validateConfigLenient,
  setNewerVersionCheck,
  withoutUnknownKeys,
  loadConfig,
  assertNoGuestOverlap,
} from './loader.js';
