// Parsers for what git prints. Everything here is guest text (the repo is the sandbox's), so every string is cleaned
// of control characters and cut to a limit, every list is capped, and nothing is evaluated.
import { plainText } from '../../core/util/index.js';
import {
  MAX_DIFF_LINES,
  MAX_LINE_CHARS,
  type BlameLine,
  type DiffFile,
  type DiffHunk,
  type DiffLine,
} from '../../app/kernel/code.js';

/** Guest text made safe to print and cut to `max` characters. */
export function clean(text: string, max = MAX_LINE_CHARS): string {
  const safe = plainText(text);
  return safe.length > max ? safe.slice(0, max) : safe;
}

export type ChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'typechange';

export interface LogEntry {
  oid: string;
  parents: string[];
  author: string;
  email: string;
  when: number;
  subject: string;
  refs: string[];
}

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
export function isOid(s: string): boolean {
  return OID.test(s);
}

/** `log -z --format=%H%x00%P%x00%an%x00%ae%x00%at%x00%s%x00%D`: seven NUL-separated fields per commit. */
export function parseLog(raw: string, cap = 501): LogEntry[] {
  const parts = raw.split('\0');
  const out: LogEntry[] = [];
  // Records follow each other; the first field of a record may start with a newline git adds between them.
  for (let i = 0; i + 6 < parts.length && out.length < cap; i += 7) {
    const oid = parts[i].replace(/^\n+/, '');
    if (!isOid(oid)) break;
    out.push({
      oid,
      parents: parts[i + 1].split(' ').filter(isOid).slice(0, 8),
      author: clean(parts[i + 2], 200),
      email: clean(parts[i + 3], 200),
      when: Number.parseInt(parts[i + 4], 10) || 0,
      subject: clean(parts[i + 5]),
      refs: parts[i + 6]
        .split(', ')
        .map((r) => clean(r.replace(/^HEAD -> /, ''), 200))
        .filter(Boolean)
        .slice(0, 30),
    });
  }
  return out;
}

export interface StatusEntry {
  path: string;
  oldPath?: string;
  kind: ChangeKind;
}
export interface ParsedStatus {
  staged: StatusEntry[];
  unstaged: StatusEntry[];
  untracked: string[];
  conflicted: string[];
  branch: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  truncated: boolean;
}

function kindOf(code: string): ChangeKind | null {
  switch (code) {
    case 'A':
      return 'added';
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
    case 'C':
      return 'renamed';
    case 'T':
      return 'typechange';
    default:
      return null;
  }
}

/** `status --porcelain=v2 -z --branch`: header lines and one NUL-terminated record per entry. */
export function parseStatusV2(raw: string, maxEntries = 2000): ParsedStatus {
  const result: ParsedStatus = {
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    branch: null,
    head: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    truncated: false,
  };
  const records = raw.split('\0');
  let count = 0;
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec) continue;
    if (rec.startsWith('# ')) {
      const [, key, ...rest] = rec.split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') result.head = isOid(value) ? value : null;
      else if (key === 'branch.head') result.branch = value === '(detached)' ? null : clean(value, 256);
      else if (key === 'branch.upstream') result.upstream = clean(value, 256);
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) {
          result.ahead = Number(m[1]);
          result.behind = Number(m[2]);
        }
      }
      continue;
    }
    if (count >= maxEntries) {
      result.truncated = true;
      break;
    }
    const type = rec[0];
    if (type === '?') {
      result.untracked.push(clean(rec.slice(2), 1024));
      count++;
    } else if (type === '1') {
      // 1 XY sub mH mI mW hH hI path
      const f = rec.split(' ');
      const xy = f[1] ?? '..';
      const p = clean(f.slice(8).join(' '), 1024);
      const staged = kindOf(xy[0]);
      const unstaged = kindOf(xy[1]);
      if (staged) result.staged.push({ path: p, kind: staged });
      if (unstaged) result.unstaged.push({ path: p, kind: unstaged });
      count++;
    } else if (type === '2') {
      // 2 XY sub mH mI mW hH hI Xscore path <NUL> origPath
      const f = rec.split(' ');
      const xy = f[1] ?? '..';
      const p = clean(f.slice(9).join(' '), 1024);
      const old = clean(records[++i] ?? '', 1024);
      const staged = kindOf(xy[0]);
      const unstaged = kindOf(xy[1]);
      if (staged) result.staged.push({ path: p, oldPath: old, kind: staged });
      if (unstaged) result.unstaged.push({ path: p, oldPath: old, kind: unstaged });
      count++;
    } else if (type === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      result.conflicted.push(clean(rec.split(' ').slice(10).join(' '), 1024));
      count++;
    }
  }
  return result;
}

