// Perplexity desktop app: its sign-in is a few Credential Manager entries (the app's sidecar reads them when it
// starts). apply() writes the handed-over entries with CredVault.exe BEFORE the app's first start (the boot applies
// sign-ins before any app shortcut exists), plus its account display file into the app's data folder. While the sandbox
// runs, refresh() reads the app's own entries back: a renewed sign-in (or one made here) is kept in memory, and the
// daemon's watch hands it to the PC as for every other kind. Only the allow-listed entries are ever written or read
// (CredVault.cs checks the same list). No runtime imports at load: the self-test loads this file.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  isSessionTarget,
  MAX_ACCOUNTS_FILE_BYTES,
  perplexityAppVaultSummary,
  perplexityTargetAllowed,
  PerplexityAppVaultSchema,
  type PerplexityAppPayload,
  type PerplexityAppVault,
} from '../../../shared/accounts/index.js';
import { readBoundedFile } from '../../../shared/io/bounded.js';
import { perplexityAppProfileDir } from '../../browser/perplexity-app.js';
import type { GuestAdapter } from '../adapter.js';

type VaultEntries = PerplexityAppVault['vault'];

/** How the entries reach Credential Manager (a test replaces it: no live CredWrite in the self-test). */
export interface CredVaultRunner {
  write(entries: VaultEntries): Promise<void>;
  /** Whether the app has been opened (it made its profile); default: its profile has a Local State file. */
  appOpened?(): boolean;
  /** The app's own entries now (possibly none). */
  read(): Promise<VaultEntries>;
}

const OUTPUT_LIMIT = 256 * 1024;

/** Runs CredVault.exe: secrets go by standard input and output only. */
function runCredVault(verb: 'write' | 'read', input: string): Promise<string> {
  return import('../../runtime/csc.js')
    .then((csc) => csc.ensureCompiledAsync('credvault'))
    .then(
      (exe) =>
        new Promise<string>((resolve, reject) => {
          const child = spawn(exe, [verb], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
          let out = '';
          let err = '';
          child.stdout.setEncoding('utf8').on('data', (c: string) => {
            if (out.length < OUTPUT_LIMIT) out += c;
          });
          child.stderr.setEncoding('utf8').on('data', (c: string) => {
            if (err.length < 400) err += c;
          });
          child.once('error', reject);
          child.once('close', (code) =>
            code === 0 ? resolve(out) : reject(new Error('CredVault ' + verb + ' failed: ' + err.trim())),
          );
          child.stdin.end(input);
        }),
    );
}

const realRunner: CredVaultRunner = {
  async write(entries) {
    await runCredVault('write', entries.map((e) => [e.target, e.user, e.blob].join('\t')).join('\n') + '\n');
  },
  async read() {
    const parsed = PerplexityAppVaultSchema.safeParse({ vault: JSON.parse(await runCredVault('read', '')).entries });
    return parsed.success ? parsed.data.vault : [];
  },
};

let runner: CredVaultRunner = realRunner;
/** Test seam: another way to reach Credential Manager (null: the real one). */
export function setCredVaultRunner(r: CredVaultRunner | null): void {
  runner = r ?? realRunner;
}

/** The sign-in last seen in this process (the daemon's watch). */
let held: PerplexityAppVault | null = null;

/** Where the app's account display file goes. */
function accountsFilePath(profile: string): string {
  return path.join(profile, 'auth-accounts.json');
}

/** Whether two entry lists hold the same targets and blobs (write times differ after a write). */
function sameEntries(a: VaultEntries, b: VaultEntries): boolean {
  if (a.length !== b.length) return false;
  const key = (e: VaultEntries[number]): string => e.target + '\n' + e.blob;
  const mine = new Set(a.map(key));
  return b.every((e) => mine.has(key(e)));
}

/** The app's auth-accounts.json now, when it is a plain bounded JSON file. */
function readAccountsFile(profile: string): string | undefined {
  const bytes = readBoundedFile(accountsFilePath(profile), MAX_ACCOUNTS_FILE_BYTES);
  if (!bytes) return undefined;
  const text = bytes.toString('utf8');
  try {
    JSON.parse(text);
  } catch {
    return undefined; // Not JSON: not kept.
  }
  return text;
}

export const perplexityAppAdapter: GuestAdapter<'perplexityapp'> = {
  kind: 'perplexityapp',
  async apply(p: PerplexityAppPayload) {
    if (!('vault' in p)) return { summary: 'Perplexity app: the old saved sign-in is not used by this app version' };
    await runner.write(p.vault);
    if (p.accountsFile !== undefined) {
      const file = accountsFilePath(perplexityAppProfileDir());
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, p.accountsFile, { encoding: 'utf8', mode: 0o600 });
    }
    held = p;
    return {
      summary:
        'Perplexity app: your sign-in (' + perplexityAppVaultSummary(p.vault.length) + ') is ready; open the app',
    };
  },
  async refresh() {
    // The app has not been opened yet (it has not made its profile): nothing to read, and no process to start.
    const opened =
      runner.appOpened ?? ((): boolean => fs.existsSync(path.join(perplexityAppProfileDir(), 'Local State')));
    if (!opened()) return;
    const now = (await runner.read()).filter((e) => perplexityTargetAllowed(e.target));
    if (!now.some((e) => isSessionTarget(e.target))) return; // Signed out here: the last sign-in seen stands.
    if (held && sameEntries(held.vault, now)) return;
    held = { vault: now, accountsFile: readAccountsFile(perplexityAppProfileDir()) ?? held?.accountsFile };
  },
  current() {
    return held;
  },
  checkMs: 60_000,
};
