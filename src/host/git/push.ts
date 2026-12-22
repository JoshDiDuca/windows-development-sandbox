// Push runs from the PC only. The project's own config is untrusted data: the remote address is read from it as text,
// resolved through the owner's own url rewrites, judged against the allow-list, and then named on the command line.
// git itself runs in the host-owned shadow git dir (no repo config, no hooks, no credential helper of the repo's), so
// the credential helper that answers is the PC's own. Only https is spoken.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks, fail, plainText } from '../../core/util/index.js';
import type { RepoPaths } from './locate.js';
import { parseConfigIni } from './parse.js';
import { assertRev, NETWORK_TIMEOUT_MS, validRefName, type GitRunner, type RunResult } from './runner.js';

/** Added to the environment of every push: nothing may ask on a terminal that is not there. */
export const PUSH_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  GCM_INTERACTIVE: 'never',
  // The runner drops the owner's GIT_TRACE* variables; a trace added later stays free of secrets.
  GIT_TRACE_REDACT: '1',
};

/** Always on for a push: https only, no helpers named by anyone but the owner's own config. */
export const PUSH_CONFIG: readonly string[] = [
  'protocol.allow=never',
  'protocol.https.allow=always',
  // A redirect must never make the owner's credential helper answer for another host.
  'http.followRedirects=false',
  'push.recurseSubmodules=no',
  'push.autoSetupRemote=false',
  'push.default=nothing',
];

export interface PushRemote {
  name: string;
  /** The address as the project's config says it. */
  url: string;
}

export interface PushResult {
  branch: string;
  oid: string;
  url: string;
  forced: boolean;
}

export interface PushPlan {
  branch: string;
  oid: string;
  remote: string;
  /** The address after the owner's own rewrites (what is judged and used). */
  url: string;
  host: string;
  /** github.com or a host from the settings. */
  trusted: boolean;
  /** What the remote-tracking branch says the remote has: the lease for a force push. */
  leaseOid: string | null;
}

/** Text for the screen: a login (`user:token@`) in any address is hidden. */
export function redactSecrets(text: string): string {
  return text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]*@/g, '$1***@');
}

/** An address from the project's config goes to git only when it cannot be read as an option or hide a line break. */
export function assertSafeRemoteUrl(url: string): string {
  if (url.startsWith('-') || /[\x00-\x20\x7f]/.test(url) || url.length > 2048)
    fail("This project's remote address is not allowed.", 'Change the remote address in the sandbox.');
  return url;
}

/** `host` or `host:port` of an https address; null for any other scheme, an address with a login in it, or junk. */
export function hostOf(url: string): string | null {
  const m = /^https:\/\/([A-Za-z0-9][A-Za-z0-9.-]{0,252})(:[0-9]{1,5})?\/[^\s\x00-\x1f\x7f]{0,2000}$/.exec(url);
  if (!m) return null;
  const host = m[1].toLowerCase();
  return m[2] && m[2] !== ':443' ? host + m[2] : host;
}

/** github.com always; any other host only when the owner has said so in the settings. */
export function isTrustedHost(host: string, trusted: readonly string[]): boolean {
  return host === 'github.com' || trusted.includes(host);
}

/** The remote a branch pushes to (its own, else origin) and its address, read from the project's config as text. */
export function remoteOf(paths: RepoPaths, branch: string): PushRemote {
  let text = '';
  try {
    const file = path.join(paths.commonDir, 'config');
    assertNoLinks(paths.commonDir, file);
    if (fs.statSync(file).size <= 256 * 1024) text = fs.readFileSync(file, 'utf8');
  } catch {
    // No readable config: no remote, said below.
  }
  const ini = parseConfigIni(text, (k) =>
    /^(remote\.[^.]+\.(url|pushurl)|branch\.[^.]+\.(remote|pushremote))$/.test(k),
  );
  const name =
    ini.values.get('branch.' + branch + '.pushremote') ?? ini.values.get('branch.' + branch + '.remote') ?? 'origin';
  const url = ini.values.get('remote.' + name + '.pushurl') ?? ini.values.get('remote.' + name + '.url');
  if (!url) fail('This branch has no remote to push to.', 'Add one in the sandbox: git remote add origin <address>.');
  return { name: plainText(name).slice(0, 100), url: assertSafeRemoteUrl(url) };
}

