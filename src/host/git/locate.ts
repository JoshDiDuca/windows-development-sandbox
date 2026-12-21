// Where a project's git folder is, and the checks that make it safe to read. The project is the sandbox's: its `.git`
// may be a file pointing somewhere (a worktree), a link, or an alternates list naming folders on this PC. Only places
// inside the project, or a worktree's own `<ancestor>\.git\worktrees\<name>`, are followed; everything else is refused
// with the reason.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks, fail, isInsideOrEqual } from '../../core/util/index.js';

export interface RepoPaths {
  /** The project folder on this PC (the work tree). */
  workTree: string;
  /** Its own git folder (HEAD, index): `.git`, or a worktree's `.git\worktrees\<name>`. */
  gitDir: string;
  /** Where objects and refs live (the same, except for a worktree). */
  commonDir: string;
  /** Object folders, the repo's own first, then the alternates it names (all inside the allowed places). */
  objects: string[];
}

const MAX_SMALL_FILE = 64 * 1024;

function readSmall(file: string): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_SMALL_FILE) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null; // missing or unreadable: the same as "not there" for every caller
  }
}

function notAvailable(reason: string): never {
  return fail(
    "History isn't available for this folder: " + reason + '.',
    'Open a project that has its own .git folder.',
  );
}

/** The folders git data may be read from: the project itself and the `.git` of up to four folders above it. */
function allowedRoots(workTree: string): string[] {
  const roots = [workTree];
  let dir = path.dirname(workTree);
  for (let i = 0; i < 4 && dir !== path.dirname(dir); i++, dir = path.dirname(dir)) {
    const dotgit = path.join(dir, '.git');
    try {
      if (fs.lstatSync(dotgit).isDirectory()) roots.push(path.join(dotgit, 'worktrees'));
    } catch {
      // no repository in this ancestor
    }
  }
  return roots;
}

function checked(roots: readonly string[], target: string, what: string): string {
  const resolved = path.resolve(target);
  const root = roots.find((r) => isInsideOrEqual(r, resolved));
  if (!root) return notAvailable(what + ' is outside the project');
  try {
    assertNoLinks(root, resolved);
  } catch {
    return notAvailable(what + ' goes through a link');
  }
  return resolved;
}

/** The repository of a project folder (a real `.git` folder, or a worktree's `.git` file), or a plain refusal. */
export function locateRepo(workTree: string): RepoPaths {
  const project = path.resolve(workTree);
  const roots = allowedRoots(project);
  const dotgit = path.join(project, '.git');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dotgit);
  } catch {
    return fail("This folder isn't a git repository.", 'Open a project that has a .git folder.');
  }
  if (st.isSymbolicLink()) return notAvailable('.git is a link');
  let gitDir = dotgit;
  if (st.isFile()) {
    const text = readSmall(dotgit) ?? '';
    const m = /^gitdir:[ \t]*(.+?)[ \t]*\r?\n?$/.exec(text.split('\n')[0] ?? '');
    if (!m) return notAvailable('.git is not a folder or a gitdir file');
    gitDir = checked(roots, path.resolve(project, m[1]), 'the gitdir it names');
  } else if (!st.isDirectory()) {
    return notAvailable('.git is not a folder');
  }
  if (!fs.statSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) return notAvailable('its git folder is missing');
  let commonDir = gitDir;
  const common = readSmall(path.join(gitDir, 'commondir'));
  if (common !== null) {
    const target = path.resolve(gitDir, common.trim());
    // A worktree's common dir is the repository's .git, one of the ancestors'.
    const parent = path.resolve(target);
    const ok = roots.slice(1).some((r) => path.dirname(r) === parent) || isInsideOrEqual(project, parent);
    if (!ok) return notAvailable('commondir is outside the project');
    commonDir = checked([parent], parent, 'commondir');
  }
  const objectsMain = checked([commonDir], path.join(commonDir, 'objects'), 'the objects folder');
  const objects = [objectsMain];
  const alternates = readSmall(path.join(objectsMain, 'info', 'alternates'));
  for (const line of (alternates ?? '').split('\n').slice(0, 20)) {
    const entry = line.trim();
    if (!entry || entry.startsWith('#')) continue;
    // Each one must be inside the project or the repository the common dir belongs to.
    const resolved = path.resolve(objectsMain, entry);
    objects.push(checked([project, commonDir], resolved, 'an alternates entry'));
  }
  return { workTree: project, gitDir, commonDir, objects };
}
