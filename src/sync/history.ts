// Two-way sync of Claude Code history between this PC and the sandbox's persistent state.
//
// Claude keeps transcripts per working folder (~/.claude/projects/<folder with every non-alphanumeric char as '-'>)
// and writes absolute paths inside them. The sandbox sees the workspace under a different path, so the current
// project's folder is renamed and paths inside its files are translated in both directions. Everything else is
// copied as-is, newest file wins, and modification times are preserved so repeated syncs are cheap.
//
// Safety (the sandbox side is untrusted):
//  - links are never followed or written through, on either side;
//  - what comes BACK is limited to the sandbox's own projects: their transcripts (.jsonl) and prompt-history lines,
//    plus to-do lists (.json), each capped in size, and never Claude's memory folders. A sandbox cannot plant a
//    conversation for another project on this PC (claude --resume there would load it);
//  - what goes IN is, by default (historyScope "project"), only the sandbox's own projects: other projects'
//    conversations, file backups and prompts are not the agent's business.
import fs from 'node:fs';
import path from 'node:path';
import _ from 'lodash';
import { guestWorkspaceAliases, isSafeFileName, projectFolderName, translatePaths } from '../shared/paths/index.js';
import { assertTestWritable } from '../host/test-guard.js';
import { dirExists, ensureDir, fileExists, isLink, removeLink } from '../core/util/index.js';

export { projectFolderName, translatePaths };

const SESSION_DIRS = ['todos', 'plans', 'file-history'];
const DATA_FILE = /\.(jsonl?|txt|md)$/i;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
export interface WorkspacePair {
  hostWorkspace: string;
  guestWorkspace: string;
}
/** extra: projects registered after boot (C:\Projects\<name> -> their real folder on this PC). */
export interface SyncPaths extends WorkspacePair {
  hostClaudeDir: string;
  guestClaudeDir: string;
  extra?: WorkspacePair[];
}
type Filter = (name: string) => boolean;
interface CopyOptions {
  transform?: (text: string) => string;
  accept?: Filter;
  skipDirs?: RegExp;
}

const anyFile: Filter = () => true;
const transcript: Filter = (name) => name.endsWith('.jsonl');
const json: Filter = (name) => name.endsWith('.json');
/** Claude's auto-memory is loaded into every host session, so the sandbox must never write it. */
const NO_MEMORY = /^memory$/i;

const newerThan = (source: fs.Stats, destination: string): boolean => {
  try {
    return source.mtimeMs > fs.statSync(destination).mtimeMs + 1;
  } catch {
    return true;
  }
};

/** Writes a file, replacing a link at that path instead of writing through it. */
const writeSafely = (destination: string, write: () => void): void => {
  if (isLink(destination)) removeLink(destination);
  write();
};

/** Copies files that are newer in `from`, optionally translating text content, and keeps the source mtime. */
const copyNewer = (from: string, to: string, options: CopyOptions = {}): number => {
  if (!dirExists(from) || isLink(from) || isLink(to)) return 0;
  const accept = options.accept ?? anyFile;
  return _.sumBy(fs.readdirSync(from, { withFileTypes: true }), (entry: fs.Dirent): number => {
    if (!isSafeFileName(entry.name)) return 0;
    const source = path.join(from, entry.name);
    const destination = path.join(to, entry.name);
    if (entry.isDirectory()) return options.skipDirs?.test(entry.name) ? 0 : copyNewer(source, destination, options);
    if (!entry.isFile() || !accept(entry.name)) return 0;
    const stat = fs.statSync(source);
    if (stat.size > MAX_FILE_BYTES || !newerThan(stat, destination)) return 0;
    ensureDir(to);
    writeSafely(destination, () => {
      if (!options.transform || !DATA_FILE.test(entry.name)) {
        fs.copyFileSync(source, destination);
        return;
      }
      let text = fs.readFileSync(source, 'utf8');
      // A transcript can be mid-write; only take complete lines, the rest arrives with the next sync.
      if (entry.name.endsWith('.jsonl') && !text.endsWith('\n')) text = text.slice(0, text.lastIndexOf('\n') + 1);
      fs.writeFileSync(destination, options.transform(text), 'utf8');
    });
    fs.utimesSync(destination, stat.atime, stat.mtime);
    return 1;
  });
};