/** The error when git cannot resolve the address: git's own words, with any login in them hidden. */
export function failedLookup(r: Pick<RunResult, 'stderr' | 'code' | 'timedOut'>): never {
  if (r.timedOut) fail('Git took too long.', 'Try again.');
  const line = r.stderr.trim().split('\n')[0] || 'exit code ' + r.code;
  return fail('Git could not read the remote address: ' + redactSecrets(line).slice(0, 300));
}

/** What would be pushed and where, with the address judged. Nothing leaves the PC. */
export async function planPush(
  runner: GitRunner,
  paths: RepoPaths,
  head: { ref: string | null; oid: string | null },
  refs: ReadonlyMap<string, string>,
  trustedHosts: readonly string[],
): Promise<PushPlan> {
  if (!head.ref?.startsWith('refs/heads/') || !head.oid) fail('Switch to a branch in the sandbox first.');
  const branch = head.ref.slice('refs/heads/'.length);
  if (!validRefName(branch)) fail("That branch name can't be pushed.");
  const remote = remoteOf(paths, branch);
  // The owner's own `url.<base>.insteadOf` rules apply; the project's never do (git runs without its config).
  const looked = await runner.run(['ls-remote', '--get-url', '--', remote.url], {
    env: 'pc',
    extraEnv: PUSH_ENV,
    timeoutMs: 5000,
  });
  if (looked.timedOut || looked.code !== 0) failedLookup(looked);
  const resolved = looked.stdout.toString('utf8').trim();
  const host = hostOf(resolved);
  if (!host)
    fail(
      'Only https remotes can be pushed to from here: ' + redactSecrets(plainText(resolved)).slice(0, 120),
      'Change the remote address to https://…, or push from inside the sandbox.',
    );
  return {
    branch,
    oid: assertRev(head.oid),
    remote: remote.name,
    url: resolved,
    host,
    trusted: isTrustedHost(host, trustedHosts),
    leaseOid: refs.get('refs/remotes/' + remote.name + '/' + branch) ?? null,
  };
}

/** The arguments of the push itself. A force push is only ever `--force-with-lease` with the expected remote value. */
export function pushArgs(shadowDir: string, plan: PushPlan, force: boolean): string[] {
  const args = ['--git-dir=' + shadowDir, 'push', '--porcelain', '--no-verify', '--no-recurse-submodules'];
  if (force) {
    if (!plan.leaseOid) fail('There is nothing to compare with yet.', 'Fetch in the sandbox first, then force push.');
    args.push('--force-with-lease=refs/heads/' + plan.branch + ':' + assertRev(plan.leaseOid));
  }
  args.push(plan.url, assertRev(plan.oid) + ':refs/heads/' + plan.branch);
  return args;
}

/** Pushes. `testConfig` is a hook for tests (a local bare remote needs the file protocol). */
export async function pushPlanned(
  runner: GitRunner,
  shadowDir: string,
  plan: PushPlan,
  force: boolean,
  testConfig: readonly string[] = [],
): Promise<PushResult> {
  const r = await runner.run(pushArgs(shadowDir, plan, force), {
    env: 'pc',
    extraEnv: PUSH_ENV,
    config: [...PUSH_CONFIG, ...testConfig],
    timeoutMs: NETWORK_TIMEOUT_MS,
  });
  if (r.timedOut) fail('The push took too long.', 'Check the connection and try again.');
  if (r.code !== 0) {
    const text = r.stderr + r.stdout.toString('utf8');
    if (/stale info|\[rejected\]/.test(text) && force)
      fail(
        'The remote branch changed since you last fetched, so nothing was overwritten.',
        'Fetch, look, and try again.',
      );
    if (/non-fast-forward|\[rejected\]|fetch first/.test(text))
      fail('The remote has commits you do not have.', 'Fetch and merge in the sandbox, or force push on purpose.');
    fail('Git could not push: ' + redactSecrets(r.stderr.trim().split('\n')[0] || 'exit code ' + r.code).slice(0, 300));
  }
  return { branch: plan.branch, oid: plan.oid, url: plan.url, forced: force };
}
