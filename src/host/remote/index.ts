// Remote access to the web UI: web users of this PC and devices on the local network
// (docs/design/remote-access.md).
export {
  AccessStore,
  CODE_LIFETIME_MS,
  CODE_MAX_WRONG,
  EMPTY_ACCESS,
  MAX_SESSIONS,
  MAX_SESSIONS_PER_USER,
  newCode,
  normalizeCode,
  parseCredential,
  secretHash,
  showCode,
  type AccessData,
  type Device,
  type PendingCode,
  type RedeemResult,
  type UserSession,
  type WindowsGrant,
} from './access-store.js';
export { CERT_DAYS, fingerprintOf, makeCertificate, type MadeCertificate } from './cert.js';
export {
  addRuleRequest,
  applyFirewall,
  checkFirewall,
  FIREWALL_RULE_NAME,
  networkProblem,
  networkProfile,
  removeRuleRequest,
  spawnRunner,
  type FirewallOutcome,
  type FirewallRequest,
  type NetworkProfile,
  type Runner,
  type ScriptRun,
} from './firewall.js';
export {
  credentialCookie,
  DEVICE_COOKIE,
  deviceName,
  MAX_WRONG_PER_ADDRESS,
  RemoteGate,
  USER_COOKIE,
  USER_COOKIE_GONE,
  type GateOptions,
  type LanState,
  type RemoteAuditEntry,
  type RouteIO,
} from './gate.js';
export {
  chooseLanAddress,
  isLoopbackIPv4,
  isPrivateIPv4,
  lanPeerProblem,
  lanUrl,
  plainIPv4,
  privateAddresses,
  type Interfaces,
  type LanAddress,
} from './lan.js';
export { TlsStore, type TlsMaterial } from './tls-store.js';
export {
  dummyHash,
  hashPassword,
  PasswordHashSchema,
  SCRYPT_COST,
  verifyPassword,
  type PasswordHash,
} from './password.js';
export {
  MAX_SIGN_INS_PER_ACCOUNT_MINUTE,
  MAX_SIGN_INS_PER_MINUTE,
  MAX_WRONG_PER_NAME,
  SignInLimits,
  WRONG_WINDOW_MS,
  type Blocked,
} from './sign-in-limits.js';
export { UserStore, WebUserSchema, type UserStoreOptions, type WebUser } from './users-store.js';
export {
  HostToolsHelper,
  parseHelperLine,
  type Connection,
  accountOf,
  type PeerAnswer,
  type WindowsAccount,
  type WindowsHelper,
} from './windows-helper.js';
