// Agents that keep SQLite databases (codex ...): SQLite cannot map its shared memory in a mapped folder (error 8714,
// "disk I/O error"), so they run from a copy on the sandbox's own disk. The copy comes from persistent storage at boot
// and goes back when no agent process holds the files, so the data lives on between sandboxes.
import fs from 'node:fs';
import path from 'node:path';
import { SYSTEM } from '../../shared/system.js';
import { dryRun, isWin, localDir } from '../runtime/paths.js';
import { exists, mkdirp } from '../runtime/fs.js';
import { execOutputAsync } from '../runtime/process.js';
import { snapshotDatabase } from '../setup/sqlite-snapshot.js';
import { log, warn } from '../runtime/log.js';
import { problems } from '../runtime/problems.js';
import { session, stateDir } from '../runtime/session.js';
import { errMsg } from '../../core/util/errors.js';
import {
  bootResetPaths,
  codexConfigOwned,
  defaultOpenCodeSnapshotsOff,
  MAX_CODEX_CONFIG_BYTES,
  isCopyableDatabaseFile,
  isDatabaseFile,
  localStateEntries,
  type LocalState,
} from './agent-files.js';

const SQLITE_HEADER = 'SQLite format 3\0';

/** The sandbox-disk folder that holds the working copies. */
const localRoot = (): string => path.join(localDir, 'agent-state');

/** Every SQLite folder of every configured agent (none in launch folders that predate the agents list). */
export function agentLocalStates(): LocalState[] {
  return localStateEntries(session.agents ?? {}, stateDir, localRoot());
}

/** Variable -> working folder, for the agent environment (and the machine environment of new terminal tabs). */
export function localStateVars(): Record<string, string> {
  return Object.fromEntries(agentLocalStates().map((s) => [s.env, s.local]));
}

/**
 * localStateVars without the XDG_* names: those redirect every program that follows XDG (pnpm's store, caches), so they
 * are set only for the one agent (its shim), never machine-wide.
 */
export function machineLocalStateVars(): Record<string, string> {
  return Object.fromEntries(Object.entries(localStateVars()).filter(([name]) => !name.startsWith('XDG_')));
}

/** One agent's own local-state variables: for a session the daemon starts without the agent's shim (the real exe). */
export function agentLocalStateVars(agent: string): Record<string, string> {
  return Object.fromEntries(
    agentLocalStates()
      .filter((s) => s.agent === agent)
      .map((s) => [s.env, s.local]),
  );
}

const databaseFiles = (dir: string, keep: (name: string) => boolean): string[] => {
  if (!exists(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const relative = entry.name;
    const file = path.join(dir, relative);
    if (entry.isDirectory()) return databaseFiles(file, keep).map((child) => path.join(relative, child));
    return entry.isFile() && keep(relative) ? [relative] : [];
  });
};

/** A database file that starts like SQLite (an empty or cut-off file must never replace a saved copy). */
const looksLikeSqlite = async (file: string): Promise<boolean> => {
  const handle = await fs.promises.open(file, 'r');
  try {
    const head = Buffer.alloc(16);
    const { bytesRead } = await handle.read(head, 0, 16, 0);
    return bytesRead === 16 && head.toString('latin1') === SQLITE_HEADER;
  } finally {
    await handle.close();
  }
};

const existsAsync = (p: string): Promise<boolean> =>
  fs.promises.access(p).then(
    () => true,
    () => false,
  );

/** databaseFiles without blocking (the save path runs on a timer; the boot path uses the synchronous one). */
const databaseFilesAsync = async (dir: string, keep: (name: string) => boolean): Promise<string[]> => {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory())
      found.push(...(await databaseFilesAsync(path.join(dir, entry.name), keep)).map((c) => path.join(entry.name, c)));
    else if (entry.isFile() && keep(entry.name)) found.push(entry.name);
  }
  return found;
};

const copyFiles = (from: string, to: string, names: readonly string[]): void => {
  fs.rmSync(to, { recursive: true, force: true });
  mkdirp(to);
  for (const name of names) {
    const destination = path.join(to, name);
    mkdirp(path.dirname(destination));
    fs.copyFileSync(path.join(from, name), destination);
  }
};

