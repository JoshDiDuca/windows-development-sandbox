// The lane helper (scripts/LaneJob.cs): it runs one lane inside a kill-on-close job object, so what a test leaves
// behind ends with its lane. The kernel ends exactly what the lane started; nothing is ever searched for by name.
// The helper is a convenience: without it the lanes run as plain processes and the run says so once.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PACKAGE_ROOT } from '../../core/package-info.js';
import { SYSTEM } from '../../shared/system.js';
import { runProcess } from '../support/spawn.js';

export interface Command {
  readonly file: string;
  readonly args: readonly string[];
}

export interface BuildOptions {
  /** Where `scripts/LaneJob.cs` is looked for. */
  readonly root?: string;
  /** Where the compiled helper is kept. */
  readonly cacheDir?: string;
  readonly csc?: string;
}

const COMPILE_TIMEOUT_MS = 120000;

/** One per run: the helper (when there is one), the single warning, and what the lanes left behind. */
export class LaneJobs {
  private warned = false;
  private readonly leftovers: Array<{ readonly image: string; readonly lane: string }> = [];

  constructor(
    /** The helper and any arguments that go before its own; null runs every lane directly. */
    private readonly helper: Command | null,
    private readonly say: (line: string) => void,
  ) {}

  /** Compiles the helper (or finds it in the cache). Never throws: a failure is said once and the lanes run without. */
  static async build(say: (line: string) => void, options: BuildOptions = {}): Promise<LaneJobs> {
    try {
      return new LaneJobs({ file: await compile(options), args: [] }, say);
    } catch (e) {
      const jobs = new LaneJobs(null, say);
      jobs.unavailable(e instanceof Error ? e.message : String(e));
      return jobs;
    }
  }

  /** The command that runs `command` through the helper; `command` itself when there is none. */
  wrap(command: Command): Command {
    if (!this.helper) return command;
    const { file, args } = this.helper;
    return { file, args: [...args, '--parent', String(process.pid), '--', command.file, ...command.args] };
  }

  unavailable(why: string): void {
    if (this.warned) return;
    this.warned = true;
    this.say('lanes: processes that tests leave behind are not cleaned up: ' + why);
  }

  left(lane: string, image: string): void {
    this.leftovers.push({ image, lane });
  }

  /** One line about what the helper had to end; null when nothing was left. */
  summary(): string | null {
    const count = this.leftovers.length;
    if (count === 0) return null;
    const groups = new Map<string, number>();
    for (const l of this.leftovers) {
      const key = l.image + ' (' + l.lane + ')';
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    const list = [...groups].map(([key, n]) => (n > 1 ? n + ' \u00d7 ' : '') + key);
    const what = count === 1 ? ' process a test' : ' processes tests';
    return 'ended ' + count + what + ' left behind: ' + list.join(', ');
  }
}

/** Returns the path of the compiled helper; throws with the reason there is none. */
async function compile(options: BuildOptions): Promise<string> {
  if (process.platform !== 'win32') throw new Error('the job helper needs Windows');
  const source = path.join(options.root ?? PACKAGE_ROOT, 'scripts', 'LaneJob.cs');
  if (!fs.existsSync(source)) throw new Error(source + ' is missing');
  const hash = createHash('sha256').update(fs.readFileSync(source)).digest('hex').slice(0, 12);
  const dir = options.cacheDir ?? path.join(os.tmpdir(), 'agent-sandbox-test-cache');
  const exe = path.join(dir, 'lane-job-' + hash + '.exe');
  if (fs.existsSync(exe)) return exe;
  const csc = options.csc ?? SYSTEM.csc();
  if (!fs.existsSync(csc)) throw new Error('the .NET Framework compiler is missing: ' + csc);
  fs.mkdirSync(dir, { recursive: true });
  // Compiled under its own name and moved into place, so another run never starts a half-written file.
  const own = path.join(dir, 'lane-job-' + hash + '-' + process.pid + '-' + Date.now() + '.exe');
  try {
    const built = await runProcess(csc, ['/nologo', '/optimize', '/target:exe', '/out:' + own, source], {
      timeoutMs: COMPILE_TIMEOUT_MS,
    });
    if (built.status !== 0) {
      const lines = (built.out + '\n' + built.err).split('\n').map((l) => l.trim());
      const error = lines.find((l) => l.includes('error')) ?? lines.find(Boolean) ?? 'no output';
      throw new Error('the job helper did not compile: ' + error);
    }
    try {
      fs.renameSync(own, exe);
    } catch (e) {
      if (!fs.existsSync(exe)) throw e; // another run got there first: its file is the same source
    }
    return exe;
  } finally {
    try {
      fs.rmSync(own, { force: true });
    } catch {
      // an antivirus scan can still hold it; a stray file in the temp cache does no harm
    }
  }
}
