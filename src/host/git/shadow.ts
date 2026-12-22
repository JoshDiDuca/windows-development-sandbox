// The host-owned git folder every read runs in. It is a bare repository the host created, so it has no config, hooks or
// attributes drivers of the sandbox's; it borrows the project's objects through `objects/info/alternates`, and its refs
// are copied by host code (not by git) from the project's HEAD, packed-refs and loose refs after checking each name
// and value.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks } from '../../core/util/index.js';
import type { RepoPaths } from './locate.js';
import { validRefName, type GitRunner } from './runner.js';

export const MAX_REFS = 20_000;
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const REF_ROOTS = ['refs/heads', 'refs/remotes', 'refs/tags'] as const;

export interface MirroredRefs {
  /** Symbolic target (`refs/heads/main`) or a bare oid for a detached HEAD; null when HEAD is unreadable. */
  head: { ref: string | null; oid: string | null };
  refs: Map<string, string>;
  truncated: boolean;
}

function readBounded(file: string, max: number): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > max) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null; // missing: the ref or file is simply not there
  }
}

/** HEAD, packed-refs and loose refs of the project, validated. Pure file reads; no git. */
export function readRefs(paths: RepoPaths): MirroredRefs {
  const refs = new Map<string, string>();
  let truncated = false;
  const packed = readBounded(path.join(paths.commonDir, 'packed-refs'), 16 * 1024 * 1024);
  for (const line of (packed ?? '').split('\n')) {
    if (line === '' || line[0] === '#' || line[0] === '^') continue;
    const sp = line.indexOf(' ');
    const oid = line.slice(0, sp);
    const name = line.slice(sp + 1).trim();
    if (!OID.test(oid) || !name.startsWith('refs/') || !validRefName(name) || name.startsWith('refs/replace/'))
      continue;
    if (refs.size >= MAX_REFS) {
      truncated = true;
      break;
    }
    refs.set(name, oid);
  }
  const walk = (dir: string, prefix: string): void => {
    if (truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // the folder is not there (no tags yet)
    }
    for (const e of entries) {
      const name = prefix + '/' + e.name;
      // Links are never followed: only plain folders and files.
      if (e.isDirectory()) walk(path.join(dir, e.name), name);
      else if (e.isFile()) {
        if (refs.size >= MAX_REFS) {
          truncated = true;
          return;
        }
        if (!validRefName(name)) continue;
        const value = readBounded(path.join(dir, e.name), 256)?.trim();
        if (value && OID.test(value)) refs.set(name, value);
      }
    }
  };
  for (const root of REF_ROOTS) {
    try {
      assertNoLinks(paths.commonDir, path.join(paths.commonDir, root));
    } catch {
      continue; // a link in place of the folder: its refs are skipped
    }
    walk(path.join(paths.commonDir, root), root);
  }
  const headText = readBounded(path.join(paths.gitDir, 'HEAD'), 1024)?.trim() ?? '';
  const sym = /^ref:\s*(refs\/\S+)$/.exec(headText);
  const head: MirroredRefs['head'] =
    sym && validRefName(sym[1])
      ? { ref: sym[1], oid: refs.get(sym[1]) ?? null }
      : OID.test(headText)
        ? { ref: null, oid: headText }
        : { ref: null, oid: null };
  return { head, refs, truncated };
}

function writeIfChanged(file: string, text: string): void {
  try {
    if (fs.readFileSync(file, 'utf8') === text) return;
  } catch {
    // not there yet
  }
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export class ShadowRepo {
  readonly dir: string;
  private ready = false;

  constructor(
    storage: string,
    readonly projectDir: string,
  ) {
    const id = crypto.createHash('sha1').update(path.resolve(projectDir).toLowerCase()).digest('hex').slice(0, 16);
    this.dir = path.join(storage, id, 'shadow.git');
  }

  /** Creates the bare repository once, then points it at the project's objects and copies its refs. */
  async sync(runner: GitRunner, paths: RepoPaths): Promise<MirroredRefs> {
    if (!this.ready || !fs.existsSync(path.join(this.dir, 'HEAD'))) {
      fs.mkdirSync(path.dirname(this.dir), { recursive: true });
      if (!fs.existsSync(path.join(this.dir, 'HEAD')))
        await runner.ok(['init', '--bare', '--quiet', '--template=', this.dir], { cwd: path.dirname(this.dir) });
      this.ready = true;
    }
    const alternates = paths.objects.map((o) => o.replace(/\\/g, '/')).join('\n') + '\n';
    fs.mkdirSync(path.join(this.dir, 'objects', 'info'), { recursive: true });
    writeIfChanged(path.join(this.dir, 'objects', 'info', 'alternates'), alternates);
    const mirrored = readRefs(paths);
    const lines = [...mirrored.refs.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, o]) => o + ' ' + n);
    writeIfChanged(
      path.join(this.dir, 'packed-refs'),
      '# pack-refs with: sorted\n' + lines.join('\n') + (lines.length ? '\n' : ''),
    );
    const head = mirrored.head.ref ? 'ref: ' + mirrored.head.ref : (mirrored.head.oid ?? 'ref: refs/heads/main');
    writeIfChanged(path.join(this.dir, 'HEAD'), head + '\n');
    // A shallow clone: the grafts file, oids only.
    const shallow = readBounded(path.join(paths.commonDir, 'shallow'), 1024 * 1024);
    const shallowFile = path.join(this.dir, 'shallow');
    if (shallow !== null) {
      const oids = shallow
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => OID.test(l))
        .slice(0, 10_000);
      writeIfChanged(shallowFile, oids.join('\n') + (oids.length ? '\n' : ''));
    } else if (fs.existsSync(shallowFile)) fs.rmSync(shallowFile);
    // Ignore patterns (text only).
    const exclude = readBounded(path.join(paths.commonDir, 'info', 'exclude'), 256 * 1024);
    fs.mkdirSync(path.join(this.dir, 'info'), { recursive: true });
    writeIfChanged(path.join(this.dir, 'info', 'exclude'), exclude ?? '');
    return mirrored;
  }
}
