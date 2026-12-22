// Puts the link shim (sandbox/csharp/LinkShim.cs) into an MSVC tree and keeps it right on every boot. Pure of the
// guest runtime (the build of the shim is passed in), so the self-test runs it on fake trees. In each
// VC\Tools\MSVC\<version>\bin\Host*\<arch> folder:
//   link.exe, lib.exe             the shim
//   link.real.exe, lib.real.exe   Microsoft's own
//   sandbox-real\                 a copy of Microsoft's own under their own names, with the DLLs they load. Unreal
//                                 Build Accelerator picks its rules by the program's file name, and there the linker
//                                 finds its DLLs only beside itself. UBA runs 64-bit programs only: Hostx64 only.
//   link.shim.json                written last: what the three above were made from
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { errMsg } from '../../../core/util/errors.js';
import { readValid, writeJsonAtomicAsync } from '../../../shared/io/json.js';
import { exists } from '../../runtime/fs.js';

const TOOLS = ['link', 'lib'] as const;
const STAMP = 'link.shim.json';
export const REAL_FOLDER = 'sandbox-real';
/** `source` the shim's source hash, `shim` the installed file's hash, `real` what sandbox-real\ was copied from. */
const StampSchema = z.object({ source: z.string(), shim: z.string(), real: z.string() });
type Stamp = z.output<typeof StampSchema>;

export interface ShimSource {
  /** Changes when the shim's source does. */
  readonly source: string;
  /** Compiles it and gives the exe; only called when a folder needs it. */
  readonly build: () => Promise<string>;
  readonly warn: (message: string) => void;
}

/**
 * installed / current: every folder has this shim. older: it could not be built, and the folders have an earlier one
 * that works. removed: it could not be built, and at least one folder has Microsoft's own linker. failed: a folder
 * could not be changed. skipped: no linker in this tree.
 */
export type ShimState = 'installed' | 'current' | 'older' | 'removed' | 'failed' | 'skipped';

