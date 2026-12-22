// The one place the PC's git is started. The project (including its .git) belongs to the sandbox, so git never reads
// the project's config, hooks or attributes: every call names a host-owned shadow git dir, runs with an environment
// that has no system or global config (reads) or only the owner's own (signing, identity, push), turns hooks off with
// -c core.hooksPath, and takes only revisions and paths that passed the checks below.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, isInsideOrEqual, plainText } from '../../core/util/index.js';
import { SYSTEM } from '../../shared/system.js';

export const GIT_TIMEOUT_MS = 10_000;
export const STATUS_TIMEOUT_MS = 5_000;
export const NETWORK_TIMEOUT_MS = 120_000;
export const MAX_STDOUT = 8 * 1024 * 1024;
const MAX_STDERR = 16 * 1024;
const MAX_PARALLEL = 2;

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** A commit id: 40 or 64 hex digits, nothing else (never a name, never an option). */
export function assertRev(rev: string): string {
  if (!OID.test(rev)) fail('That is not a commit id.', 'Use the full 40-character id.');
  return rev;
}

/** A path inside the project, as git writes it (forward slashes): never absolute, `..`, `:`, a leading `-`, control. */
export function assertRelPath(rel: string): string {
  const p = rel.replace(/\\/g, '/');
  const bad =
    p === '' ||
    p.length > 1024 ||
    p.startsWith('/') ||
    p.startsWith('-') ||
    p.includes(':') ||
    /[\x00-\x1f\x7f]/.test(p) ||
    p.split('/').some((seg) => seg === '..' || seg === '.git' || seg === '');
  if (bad) fail('That path is not allowed: ' + plainText(rel).slice(0, 80), 'Use a path inside the project.');
  return p;
}

/** A folder for ls-tree: '' (the root) or a relative path. */
export function assertRelFolder(rel: string): string {
  return rel === '' ? '' : assertRelPath(rel.replace(/\/+$/, ''));
}

/** A branch name git would accept as a ref (and nothing that could be an option or a path trick). */
export function validRefName(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false;
  if (
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock')
  )
    return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  if (name.includes('..') || name.includes('@{') || name.includes('//') || name === '@') return false;
  return name.split('/').every((seg) => seg !== '' && !seg.startsWith('.') && !seg.endsWith('.lock'));
}

export type EnvKind = 'read' | 'pc';

/** Variables that would let the inherited environment steer git somewhere else. */
const STRIPPED = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_EXTERNAL_DIFF',
  'GIT_DIFF_OPTS',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_PROXY_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_ATTR_SOURCE',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
  'GIT_CURL_VERBOSE',
];

export interface RunnerOptions {
  /** The folder git keeps its host-owned files in (shadow dirs, empty config, no-hooks folder). */
  storage: string;
  /** Test hook: the git program (default: Git for Windows' install folder, then PATH). */
  gitPath?: string;
  /** Folders a git.exe must not come from (your projects, the data folder): the sandbox can write there. */
  refuseInside?: () => readonly string[];
}

export interface RunOptions {
  env?: EnvKind;
  /** Extra environment variables (identity, index file, object directory). */
  extraEnv?: Readonly<Record<string, string>>;
  stdin?: string | Buffer;
  timeoutMs?: number;
  maxBytes?: number;
  /** Not an error when git exits with another code (merge-base --is-ancestor, config --get). */
  okCodes?: readonly number[];
  /** Extra `-c key=value` flags, placed after the always-on ones. */
  config?: readonly string[];
  cwd?: string;
}

export interface RunResult {
  stdout: Buffer;
  stderr: string;
  code: number;
  truncated: boolean;
  timedOut: boolean;
}

/** Starts git. At most two processes at once, at below-normal priority, each with a time and an output limit. */
export class GitRunner {
  private active = 0;
  private waiting: (() => void)[] = [];
  private cachedPath: string | null = null;
  /** How many git processes were started (the tests read it: a cached answer starts none). */
  started = 0;

  constructor(private readonly options: RunnerOptions) {}

  get storage(): string {
    return this.options.storage;
  }

  /** The folder with no hooks in it, which core.hooksPath points at. */
  noHooks(): string {
    const dir = path.join(this.options.storage, 'no-hooks');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private emptyConfig(): string {
    const file = path.join(this.options.storage, 'empty.gitconfig');
    if (!fs.existsSync(file)) {
      fs.mkdirSync(this.options.storage, { recursive: true });
      fs.writeFileSync(file, '');
    }
    return file;
  }

  /** Git for Windows' own install first, then PATH; a git.exe inside a project or data folder is never used. */
  gitPath(): string {
    if (this.options.gitPath) return this.options.gitPath;
    if (this.cachedPath) return this.cachedPath;
    const pf = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432].filter(
      (p): p is string => !!p,
    );
    const installs = [
      ...pf.map((p) => path.join(p, 'Git', 'cmd', 'git.exe')),
      ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')] : []),
    ];
    const onPath = (process.env.PATH ?? process.env.Path ?? '')
      .split(path.delimiter)
      .filter((d) => d !== '')
      .map((d) => path.join(d, 'git.exe'));
    const refused = this.options.refuseInside?.() ?? [];
    const found = [...installs, ...onPath].find((c) => fs.existsSync(c) && !refused.some((r) => isInsideOrEqual(r, c)));
    if (!found) fail("Git isn't installed on this PC.", 'Install Git for Windows, then try again.');
    this.cachedPath = found;
    return found;
  }

