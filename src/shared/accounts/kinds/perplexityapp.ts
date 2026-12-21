// The Perplexity desktop app's sign-in: a few Windows Credential Manager entries (the app's Rust sidecar keeps its
// tokens there through the keyring crate, target "<key>.<service>") plus an optional account display file. Pure and
// web-safe. The allow-list below is the ONLY thing that may cross: never another credential, never the Local Mode key
// (service ai.perplexity.desktop). The C# copies (HostTools PerplexityVault.cs, CredVault.cs) carry the same lists; the
// self-test compares them.
import type { Payload } from '../payloads.js';

export type PerplexityAppPayload = Payload<'perplexityapp'>;

/** The keyring "service" the app's sign-in entries end with (target = "<key>.perplexity-windows"). */
export const PERPLEXITY_APP_SERVICE = 'perplexity-windows';
/** The keys the app keeps its sign-in under, apart from one per account. */
export const PERPLEXITY_APP_FIXED_KEYS: readonly string[] = ['auth/session', 'auth/accounts', 'device/identity'];
/** The key of one account: auth/account/<uuid>. */
export const PERPLEXITY_APP_ACCOUNT_PREFIX = 'auth/account/';
/** A uuid: 8-4-4-4-12 hex. */
export const PERPLEXITY_UUID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
/** The largest blob Credential Manager holds (CRED_MAX_CREDENTIAL_BLOB_SIZE). */
export const MAX_VAULT_BLOB_BYTES = 2560;
/** At most this many entries are kept (the three fixed ones and a few accounts). */
export const MAX_VAULT_ENTRIES = 32;
/** The largest auth-accounts.json that travels. */
export const MAX_ACCOUNTS_FILE_BYTES = 64 * 1024;

/** Whether a Credential Manager target is one of the Perplexity app's sign-in entries. */
export function perplexityTargetAllowed(target: string): boolean {
  const suffix = '.' + PERPLEXITY_APP_SERVICE;
  if (target.length > 256 || !target.endsWith(suffix)) return false;
  const key = target.slice(0, target.length - suffix.length);
  if (PERPLEXITY_APP_FIXED_KEYS.includes(key)) return true;
  return (
    key.startsWith(PERPLEXITY_APP_ACCOUNT_PREFIX) &&
    PERPLEXITY_UUID.test(key.slice(PERPLEXITY_APP_ACCOUNT_PREFIX.length))
  );
}

/** The decoded size of a base64 text, without decoding it. */
export function base64Bytes(text: string): number {
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  return Math.floor((text.length * 3) / 4) - padding;
}

/** Whether a target is the session entry (the PC app is signed in when it exists). */
export function isSessionTarget(target: string): boolean {
  return target === 'auth/session.' + PERPLEXITY_APP_SERVICE;
}

/** The status line of a vault sign-in: a count, never a target or a value. */
export function perplexityAppVaultSummary(entries: number): string {
  return entries + ' Credential Manager ' + (entries === 1 ? 'entry' : 'entries');
}

/** The status line of a saved app sign-in (the old cookie shape counts cookies). */
export function perplexityAppSummary(p: PerplexityAppPayload): string {
  return 'vault' in p
    ? perplexityAppVaultSummary(p.vault.length)
    : p.cookies.length + ' old sign-in cookies (not used)';
}
