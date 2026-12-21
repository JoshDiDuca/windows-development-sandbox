// The owner's own git identity and signing setup, read from the PC's global (then system) git config through the
// hardened runner, never from a repo. Cached for a minute.
import type { GitRunner } from './runner.js';
import { clean } from './parse.js';

export interface PcIdentity {
  name: string;
  email: string;
}

export interface SigningSetup {
  on: boolean;
  format: 'openpgp' | 'ssh' | 'x509' | null;
  key: string | null;
}

const TTL_MS = 60_000;

export class PcGit {
  private cache = new Map<string, { at: number; value: string | null }>();

  constructor(private readonly runner: GitRunner) {}

  private async get(key: string): Promise<string | null> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
    let value: string | null = null;
    for (const scope of ['--global', '--system']) {
      const r = await this.runner.run(['config', scope, '--get', key], { env: 'pc', okCodes: [1], timeoutMs: 5000 });
      const text = r.code === 0 ? clean(r.stdout.toString('utf8').trim(), 200) : '';
      if (text) {
        value = text;
        break;
      }
    }
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  forget(): void {
    this.cache.clear();
  }

  async identity(): Promise<PcIdentity | null> {
    const [name, email] = await Promise.all([this.get('user.name'), this.get('user.email')]);
    return name && email ? { name, email } : null;
  }

  /** Signing is on when the PC's own config says so: commit.gpgsign true and a key; the format defaults to openpgp. */
  async signing(): Promise<SigningSetup> {
    const [sign, format, key] = await Promise.all([
      this.get('commit.gpgsign'),
      this.get('gpg.format'),
      this.get('user.signingkey'),
    ]);
    const on = /^(true|yes|on|1)$/i.test(sign ?? '') && key !== null;
    const fmt = format === 'ssh' || format === 'x509' ? format : 'openpgp';
    return { on, format: on ? fmt : null, key: on ? key : null };
  }
}