export interface NumstatEntry {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  binary: boolean;
}

/** `diff --numstat -z`: `adds\tdels\tpath\0`, a rename is `adds\tdels\t\0old\0new\0`. */
export function parseNumstat(raw: string, cap = 2000): NumstatEntry[] {
  const parts = raw.split('\0');
  const out: NumstatEntry[] = [];
  for (let i = 0; i < parts.length && out.length < cap; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i].replace(/^\n+/, ''));
    if (!m) continue;
    const binary = m[1] === '-';
    const entry: NumstatEntry = {
      path: clean(m[3], 1024),
      additions: binary ? 0 : Number(m[1]),
      deletions: binary ? 0 : Number(m[2]),
      binary,
    };
    if (m[3] === '') {
      entry.oldPath = clean(parts[i + 1] ?? '', 1024);
      entry.path = clean(parts[i + 2] ?? '', 1024);
      i += 2;
    }
    out.push(entry);
  }
  return out;
}

/** The path of a `diff --git` side or a ---/+++ line: git quotes odd names; with core.quotePath=false only escapes. */
function unquote(p: string): string {
  if (!p.startsWith('"')) return p;
  return p
    .slice(1, -1)
    .replace(/\\([0-7]{3}|.)/g, (_m, c: string) =>
      /^[0-7]{3}$/.test(c) ? String.fromCharCode(parseInt(c, 8)) : c === 'n' ? '\n' : c === 't' ? '\t' : c,
    );
}

function stripPrefix(p: string): string {
  const u = unquote(p);
  return /^[ab]\//.test(u) ? u.slice(2) : u;
}

/** A unified diff as `git diff`/`show --patch` print it (several files). Bounded: 5000 lines per file. */
export function parseUnifiedDiff(raw: string, maxFiles = 300): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  let lineCount = 0;
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (files.length >= maxFiles) break;
      const m = /^diff --git (.+) (.+)$/.exec(line);
      const p = m ? stripPrefix(m[2]) : '';
      file = {
        path: clean(p, 1024),
        status: 'modified',
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
        truncated: false,
      };
      files.push(file);
      hunk = null;
      lineCount = 0;
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (line.startsWith('new file mode')) file.status = 'added';
      else if (line.startsWith('deleted file mode')) file.status = 'deleted';
      else if (line.startsWith('old mode') || line.startsWith('new mode')) file.status = 'typechange';
      else if (line.startsWith('rename from ')) {
        file.status = 'renamed';
        file.oldPath = clean(unquote(line.slice(12)), 1024);
      } else if (line.startsWith('rename to ')) file.path = clean(unquote(line.slice(10)), 1024);
      else if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) file.binary = true;
      else if (line.startsWith('+++ ') && line !== '+++ /dev/null') file.path = clean(stripPrefix(line.slice(4)), 1024);
      else if (line.startsWith('--- ') && line !== '--- /dev/null' && file.status === 'deleted')
        file.path = clean(stripPrefix(line.slice(4)), 1024);
    }
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (h) {
      hunk = {
        oldStart: Number(h[1]),
        oldLines: h[2] === undefined ? 1 : Number(h[2]),
        newStart: Number(h[3]),
        newLines: h[4] === undefined ? 1 : Number(h[4]),
        header: clean(line),
        lines: [],
      };
      oldNo = hunk.oldStart;
      newNo = hunk.newStart;
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith('\\')) {
      const last = hunk.lines[hunk.lines.length - 1];
      if (last) last.noEol = true;
      continue;
    }
    const c = line[0];
    if (c !== '+' && c !== '-' && c !== ' ') continue;
    if (c === '+') file.additions++;
    else if (c === '-') file.deletions++;
    if (lineCount >= MAX_DIFF_LINES) {
      file.truncated = true;
      continue;
    }
    lineCount++;
    const text = clean(line.slice(1));
    const entry: DiffLine =
      c === '+'
        ? { kind: 'add', text, newNo: newNo++ }
        : c === '-'
          ? { kind: 'del', text, oldNo: oldNo++ }
          : { kind: 'context', text, oldNo: oldNo++, newNo: newNo++ };
    hunk.lines.push(entry);
  }
  return files;
}