const readLines = (file: string): string[] =>
  fileExists(file) && !isLink(file) && fs.statSync(file).size <= MAX_FILE_BYTES
    ? fs
        .readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim() !== '')
    : [];
const isJsonObject = (line: string): boolean => {
  try {
    const v: unknown = JSON.parse(line);
    return typeof v === 'object' && v !== null && !Array.isArray(v);
  } catch {
    return false;
  }
};
/** A prompt-history line whose project is one of `workspaces` (on this PC's side). */
const inProjects = (line: string, workspaces: string[]): boolean => {
  try {
    const project = (JSON.parse(line) as { project?: unknown }).project;
    return (
      typeof project === 'string' &&
      workspaces.some((w) => path.resolve(w).toLowerCase() === path.resolve(project).toLowerCase())
    );
  } catch {
    return false;
  }
};
const lineTime = (line: string): number => {
  try {
    return Number((JSON.parse(line) as { timestamp?: number }).timestamp) || 0;
  } catch {
    return 0;
  }
};

/**
 * Every workspace pair of the sandbox: the launch folder's, then the projects registered later (most specific first).
 */
const pairsOf = (p: SyncPaths): WorkspacePair[] =>
  _.sortBy(
    [{ hostWorkspace: p.hostWorkspace, guestWorkspace: p.guestWorkspace }, ...(p.extra ?? [])],
    (x) => -x.hostWorkspace.length,
  );
const translateAll = (text: string, pairs: [string, string][]): string =>
  pairs.reduce((out, [from, to]) => translatePaths(out, from, to), text);

/** Brings this PC's history into the sandbox state (run before the sandbox starts). Returns files copied. */
export function syncHistoryIn(
  p: SyncPaths,
  options: { promptHistory?: boolean; scope?: 'project' | 'all' } = {},
): number {
  const all = options.scope === 'all';
  assertTestWritable(p.guestClaudeDir);
  const pairs = pairsOf(p);
  const byHost = new Map(pairs.map((x) => [projectFolderName(x.hostWorkspace), projectFolderName(x.guestWorkspace)]));
  const guestNames = new Set(pairs.map((x) => projectFolderName(x.guestWorkspace)));
  const transform = (t: string): string =>
    translateAll(
      t,
      pairs.map((x) => [x.hostWorkspace, x.guestWorkspace]),
    );
  const hostProjects = path.join(p.hostClaudeDir, 'projects');
  const names = dirExists(hostProjects)
    ? fs
        .readdirSync(hostProjects)
        .filter((name) => isSafeFileName(name) && (all ? !guestNames.has(name) || byHost.has(name) : byHost.has(name)))
    : [];
  const projects = _.sumBy(names, (name) =>
    byHost.has(name)
      ? copyNewer(path.join(hostProjects, name), path.join(p.guestClaudeDir, 'projects', byHost.get(name)!), {
          transform,
        })
      : copyNewer(path.join(hostProjects, name), path.join(p.guestClaudeDir, 'projects', name)),
  );
  // To-do lists, plans and file backups are kept by session, not by project: only with historyScope "all".
  const sessions = all
    ? _.sumBy(SESSION_DIRS, (dir) => copyNewer(path.join(p.hostClaudeDir, dir), path.join(p.guestClaudeDir, dir)))
    : 0;

  if (options.promptHistory === false) return projects + sessions;
  // Prompt history: rebuild the sandbox copy from this PC's file plus anything only the sandbox has.
  const target = path.join(p.guestClaudeDir, 'history.jsonl');
  const hostLines = readLines(path.join(p.hostClaudeDir, 'history.jsonl'))
    .filter(
      (l) =>
        all ||
        inProjects(
          l,
          pairs.map((x) => x.hostWorkspace),
        ),
    )
    .map(transform);
  const known = new Set(hostLines);
  const merged = _.sortBy([...hostLines, ...readLines(target).filter((l) => !known.has(l))], lineTime);
  if (merged.length) {
    ensureDir(p.guestClaudeDir);
    writeSafely(target, () => fs.writeFileSync(target, merged.join('\n') + '\n', 'utf8'));
  }
  return projects + sessions;
}