  /** The environment: `read` has no system or global config; `pc` keeps the owner's own (never the repo's). */
  environment(kind: EnvKind, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env))
      if (STRIPPED.includes(key.toUpperCase()) || /^GIT_TRACE/i.test(key) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/i.test(key))
        delete env[key];
    Object.assign(env, {
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_PAGER: '',
      PAGER: '',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      GIT_EDITOR: ':',
    });
    if (kind === 'read') {
      env.GIT_CONFIG_NOSYSTEM = '1';
      env.GIT_CONFIG_GLOBAL = this.emptyConfig();
    } else {
      delete env.GIT_CONFIG_NOSYSTEM;
    }
    return { ...env, ...extra };
  }

  /** Flags every call carries. */
  private baseArgs(config: readonly string[]): string[] {
    const args = [
      '--no-pager',
      '-c',
      'core.hooksPath=' + this.noHooks(),
      '-c',
      'core.quotePath=false',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.untrackedCache=false',
      '-c',
      'log.showSignature=false',
      '-c',
      'diff.external=',
      '-c',
      'protocol.file.allow=never',
    ];
    for (const c of config) args.push('-c', c);
    return args;
  }

  private async slot(): Promise<void> {
    if (this.active >= MAX_PARALLEL) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
  }

  private release(): void {
    this.active--;
    this.waiting.shift()?.();
  }

  /** The program, arguments and environment for a process that stays up (cat-file --batch): same hardening as run(). */
  longRunning(args: readonly string[]): { exe: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string } {
    return {
      exe: this.gitPath(),
      args: [...this.baseArgs([]), ...args],
      env: this.environment('read'),
      cwd: this.options.storage,
    };
  }

  async run(args: readonly string[], o: RunOptions = {}): Promise<RunResult> {
    const timeoutMs = o.timeoutMs ?? GIT_TIMEOUT_MS;
    const maxBytes = o.maxBytes ?? MAX_STDOUT;
    const full = [...this.baseArgs(o.config ?? []), ...args];
    const env = this.environment(o.env ?? 'read', o.extraEnv);
    const exe = this.gitPath();
    await this.slot();
    this.started++;
    try {
      return await new Promise<RunResult>((resolve, reject) => {
        const child = spawn(exe, full, {
          shell: false,
          windowsHide: true,
          env,
          cwd: o.cwd ?? this.options.storage,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const chunks: Buffer[] = [];
        let bytes = 0;
        let stderr = '';
        let truncated = false;
        let timedOut = false;
        const kill = (): void => {
          if (child.pid === undefined) return;
          // The whole tree: git starts helpers (credential manager, gpg) of its own.
          spawn(SYSTEM.taskkill(), ['/T', '/F', '/PID', String(child.pid)], { shell: false, windowsHide: true });
        };
        const timer = setTimeout(() => {
          timedOut = true;
          kill();
        }, timeoutMs);
        try {
          if (child.pid !== undefined) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          // The process may already be gone; priority is only a courtesy.
        }
        child.stdout.on('data', (d: Buffer) => {
          if (truncated) return;
          if (bytes + d.length > maxBytes) {
            chunks.push(d.subarray(0, maxBytes - bytes));
            bytes = maxBytes;
            truncated = true;
            kill();
            return;
          }
          chunks.push(d);
          bytes += d.length;
        });
        child.stderr.on('data', (d: Buffer) => {
          if (stderr.length < MAX_STDERR) stderr += d.toString('utf8').slice(0, MAX_STDERR - stderr.length);
        });
        child.stdin.on('error', () => {
          // git exited before reading everything: its exit code says why.
        });
        child.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ stdout: Buffer.concat(chunks), stderr: plainText(stderr), code: code ?? -1, truncated, timedOut });
        });
        child.stdin.end(o.stdin);
      });
    } finally {
      this.release();
    }
  }

  /** run() that fails with git's own words (cleaned) unless the exit code is allowed. */
  async ok(args: readonly string[], o: RunOptions = {}): Promise<RunResult> {
    const r = await this.run(args, o);
    if (r.timedOut) fail('Git took too long.', 'Try again, or use a smaller change.');
    if (r.code !== 0 && !(o.okCodes ?? []).includes(r.code))
      fail('Git could not do that: ' + (r.stderr.trim().split('\n')[0] || 'exit code ' + r.code).slice(0, 300));
    return r;
  }
}