const copyFilesAsync = async (from: string, to: string, names: readonly string[]): Promise<void> => {
  await fs.promises.rm(to, { recursive: true, force: true });
  await fs.promises.mkdir(to, { recursive: true });
  for (const name of names) {
    const destination = path.join(to, name);
    await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    await fs.promises.copyFile(path.join(from, name), destination);
  }
};

/** Replaces the folder `store` with the staged `incoming` folder; the old one is only removed once the new is in. */
const swapIn = (incoming: string, store: string): void => {
  const previous = store + '.previous';
  fs.rmSync(previous, { recursive: true, force: true });
  if (exists(store)) fs.renameSync(store, previous);
  try {
    fs.renameSync(incoming, store);
  } catch (e) {
    if (exists(previous)) fs.renameSync(previous, store);
    throw e;
  }
  fs.rmSync(previous, { recursive: true, force: true });
};

/** swapIn without blocking (the save path). */
const swapInAsync = async (incoming: string, store: string): Promise<void> => {
  const previous = store + '.previous';
  await fs.promises.rm(previous, { recursive: true, force: true });
  if (await existsAsync(store)) await fs.promises.rename(store, previous);
  try {
    await fs.promises.rename(incoming, store);
  } catch (e) {
    if (await existsAsync(previous)) await fs.promises.rename(previous, store);
    throw e;
  }
  await fs.promises.rm(previous, { recursive: true, force: true });
};

/**
 * Databases an agent kept in its state folder before (codex: state_5.sqlite ...) move into the saved copy. The
 * originals
 * go only after the copy is in place and has the same sizes.
 */
function adoptLegacy(s: LocalState): void {
  if (exists(s.store)) return;
  const names = databaseFiles(s.legacy, isDatabaseFile);
  if (!names.length) return;
  const copyable = names.filter(isCopyableDatabaseFile);
  const incoming = s.store + '.incoming';
  copyFiles(s.legacy, incoming, copyable);
  swapIn(incoming, s.store);
  const same = copyable.every(
    (n) => fs.statSync(path.join(s.store, n)).size === fs.statSync(path.join(s.legacy, n)).size,
  );
  if (!same) {
    warn(s.agent + ': the copied databases differ in size from the originals; the originals were kept.');
    return;
  }
  for (const n of names) fs.rmSync(path.join(s.legacy, n), { force: true });
  log(s.agent + ': moved ' + copyable.length + ' database file(s) to ' + s.store + '.');
}

/** Boot: what an agent sealed to the last sandbox (bootReset) is deleted, so it sets it up again. Links are left. */
export function resetMachineBound(): void {
  if (dryRun) return;
  for (const { agent, path: target } of bootResetPaths(session.agents ?? {}, stateDir)) {
    try {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) continue;
      fs.rmSync(target, { recursive: true, force: true });
      log(
        agent +
          ': removed ' +
          path.relative(path.join(stateDir, agent), target) +
          ' (it only worked in the last sandbox).',
      );
    } catch (e) {
      warn(agent + ': could not remove ' + target + ' (' + errMsg(e) + ').');
    }
  }
}

/**
 * Boot: Codex's config.toml follows the codex settings (codexConfigOwned): no Windows sandbox setup of its own, its MCP
 * logins in a file, the sandbox mode and approval policy for a start without the launch flags (codexArguments, which
 * beat this file and still go on every start through the sandbox).
 */
export function codexBootConfig(): void {
  if (dryRun || !session.agents?.codex || !session.codex) return;
  const file = path.join(stateDir, 'codex', 'config.toml');
  try {
    const size = exists(file) ? fs.statSync(file).size : 0;
    if (size > MAX_CODEX_CONFIG_BYTES) {
      warn('codex: config.toml is over 1 MB; left as it is.');
      return;
    }
    const before = size ? fs.readFileSync(file, 'utf8') : '';
    const after = codexConfigOwned(before, session.codex);
    if (after === before) return;
    mkdirp(path.dirname(file));
    fs.writeFileSync(file, after, 'utf8');
    log('codex: config.toml updated (Windows sandbox "' + session.codex.windowsSandbox + '").');
  } catch (e) {
    warn('codex: could not update config.toml (' + errMsg(e) + ').');
  }
}