/** What coming back needs to know: guest project folder -> host project folder, and the path translation. */
function outContext(p: SyncPaths): { byGuest: Map<string, string>; transform: (text: string) => string } {
  // A mirrored workspace on F: really lives at C:\Mirror\F\...; tools that resolve real paths record that one. A
  // project registered later is in the hub (C:\Projects\<name>) and goes back to its real folder on this PC.
  const pairs = pairsOf(p).flatMap((x) =>
    guestWorkspaceAliases(x.guestWorkspace).map((guest): [string, string] => [guest, x.hostWorkspace]),
  );
  return {
    byGuest: new Map(pairs.map(([guest, host]) => [projectFolderName(guest), projectFolderName(host)])),
    transform: (t: string): string => translateAll(t, pairs),
  };
}

/** Copies new sandbox history back to this PC (safe while the sandbox runs: transcripts are append-only). */
export function syncHistoryOut(p: SyncPaths): number {
  assertTestWritable(p.hostClaudeDir);
  const { byGuest, transform } = outContext(p);
  const guestProjectsDir = path.join(p.guestClaudeDir, 'projects');
  const names =
    dirExists(guestProjectsDir) && !isLink(guestProjectsDir)
      ? fs.readdirSync(guestProjectsDir).filter(isSafeFileName)
      : [];
  // Only this sandbox's projects: a transcript under any other folder name would be planted into that project on this
  // PC.
  const projects = _.sumBy(
    names.filter((name) => byGuest.has(name)),
    (name) =>
      copyNewer(path.join(guestProjectsDir, name), path.join(p.hostClaudeDir, 'projects', byGuest.get(name)!), {
        accept: transcript,
        skipDirs: NO_MEMORY,
        transform,
      }),
  );
  // Only to-do lists come back besides transcripts; plans and file backups stay in the sandbox.
  const sessions = copyNewer(path.join(p.guestClaudeDir, 'todos'), path.join(p.hostClaudeDir, 'todos'), {
    accept: json,
  });

  const hostFile = path.join(p.hostClaudeDir, 'history.jsonl');
  const known = new Set(readLines(hostFile));
  // Only prompt-history entries (one JSON object per line) of this sandbox's projects come back.
  const hostWorkspaces = pairsOf(p).map((x) => x.hostWorkspace);
  const missing = readLines(path.join(p.guestClaudeDir, 'history.jsonl'))
    .filter(isJsonObject)
    .map(transform)
    .filter((l) => inProjects(l, hostWorkspaces) && !known.has(l));
  if (missing.length) {
    ensureDir(p.hostClaudeDir);
    fs.appendFileSync(hostFile, missing.join('\n') + '\n', 'utf8');
  }
  return projects + sessions + missing.length;
}

/** What a pass remembers of one transcript: how much of the source is taken and how big the host copy is then. */
interface TranscriptCursor {
  /** The source's size at the last pass. */
  size: number;
  /** Bytes of the source taken so far (up to and including its last newline). */
  consumed: number;
  /** Size of the host copy as this watcher left it; any other size means someone else changed it. */
  destSize: number;
  /** The last bytes taken: still the same in the source means it only grew. */
  tail: Buffer;
}

/** What a pass remembers of the prompt history. */
interface PromptCursor {
  guestConsumed: number;
  hostSize: number;
  known: Set<string>;
}

const TAIL_BYTES = 64;
const NEWLINE = 0x0a;

const lstatOrNull = async (file: string): Promise<fs.Stats | null> => {
  try {
    return await fs.promises.lstat(file);
  } catch {
    return null;
  }
};

/** A link at this path (read: the path is untrusted, so it is never followed). Missing counts as no link. */
const isLinkAsync = async (file: string): Promise<boolean> => (await lstatOrNull(file))?.isSymbolicLink() === true;