async function hashOf(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Every <root>\VC\Tools\MSVC\<version>\bin\Host*\<arch> folder that holds a link.exe or link.real.exe. */
export async function linkerFolders(msvcRoot: string): Promise<string[]> {
  const versions = path.join(msvcRoot, 'VC', 'Tools', 'MSVC');
  const found: string[] = [];
  const list = async (dir: string): Promise<string[]> => {
    try {
      return (await fs.promises.readdir(dir, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return []; // no such folder: this tree has no MSVC of that kind
    }
  };
  for (const version of await list(versions)) {
    const bin = path.join(versions, version, 'bin');
    for (const host of (await list(bin)).filter((n) => /^host/i.test(n))) {
      for (const target of await list(path.join(bin, host))) {
        const dir = path.join(bin, host, target);
        if (exists(path.join(dir, 'link.exe')) || exists(path.join(dir, 'link.real.exe'))) found.push(dir);
      }
    }
  }
  return found;
}

/** Whether a program's headers say 64-bit: Unreal Build Accelerator crashes any other shim before it runs. */
async function isX64(file: string): Promise<boolean> {
  const bytes = await fs.promises.readFile(file);
  return bytes.readUInt16LE(bytes.readUInt32LE(0x3c) + 4) === 0x8664;
}

/**
 * What an exe is, from its headers: every shim is a .NET program and Microsoft's linker is not, so no shim of any
 * version passes for the real one. A file that is no whole program (zeros, cut off) is neither.
 */
export async function kindOf(file: string): Promise<'real' | 'shim' | 'damaged' | 'missing'> {
  if (!exists(file)) return 'missing';
  const handle = await fs.promises.open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    const head = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const pe = bytesRead >= 64 && head.toString('latin1', 0, 2) === 'MZ' ? head.readUInt32LE(0x3c) : 0;
    if (!pe || pe + 24 > bytesRead || head.toString('latin1', pe, pe + 4) !== 'PE\0\0') return 'damaged';
    const optional = pe + 24;
    const sections = optional + head.readUInt16LE(pe + 20);
    const count = head.readUInt16LE(pe + 6);
    if (!count || sections + count * 40 > bytesRead) return 'damaged';
    for (let at = sections; at < sections + count * 40; at += 40)
      if (head.readUInt32LE(at + 16) + head.readUInt32LE(at + 20) > size) return 'damaged';
    // The .NET header is data directory 14, after 96 (PE32) or 112 (PE32+) bytes.
    const net = optional + (head.readUInt16LE(optional) === 0x20b ? 112 : 96) + 14 * 8;
    return net + 4 <= sections && head.readUInt32LE(net) !== 0 ? 'shim' : 'real';
  } finally {
    await handle.close();
  }
}

/**
 * Copies next to the target, checks the copy, and swaps by delete + rename (mapped folders refuse rename-over). A
 * program that is running cannot be deleted: then this throws and the old file is still whole.
 */
async function replaceFile(from: string, to: string): Promise<void> {
  const tmp = to + '.new';
  try {
    await fs.promises.copyFile(from, tmp);
    if ((await hashOf(tmp)) !== (await hashOf(from))) throw new Error('the copy of ' + from + ' is damaged');
    await fs.promises.rm(to, { force: true });
    await fs.promises.rename(tmp, to);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined); // the first error is the one to report
    throw e;
  }
}

/** Programs the linker starts from its own folder. */
const HELPER_EXES = /^(cvtres|mspdbsrv)\.exe$/i;
/** DLLs only the compiler loads (40 MB of 70). An unknown one is copied. */
const COMPILER_DLLS =
  /^(c1|c1xx|atlprov|d3dcompiler_47|ConcurrencyCheck|CppBuildInsights|CppCoreCheck|EnumIndex|EspXEngine|HResultCheck|KernelTraceControl|SecurityChecks|VariantClear|Newtonsoft\..*|Microsoft\..*|System\..*)\.dll$/i;

interface RealFile {
  readonly from: string;
  /** Path inside sandbox-real\. */
  readonly to: string;
  readonly size: number;
  readonly mtime: number;
}

/** What sandbox-real\ must hold. */
async function realFiles(dir: string): Promise<RealFile[]> {
  const wanted: { from: string; to: string }[] = [];
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!/^\d{4}$/.test(e.name)) continue; // the messages: 1033, ...
      for (const name of await fs.promises.readdir(path.join(dir, e.name)))
        if (/\.dll$/i.test(name)) wanted.push({ from: path.join(e.name, name), to: path.join(e.name, name) });
    } else if (HELPER_EXES.test(e.name) || (/\.dll$/i.test(e.name) && !COMPILER_DLLS.test(e.name)))
      wanted.push({ from: e.name, to: e.name });
  }
  for (const name of TOOLS)
    if (exists(path.join(dir, name + '.real.exe'))) wanted.push({ from: name + '.real.exe', to: name + '.exe' });
  const files = await Promise.all(
    wanted.map(async (w): Promise<RealFile> => {
      const stat = await fs.promises.stat(path.join(dir, w.from));
      return { ...w, size: stat.size, mtime: Math.trunc(stat.mtimeMs) };
    }),
  );
  return files.sort((a, b) => (a.to < b.to ? -1 : 1));
}

/** Brings sandbox-real\ up to date; gives what it was made from. Files are copied only when that changed or one lacks. */
async function syncRealFolder(dir: string, stamped: string | undefined): Promise<{ real: string; changed: boolean }> {
  const files = await realFiles(dir);
  const real = crypto
    .createHash('sha256')
    .update(files.map((f) => f.to + '|' + f.size + '|' + f.mtime).join('\n'))
    .digest('hex');
  const target = path.join(dir, REAL_FOLDER);
  const whole = async (f: RealFile): Promise<boolean> =>
    fs.promises.stat(path.join(target, f.to)).then(
      (s) => s.size === f.size,
      () => false, // not there
    );
  let changed = false;
  for (const f of files) {
    if (stamped === real && (await whole(f))) continue;
    await fs.promises.mkdir(path.dirname(path.join(target, f.to)), { recursive: true });
    await replaceFile(path.join(dir, f.from), path.join(target, f.to));
    changed = true;
  }
  return { real, changed };
}

/** Whether both tools in this folder are the shim this stamp was written for. */
async function holdsStamped(dir: string, stamp: Stamp | null): Promise<boolean> {
  if (!stamp) return false;
  let any = false;
  for (const name of TOOLS) {
    const exe = path.join(dir, name + '.exe');
    if (!exists(exe)) {
      if (exists(path.join(dir, name + '.real.exe'))) return false;
      continue;
    }
    if ((await hashOf(exe)) !== stamp.shim) return false;
    any = true;
  }
  return any;
}