/** OpenCode otherwise snapshots every tracked project file into its data directory; asset-heavy Git LFS projects can
 * fill the sandbox disk and make both SQLite and command execution fail. Respect an explicit user setting. */
export function opencodeBootConfig(): void {
  if (dryRun || !session.agents?.opencode) return;
  const file = path.join(stateDir, 'opencode', 'profile', '.config', 'opencode', 'opencode.jsonc');
  try {
    const before = exists(file) ? fs.readFileSync(file, 'utf8') : '{}';
    if (Buffer.byteLength(before, 'utf8') > MAX_CODEX_CONFIG_BYTES) {
      warn('opencode: config is over 1 MB; snapshots were not changed.');
      return;
    }
    const after = defaultOpenCodeSnapshotsOff(before);
    if (after === before) return;
    mkdirp(path.dirname(file));
    fs.writeFileSync(file, after.endsWith('\n') ? after : after + '\n', 'utf8');
    log('opencode: filesystem snapshots disabled by default to protect sandbox disk space.');
  } catch (e) {
    warn('opencode: could not set the safe filesystem snapshot default (' + errMsg(e) + ').');
  }
}

/** Boot: the saved databases of every configured agent are copied to the sandbox's disk, where the agent runs them. */
export function restoreLocalState(): void {
  if (dryRun) return;
  for (const s of agentLocalStates()) {
    try {
      adoptLegacy(s);
      if (s.agent === 'opencode') {
        // Before localState was configured, OpenCode wrote its WAL database into its linked profile directory.
        // Copy it once into the dedicated SQLite store so it can be opened on the sandbox's own disk.
        const oldData = path.join(stateDir, 'opencode', 'profile', '.local', 'share', 'opencode');
        const oldFiles = databaseFiles(oldData, isCopyableDatabaseFile);
        const newFiles = databaseFiles(s.store, isCopyableDatabaseFile);
        if (oldFiles.length && !newFiles.length) copyFiles(oldData, path.join(s.store, 'opencode'), oldFiles);
      }
      mkdirp(s.local);
      const names = databaseFiles(s.store, isCopyableDatabaseFile);
      for (const n of names) {
        const target = path.join(s.local, n);
        mkdirp(path.dirname(target));
        fs.copyFileSync(path.join(s.store, n), target);
      }
      if (s.agent === 'opencode') {
        // OpenCode 1.x still imports logins from auth.json in the data directory.
        const legacyAuth = path.join(stateDir, 'opencode', 'profile', '.local', 'share', 'opencode', 'auth.json');
        const localAuth = path.join(s.local, 'opencode', 'auth.json');
        if (exists(legacyAuth) && !exists(localAuth)) {
          mkdirp(path.dirname(localAuth));
          fs.copyFileSync(legacyAuth, localAuth);
        }
      }
      if (names.length) log(s.agent + ': databases restored to ' + s.local + '.');
    } catch (e) {
      warn(s.agent + ': could not restore its databases (' + errMsg(e) + '); it starts with empty ones.');
    }
  }
}

/** Which of these program images run now (lower case): one process list for all of them. */
async function heldBy(images: readonly string[]): Promise<Set<string>> {
  if (!isWin || !images.length) return new Set();
  const listing = (await execOutputAsync(SYSTEM.tasklist(), ['/NH', '/FO', 'CSV'])).toLowerCase();
  return new Set(images.map((i) => i.toLowerCase()).filter((i) => listing.includes(i)));
}

const fingerprint = async (dir: string): Promise<string> => {
  const parts: string[] = [];
  for (const n of (await databaseFilesAsync(dir, isCopyableDatabaseFile)).sort()) {
    const st = await fs.promises.stat(path.join(dir, n));
    parts.push(n + ':' + st.size + ':' + st.mtimeMs);
  }
  return parts.join('|');
};