/** Bytes [start, end) of a file (fewer when it is shorter now). */
async function readRange(file: string, start: number, end: number): Promise<Buffer> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const buffer = Buffer.alloc(Math.max(0, end - start));
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return buffer.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

const readLinesAsync = async (file: string): Promise<string[]> => {
  const stat = await lstatOrNull(file);
  if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) return [];
  return (await fs.promises.readFile(file, 'utf8')).split(/\r?\n/).filter((l) => l.trim() !== '');
};

/**
 * The watcher's history sync: the same result as syncHistoryOut, but asynchronous and incremental. A transcript that
 * only grew since the last pass has just its new complete lines translated and appended; anything else (first sight,
 * a shrink, a host copy changed by someone else) is copied whole, as syncHistoryOut does. The cursors live in memory:
 * a new watcher process starts with full copies.
 */
export class HistoryOut {
  private readonly cursors = new Map<string, TranscriptCursor>();
  private prompts: PromptCursor | null = null;

  /** One pass; returns the number of files copied or lines added. */
  async run(p: SyncPaths): Promise<number> {
    assertTestWritable(p.hostClaudeDir);
    const { byGuest, transform } = outContext(p);
    const guestProjectsDir = path.join(p.guestClaudeDir, 'projects');
    const names =
      (await isDirectory(guestProjectsDir)) && !(await isLinkAsync(guestProjectsDir))
        ? (await fs.promises.readdir(guestProjectsDir)).filter(isSafeFileName)
        : [];
    let count = 0;
    // Only this sandbox's projects: a transcript under any other folder name would be planted into that project on this
    // PC.
    for (const name of names.filter((n) => byGuest.has(n)))
      count += await this.copyTree(
        path.join(guestProjectsDir, name),
        path.join(p.hostClaudeDir, 'projects', byGuest.get(name)!),
        { accept: transcript, skipDirs: NO_MEMORY, transform },
      );
    // Only to-do lists come back besides transcripts (small: copied whole).
    count += await this.copyTree(path.join(p.guestClaudeDir, 'todos'), path.join(p.hostClaudeDir, 'todos'), {
      accept: json,
    });
    return count + (await this.promptHistory(p, transform));
  }

