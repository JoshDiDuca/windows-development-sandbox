// Perplexity desktop app: its sign-in lives in this Windows user's Credential Manager (its Rust sidecar keeps the
// tokens there through the keyring crate), plus auth-accounts.json in the app data folder. With
// accounts.perplexityapp.fromPc on, a launch copies ONLY the app's own entries (HostTools perplexity-vault: read-only,
// a fixed allow-list, bounded size and count) and that one account file (a bounded, plain JSON file) into the sealed
// store. Nothing is ever written back to this PC's Credential Manager or to the app's folder. Never other credentials,
// the Chromium profile (cookies, history), or the Local Mode key.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import {
  base64Bytes,
  MAX_VAULT_BLOB_BYTES,
  isSessionTarget,
  MAX_ACCOUNTS_FILE_BYTES,
  MAX_VAULT_ENTRIES,
  perplexityAppSummary,
  PerplexityAppVaultSchema,
  perplexityTargetAllowed,
  type PerplexityAppVault,
} from '../../../shared/accounts/index.js';
import { PERPLEXITY_DESKTOP_FAMILY } from '../../../shared/apps/index.js';
import { readBoundedFile } from '../../../shared/io/index.js';
import { hostToolsExe } from '../../native.js';
import { refuseInSelfTest } from '../../test-guard.js';
import type { HostSource, PcEnv } from '../source.js';

/** The most the vault tool may print (32 entries of 2560 bytes in base64, with room). */
const MAX_OUTPUT_BYTES = 256 * 1024;

const ToolOutputSchema = z.object({ entries: z.array(z.unknown()).max(MAX_VAULT_ENTRIES * 4) });

/**
 * The tool's output as a sign-in: only allow-listed entries, sorted by target; null when the PC app is signed out (no
 * session entry) or the output is not what it should be. `accountsText` is auth-accounts.json, kept when it is JSON.
 */
export function vaultFromToolOutput(text: string, accountsText: string | null): PerplexityAppVault | null {
  if (text.length > MAX_OUTPUT_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null; // Not JSON: nothing to take.
  }
  const out = ToolOutputSchema.safeParse(raw);
  if (!out.success) return null;
  // An entry over the size limit is skipped alone (it cannot fail the whole copy).
  const entries = out.data.entries.filter(
    (e) =>
      typeof (e as { blob?: unknown }).blob === 'string' &&
      base64Bytes((e as { blob: string }).blob) <= MAX_VAULT_BLOB_BYTES &&
      typeof e === 'object' &&
      e !== null &&
      perplexityTargetAllowed(String((e as { target?: unknown }).target)),
  );
  entries.sort((a, b) =>
    String((a as { target: string }).target).localeCompare(String((b as { target: string }).target)),
  );
  const parsed = PerplexityAppVaultSchema.safeParse({
    vault: entries,
    ...(accountsText !== null ? { accountsFile: accountsText } : {}),
  });
  if (!parsed.success) return null;
  return parsed.data.vault.some((e) => isSessionTarget(e.target)) ? parsed.data : null;
}

/** The app's auth-accounts.json on this PC, or null when the PC folder is unknown. */
export function pcAccountsFile(pc: PcEnv): string | null {
  if (!pc.localAppData) return null;
  return path.win32.join(
    pc.localAppData,
    'Packages',
    PERPLEXITY_DESKTOP_FAMILY,
    'LocalCache',
    'Roaming',
    'Perplexity',
    'auth-accounts.json',
  );
}

/** auth-accounts.json of the app's data folder: bounded, no link, and valid JSON; else null. */
function readAccountsFile(pc: PcEnv): string | null {
  const file = pcAccountsFile(pc);
  if (!file) return null;
  const bytes = readBoundedFile(file, MAX_ACCOUNTS_FILE_BYTES);
  if (!bytes) return null;
  const text = bytes.toString('utf8');
  try {
    JSON.parse(text);
  } catch {
    return null; // Not JSON: left out.
  }
  return text;
}

/** Runs HostTools perplexity-vault; its stdout, or null (no tool, it failed, it timed out). */
function runVaultTool(pc: PcEnv): string | null {
  if (pc.readVault) return pc.readVault();
  if (!pc.storageRoot) return null;
  refuseInSelfTest("read this PC's Credential Manager");
  const tools = hostToolsExe(pc.storageRoot);
  if (!tools) return null;
  const r = spawnSync(tools, ['perplexity-vault'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    maxBuffer: MAX_OUTPUT_BYTES,
  });
  return r.status === 0 ? String(r.stdout ?? '') : null;
}

export const perplexityAppSource: HostSource<'perplexityapp'> = {
  fromPc(pc: PcEnv) {
    const out = runVaultTool(pc);
    return out === null ? null : vaultFromToolOutput(out, readAccountsFile(pc));
  },
  /** Reads no token and starts no process: only whether the app's account file exists (the app is signed in). */
  async presentOnPc(pc: PcEnv): Promise<boolean> {
    const file = pcAccountsFile(pc);
    if (!file) return false;
    try {
      return (await fs.promises.stat(file)).isFile();
    } catch {
      return false; // No such file: the app is not signed in here.
    }
  },
  summary: (p) => perplexityAppSummary(p),
};