/** The working copies as of the last save by this process. */
const saved = new Map<string, string>();

/** Whether the missing online backup was said already. */
let saidNoBackup = false;

/**
 * While the agent runs its databases are never copied as files (the -wal and the database would not match): SQLite's
 * online backup writes a consistent snapshot into the staging folder, which is then swapped in. Needs node:sqlite
 * (newer Node); without it the save waits until the agent has exited. False: nothing was saved, for that reason.
 */
async function snapshotWhileRunning(s: LocalState, print: string): Promise<boolean> {
  const incoming = s.store + '.incoming';
  await fs.promises.rm(incoming, { recursive: true, force: true });
  await fs.promises.mkdir(incoming, { recursive: true });
  const names = await databaseFilesAsync(s.local, (n) => isCopyableDatabaseFile(n) && !/-wal$/i.test(n));
  for (const name of names) {
    if ((await snapshotDatabase(path.join(s.local, name), path.join(incoming, name))) === 'unavailable') {
      if (!saidNoBackup)
        log(s.agent + ': this Node has no SQLite online backup; its databases are saved when it exits.');
      saidNoBackup = true;
      await fs.promises.rm(incoming, { recursive: true, force: true });
      return false;
    }
  }
  await swapInAsync(incoming, s.store);
  saved.set(s.local, print);
  return true;
}

/** An agent's entry in the problem list. */
const problemId = (agent: string): string => 'databases:' + agent;

function saveFailed(agent: string, why: string): void {
  problems.failed(problemId(agent), 'Saving the databases of ' + agent, why);
}

async function saveNow(): Promise<void> {
  if (dryRun) return;
  const states = agentLocalStates();
  let running: Set<string> | null = null;
  for (const s of states) {
    try {
      if (!(await existsAsync(s.local))) continue;
      const print = await fingerprint(s.local);
      if (!print || (saved.get(s.local) === print && (await existsAsync(s.store)))) continue;
      running ??= await heldBy([...new Set(states.flatMap((state) => state.processes))]);
      if (s.processes.some((image) => running?.has(image.toLowerCase()))) {
        if (await snapshotWhileRunning(s, print)) problems.succeeded(problemId(s.agent));
        continue;
      }
      const names = await databaseFilesAsync(s.local, isCopyableDatabaseFile);
      const bad: string[] = [];
      for (const n of names) if (!/-wal$/i.test(n) && !(await looksLikeSqlite(path.join(s.local, n)))) bad.push(n);
      if (bad.length) {
        saveFailed(s.agent, bad.join(', ') + ' do not look like SQLite databases, so they were not saved.');
        continue;
      }
      const incoming = s.store + '.incoming';
      await copyFilesAsync(s.local, incoming, names);
      await swapInAsync(incoming, s.store);
      saved.set(s.local, print);
      problems.succeeded(problemId(s.agent));
    } catch (e) {
      saveFailed(s.agent, errMsg(e));
    }
  }
}

let current: Promise<void> | null = null;
let again = false;

function startSave(): Promise<void> {
  const work = (async (): Promise<void> => {
    do {
      again = false;
      try {
        await saveNow();
      } catch (e) {
        warn('agent databases save failed: ' + errMsg(e));
      }
    } while (again);
  })();
  current = work.finally(() => {
    current = null;
  });
  return current;
}

/**
 * Copies the working databases back to persistent storage without blocking (staging folder + swap). While the agent
 * runs they are snapshotted with SQLite's online backup instead (see snapshotWhileRunning); nothing is done when
 * nothing changed. One save at a time; a request that arrives meanwhile runs once more after it. Never throws.
 */
export function saveLocalState(): void {
  if (current) {
    again = true;
    return;
  }
  void startSave();
}

/** Saves now and waits (idle shutdown); never rejects. */
export async function flushLocalState(): Promise<void> {
  while (current) await current;
  await startSave();
}