  private async copyTree(from: string, to: string, options: CopyOptions): Promise<number> {
    if (!(await isDirectory(from)) || (await isLinkAsync(from)) || (await isLinkAsync(to))) return 0;
    const accept = options.accept ?? anyFile;
    let count = 0;
    for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
      if (!isSafeFileName(entry.name)) continue;
      const source = path.join(from, entry.name);
      const destination = path.join(to, entry.name);
      if (entry.isDirectory()) {
        if (!options.skipDirs?.test(entry.name)) count += await this.copyTree(source, destination, options);
      } else if (entry.isFile() && accept(entry.name)) count += await this.copyFile(source, destination, options);
    }
    return count;
  }

  private async copyFile(source: string, destination: string, options: CopyOptions): Promise<number> {
    // lstat: a file swapped for a link after the listing is not followed.
    const stat = await lstatOrNull(source);
    if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) return 0;
    const existing = await lstatOrNull(destination);
    if (existing && stat.mtimeMs <= existing.mtimeMs + 1) return 0;
    await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    if (existing?.isSymbolicLink()) await fs.promises.rm(destination, { force: true });
    const transform = options.transform;
    if (!transform || !DATA_FILE.test(path.basename(destination))) await fs.promises.copyFile(source, destination);
    else if (!(await this.appendGrowth(source, destination, stat, existing, transform)))
      await this.copyWhole(source, destination, stat, transform);
    await fs.promises.utimes(destination, stat.atime, stat.mtime);
    return 1;
  }

  /** The source only grew since the last pass and the host copy is as we left it: append the new complete lines. */
  private async appendGrowth(
    source: string,
    destination: string,
    stat: fs.Stats,
    existing: fs.Stats | null,
    transform: (text: string) => string,
  ): Promise<boolean> {
    const cursor = this.cursors.get(source);
    if (!cursor || !existing?.isFile() || existing.size !== cursor.destSize || stat.size < cursor.size) return false;
    const from = Math.max(0, cursor.consumed - cursor.tail.length);
    const bytes = await readRange(source, from, stat.size);
    if (!bytes.subarray(0, cursor.consumed - from).equals(cursor.tail)) return false;
    const fresh = bytes.subarray(cursor.consumed - from);
    const complete = fresh.subarray(0, fresh.lastIndexOf(NEWLINE) + 1);
    const text = transform(complete.toString('utf8'));
    if (text !== '') await fs.promises.appendFile(destination, text, 'utf8');
    const taken = Buffer.concat([cursor.tail, complete]);
    this.cursors.set(source, {
      size: stat.size,
      consumed: cursor.consumed + complete.length,
      destSize: cursor.destSize + Buffer.byteLength(text),
      tail: taken.subarray(Math.max(0, taken.length - TAIL_BYTES)),
    });
    return true;
  }

  /** The whole transcript, complete lines only (the rest arrives with a later pass), and a fresh cursor. */
  private async copyWhole(
    source: string,
    destination: string,
    stat: fs.Stats,
    transform: (text: string) => string,
  ): Promise<void> {
    const bytes = await readRange(source, 0, stat.size);
    const complete = bytes.subarray(0, bytes.lastIndexOf(NEWLINE) + 1);
    const text = transform(complete.toString('utf8'));
    await fs.promises.writeFile(destination, text, 'utf8');
    this.cursors.set(source, {
      size: stat.size,
      consumed: complete.length,
      destSize: Buffer.byteLength(text),
      tail: complete.subarray(Math.max(0, complete.length - TAIL_BYTES)),
    });
  }

  /** Prompt-history lines of this sandbox's projects that this PC does not have yet. */
  private async promptHistory(p: SyncPaths, transform: (text: string) => string): Promise<number> {
    const hostFile = path.join(p.hostClaudeDir, 'history.jsonl');
    const guestFile = path.join(p.guestClaudeDir, 'history.jsonl');
    const guest = await lstatOrNull(guestFile);
    if (!guest?.isFile() || guest.size > MAX_FILE_BYTES) return 0;
    const hostSize = (await lstatOrNull(hostFile))?.size ?? 0;
    const previous = this.prompts;
    const intact = previous !== null && guest.size >= previous.guestConsumed;
    // First pass, the sandbox's file shrank (read it again from the start), or this PC's own Claude wrote to the file
    // (what it has is read again): the lines this PC has come from its whole file.
    const cursor: PromptCursor =
      previous && intact && hostSize === previous.hostSize
        ? previous
        : {
            guestConsumed: previous && intact ? previous.guestConsumed : 0,
            hostSize,
            known: new Set(await readLinesAsync(hostFile)),
          };
    const bytes = await readRange(guestFile, cursor.guestConsumed, guest.size);
    const complete = bytes.subarray(0, bytes.lastIndexOf(NEWLINE) + 1);
    // A last line without its newline is taken when it already is a whole object; it is known by then next time.
    const lines = bytes
      .toString('utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim() !== '');
    const hostWorkspaces = pairsOf(p).map((x) => x.hostWorkspace);
    const missing = lines
      .filter(isJsonObject)
      .map(transform)
      .filter((l) => inProjects(l, hostWorkspaces) && !cursor.known.has(l));
    if (missing.length) {
      await fs.promises.mkdir(p.hostClaudeDir, { recursive: true });
      await fs.promises.appendFile(hostFile, missing.join('\n') + '\n', 'utf8');
      for (const l of missing) cursor.known.add(l);
    }
    this.prompts = {
      guestConsumed: cursor.guestConsumed + complete.length,
      hostSize: (await lstatOrNull(hostFile))?.size ?? 0,
      known: cursor.known,
    };
    return missing.length;
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  return (await fs.promises.stat(dir).catch(() => null))?.isDirectory() === true;
}
