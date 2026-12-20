// What goes on the build disk (docs/design/build-disk-2026-12.md): which folders of a project are build outputs, where
// each lives on the disk, and the settings the host hands over. Pure (no runtime imports): the self-test imports it.
import path from 'node:path';
import { z } from 'zod';

/** The fixed places: the image is the host's mapped folder, the disk is mounted at C:\BuildDisk. */
export const BUILD_DISK = {
  image: 'C:\\AgentBuildDisk\\build.disk',
  mount: 'C:\\BuildDisk',
} as const;

export interface DiskPaths {
  readonly image: string;
  readonly mount: string;
}

/** `storage.buildDisk` as session.json carries it (`copyBinaries` is the host's; absent: Binaries are copied back). */
export const BuildDiskSettingsSchema = z.object({
  maxGb: z.number().int().min(16).max(2048),
  minFreeGb: z.number().int().min(5).max(500),
  folders: z.array(z.string().max(200)).max(64).default([]),
  copyBinaries: z.boolean().default(true),
});
export type BuildDiskSettings = z.output<typeof BuildDiskSettingsSchema>;

/** The settings from a session.json value (null or missing: the build disk is off). */
export function buildDiskSettings(raw: unknown): BuildDiskSettings | null {
  if (raw === null || raw === undefined) return null;
  const parsed = BuildDiskSettingsSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** A name in a project folder: what `listing` returns for a directory. */
export interface DirEntry {
  readonly name: string;
  readonly dir: boolean;
}
/** A folder's entries, null when it cannot be read. */
export type ListDir = (dir: string) => Promise<readonly DirEntry[] | null>;

export type FolderKind = 'binaries' | 'other';

export interface OutputFolder {
  /** Relative to the project root, backslashes. */
  readonly rel: string;
  readonly kind: FolderKind;
}

const NEVER = new Set(['.git', 'source', 'content', 'config']);
const EXTRA_NAME = /^[A-Za-z0-9._-]+(\\[A-Za-z0-9._-]+){0,3}$/;
const MAX_READS = 2000;
const MAX_PLUGIN_DEPTH = 4;

/** Whether a relative folder may be bound at all: never empty, absolute, `..`, `.git`, Source, Content or Config. */
export function isAllowed(rel: string): boolean {
  if (!rel || path.win32.isAbsolute(rel) || /^[\\/]/.test(rel) || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split(/[\\/]/);
  return parts.every((p) => p !== '' && p !== '.' && p !== '..' && !NEVER.has(p.toLowerCase()));
}

/** Whether a relative folder is a validated extra name (`storage.buildDisk.folders`). */
export function isExtraName(rel: string): boolean {
  return EXTRA_NAME.test(rel) && isAllowed(rel);
}

/** FNV-1a over the lower-cased path's UTF-16 units, 8 hex digits: the same hash as CargoShim.TargetOf. */
export function fnv1a(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
  return hash.toString(16).padStart(8, '0');
}

/** `C:\BuildDisk\p\<leaf>-<hash of the lower-cased guest path>\<rel>`: stable for a project path. */
export function diskFolder(mount: string, projectGuestPath: string, rel: string): string {
  const full = projectGuestPath.replace(/[\\/]+$/, '').toLowerCase();
  const leaf = (path.win32.basename(full) || 'project').replace(/[^a-z0-9._-]/g, '_').slice(0, 48);
  return path.win32.join(mount, 'p', leaf + '-' + fnv1a(full), rel);
}

const UPLUGIN = /\.uplugin$/i;
const UPROJECT = /\.uproject$/i;

async function unrealFolders(root: string, entries: readonly DirEntry[], list: ListDir, reads: { n: number }) {
  const found: OutputFolder[] = [
    { rel: 'Intermediate', kind: 'other' },
    { rel: 'Binaries', kind: 'binaries' },
    { rel: 'DerivedDataCache', kind: 'other' },
  ];
  const named = (name: string): boolean => entries.some((e) => e.dir && e.name.toLowerCase() === name);
  // Saved\Cooked and the rest: only below a Saved folder that exists (nothing is created on the share).
  if (named('saved'))
    for (const sub of ['Cooked', 'StagedBuilds', 'ShaderDebugInfo'])
      found.push({ rel: 'Saved\\' + sub, kind: 'other' });
  const plugins = entries.find((e) => e.dir && e.name.toLowerCase() === 'plugins');
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (reads.n++ >= MAX_READS) return;
    const here = await list(path.win32.join(root, rel));
    if (!here) return;
    if (here.some((e) => !e.dir && UPLUGIN.test(e.name))) {
      found.push({ rel: rel + '\\Intermediate', kind: 'other' });
      // A plugin that ships only binaries (a Fab code plugin) keeps them.
      if (here.some((e) => e.dir && e.name.toLowerCase() === 'source'))
        found.push({ rel: rel + '\\Binaries', kind: 'binaries' });
      return;
    }
    if (depth >= MAX_PLUGIN_DEPTH) return;
    for (const e of here)
      if (e.dir && !e.name.startsWith('.') && !/^(binaries|intermediate|source|content|resources)$/i.test(e.name))
        await walk(rel + '\\' + e.name, depth + 1);
  };
  if (plugins) await walk(plugins.name, 0);
  return found;
}

/**
 * The folders of a project to keep on the disk: for an Unreal project (a *.uproject in its root) its build outputs and
 * those of its code plugins, plus the validated extra names that exist in the root. Bounded: at most 2 000 directory
 * reads. Whether a folder holds git-tracked files is the caller's check.
 */
export async function outputFolders(root: string, list: ListDir, extra: readonly string[]): Promise<OutputFolder[]> {
  const entries = await list(root);
  if (!entries) return [];
  const reads = { n: 1 };
  const found: OutputFolder[] = [];
  if (entries.some((e) => !e.dir && UPROJECT.test(e.name)))
    found.push(...(await unrealFolders(root, entries, list, reads)));
  for (const name of extra) {
    if (!isExtraName(name)) continue;
    const parts = name.split('\\');
    let level: readonly DirEntry[] | null = entries;
    let ok = true;
    for (let i = 0; i < parts.length && ok; i++) {
      const hit: DirEntry | undefined = level?.find((e) => e.dir && e.name.toLowerCase() === parts[i].toLowerCase());
      if (!hit) ok = false;
      else if (i < parts.length - 1) {
        if (reads.n++ >= MAX_READS) ok = false;
        else level = await list(path.win32.join(root, ...parts.slice(0, i + 1)));
      }
    }
    if (ok) found.push({ rel: name, kind: 'other' });
  }
  const seen = new Set<string>();
  return found.filter((f) => {
    const key = f.rel.toLowerCase();
    if (seen.has(key) || !isAllowed(f.rel)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * A project path as the file system sees it: a subst drive (F:) is C:\Mirror\F, and the bind filter works on that
 * spelling. Other paths stay as they are.
 */
export function realPath(project: string, subst: readonly { letter: string; target: string }[]): string {
  const hit = subst.find((s) => project.toLowerCase().startsWith(s.letter.toLowerCase() + ':\\'));
  return hit ? path.win32.join(hit.target, project.slice(3)) : project;
}