/** Keeps a real tool found under its own name (a fresh tree, or a Visual Studio update) as <name>.real.exe. */
async function keepReal(dir: string, name: string): Promise<boolean> {
  const exe = path.join(dir, name + '.exe');
  const real = path.join(dir, name + '.real.exe');
  const kind = await kindOf(exe);
  if (kind === 'real') {
    await replaceFile(exe, real);
    return true;
  }
  const kept = await kindOf(real);
  if (kept === 'real') return true;
  if (kind === 'missing' && kept === 'missing') return false; // this folder never had the tool
  throw new Error("Microsoft's own " + name + '.exe is missing or damaged; Visual Studio must be installed again');
}

async function installIn(dir: string, shim: string, source: string, stamp: Stamp | null): Promise<void> {
  const tools: string[] = [];
  for (const name of TOOLS) if (await keepReal(dir, name)) tools.push(name);
  const real = isHostX64(dir) ? (await syncRealFolder(dir, stamp?.real)).real : '';
  // The shim goes in last: until then the folder works as it did.
  for (const name of tools) await replaceFile(shim, path.join(dir, name + '.exe'));
  await writeJsonAtomicAsync(path.join(dir, STAMP), { source, shim: await hashOf(shim), real } satisfies Stamp);
}

/** Microsoft's own tools under their own names again, for a folder whose shim is not known to work. */
async function putRealBack(dir: string): Promise<void> {
  for (const name of TOOLS) {
    const exe = path.join(dir, name + '.exe');
    const real = path.join(dir, name + '.real.exe');
    if ((await kindOf(exe)) !== 'real' && (await kindOf(real)) === 'real') await replaceFile(real, exe);
  }
}

const isHostX64 = (dir: string): boolean => /^hostx64$/i.test(path.basename(path.dirname(dir)));

/**
 * Makes every linker folder of this MSVC tree right. A folder that is right costs a few reads and no build, so later
 * boots pay almost nothing. When the shim cannot be built, a shim from before this layout (it damages Unreal builds)
 * is taken out again.
 */
export async function installShim(msvcRoot: string, shim: ShimSource): Promise<ShimState> {
  const dirs = await linkerFolders(msvcRoot);
  if (!dirs.length) return 'skipped';
  const states = new Set<ShimState>();
  let built: { exe: string } | { error: string } | null = null;
  for (const dir of dirs) {
    try {
      const stamp = readValid(StampSchema, path.join(dir, STAMP));
      const works = await holdsStamped(dir, stamp);
      if (stamp && works && stamp.source === shim.source) {
        const { real, changed } = isHostX64(dir)
          ? await syncRealFolder(dir, stamp.real)
          : { real: stamp.real, changed: false };
        if (real !== stamp.real) await writeJsonAtomicAsync(path.join(dir, STAMP), { ...stamp, real });
        states.add(changed ? 'installed' : 'current');
        continue;
      }
      built ??= await shim.build().then(
        async (exe) => ((await isX64(exe)) ? { exe } : { error: 'the build is not a 64-bit program' }),
        (e: unknown) => ({ error: errMsg(e) }),
      );
      if ('exe' in built) {
        await installIn(dir, built.exe, shim.source, stamp);
        states.add('installed');
      } else if (works) states.add('older');
      else {
        states.add('removed'); // also when putting it back fails: the summary must not promise a working shim
        await putRealBack(dir);
      }
    } catch (e) {
      states.add('failed');
      shim.warn('link shim: not installed in ' + dir + ' (' + errMsg(e) + ')');
    }
  }
  if (built && 'error' in built) shim.warn('link shim: could not be built (' + built.error + ')');
  // The worst state speaks for the tree.
  return (['removed', 'failed', 'older', 'installed', 'current'] as const).find((s) => states.has(s)) ?? 'skipped';
}

const DAMAGE =
  'links into mapped folders (the workspace) can leave files full of zeros. Build into C:\\nvm\\work\\<project>, or restart the sandbox to try again';

/** The line for the agent's summary; null when there is no linker. */
export function shimSummary(state: ShimState): string | null {
  switch (state) {
    case 'skipped':
      return null;
    case 'installed':
    case 'current':
      return "MSVC linking: through the sandbox's link shim (link.exe writes empty files into mapped folders)";
    case 'older':
      return "MSVC linking: through an earlier version of the sandbox's link shim (the new one could not be built)";
    case 'removed':
      return "MSVC linking: WARNING, the link shim could not be built, so link.exe is Microsoft's own: " + DAMAGE;
    case 'failed':
      return 'MSVC linking: WARNING, the link shim is not in every MSVC folder (see the boot log): ' + DAMAGE;
  }
}