/** `blame --porcelain`: one block per line; details only the first time a commit shows. */
export function parseBlamePorcelain(raw: string, maxLines = 20000): { lines: string[]; blame: BlameLine[] } {
  const commits = new Map<string, BlameLine>();
  const lines: string[] = [];
  const blame: BlameLine[] = [];
  let current: BlameLine | null = null;
  for (const line of raw.split('\n')) {
    if (lines.length >= maxLines) break;
    if (line.startsWith('\t')) {
      lines.push(clean(line.slice(1)));
      if (current) blame.push(current);
      continue;
    }
    const head = /^([0-9a-f]{40}|[0-9a-f]{64}) \d+ \d+/.exec(line);
    if (head) {
      current = commits.get(head[1]) ?? { oid: head[1], author: '', when: 0, subject: '' };
      commits.set(head[1], current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('author ')) current.author = clean(line.slice(7), 200);
    else if (line.startsWith('author-time ')) current.when = Number.parseInt(line.slice(12), 10) || 0;
    else if (line.startsWith('summary ')) current.subject = clean(line.slice(8));
  }
  return { lines, blame };
}

export interface TreeEntry {
  name: string;
  kind: 'file' | 'folder' | 'link' | 'submodule';
  size?: number;
}

/** `ls-tree -z -l`: `mode type oid size\tname\0`. */
export function parseLsTree(raw: string, cap = 5000): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const rec of raw.split('\0')) {
    if (out.length >= cap) break;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, , size] = rec.slice(0, tab).split(/\s+/);
    const name = clean(
      rec
        .slice(tab + 1)
        .split('/')
        .pop() ?? '',
      255,
    );
    if (!name) continue;
    const kind = type === 'tree' ? 'folder' : type === 'commit' ? 'submodule' : mode === '120000' ? 'link' : 'file';
    out.push(kind === 'file' && size && size !== '-' ? { name, kind, size: Number(size) } : { name, kind });
  }
  return out;
}

/** A git config file: only what the host needs, `[section "sub"] key = value`, `include` ignored. */
export interface ConfigIni {
  /** `section.sub.key` (section and key lower-cased, the subsection as written) -> the last value. */
  values: Map<string, string>;
  /** An include or includeIf was seen (its file is not read). */
  includes: boolean;
}

export const MAX_CONFIG_BYTES = 256 * 1024;

export function parseConfigIni(text: string, wanted: (key: string) => boolean): ConfigIni {
  const values = new Map<string, string>();
  let includes = false;
  let section = '';
  let sub = '';
  for (const raw of text.slice(0, MAX_CONFIG_BYTES).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const head = /^\[\s*([A-Za-z0-9.-]{1,64})(?:\s+"((?:[^"\\]|\\.){0,256})")?\s*\]\s*(.*)$/.exec(line);
    let body = line;
    if (head) {
      section = head[1].toLowerCase();
      sub = head[2] === undefined ? '' : head[2].replace(/\\(.)/g, '$1');
      if (section === 'include' || section === 'includeif') includes = true;
      body = head[3].trim();
      if (!body) continue;
    }
    const kv = /^([A-Za-z][A-Za-z0-9-]{0,63})\s*(?:=\s*(.*))?$/.exec(body);
    if (!kv || !section) continue;
    const key = section + (sub ? '.' + sub : '') + '.' + kv[1].toLowerCase();
    if (!wanted(key)) continue;
    let value = (kv[2] ?? 'true').trim();
    // A trailing comment outside quotes.
    if (!value.startsWith('"')) value = value.replace(/\s+[#;].*$/, '');
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    values.set(key, value.replace(/\\(.)/g, '$1').slice(0, 2048));
  }
  return { values, includes };
}
