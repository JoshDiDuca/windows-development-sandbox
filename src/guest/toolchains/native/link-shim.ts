// MSVC's link.exe and lib.exe leave files full of zeros when they write onto a mapped folder (the workspace share).
// This puts sandbox/csharp/LinkShim.cs in their place inside the sandbox's own MSVC copies (the saved Visual Studio and
// the portable tools\msvc, both on the data disk, never the PC's): the real ones are kept as link.real.exe and
// lib.real.exe beside them, and the shim links locally and copies the results back (see LinkShim.cs).
// Every MSBuild, CMake, setuptools and UnrealBuildTool run calls link.exe by full path, so only swapping the file
// reaches them all.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { readValid, writeJsonAtomicAsync } from '../../../shared/io/json.js';
import { exists } from '../../runtime/fs.js';
import { ensureCompiledAsync } from '../../runtime/csc.js';
import { warn } from '../../runtime/log.js';
import { errMsg } from '../../../core/util/errors.js';
import type { ToolEnv } from '../tool-env.js';

const TOOLS = ['link', 'lib'] as const;
const STAMP = 'link.shim.json';
const StampSchema = z.object({ shimHash: z.string(), realHash: z.string() });

export const LINK_SHIM_SUMMARY =
  "MSVC linking: through the sandbox's link shim (link.exe writes empty files into mapped folders)";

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

/** Copies next to the target and swaps by delete + rename (mapped folders refuse rename-over). */
async function replaceFile(from: string, to: string): Promise<void> {
  const tmp = to + '.new';
  await fs.promises.copyFile(from, tmp);
  await fs.promises.rm(to, { force: true });
  await fs.promises.rename(tmp, to);
}

/** A string only the shim holds (UTF-16, as C# stores it): csc output differs on every build, so a hash cannot say. */
const SHIM_MARK = Buffer.from('AGENT_LINK_SHIM_BASE', 'utf16le');

async function isShim(file: string): Promise<boolean> {
  return (await fs.promises.readFile(file)).includes(SHIM_MARK);
}

/**
 * Puts the shim in as link.exe and lib.exe in every linker folder of this MSVC tree. Idempotent. A link.exe that is not
 * the shim is a real one (new, or put back by a Visual Studio update): it is kept as link.real.exe, then the shim goes
 * over it. The real file is copied first and link.exe overwritten last, so an interrupted run loses nothing.
 */
export async function installLinkShim(msvcRoot: string): Promise<'installed' | 'current' | 'skipped'> {
  const dirs = await linkerFolders(msvcRoot);
  if (!dirs.length) return 'skipped';
  let shim: string;
  try {
    shim = await ensureCompiledAsync('linkshim');
  } catch (e) {
    warn('link shim: not installed (' + errMsg(e) + ')');
    return 'skipped';
  }
  const shimHash = await hashOf(shim);
  let changed = false;
  for (const dir of dirs) {
    try {
      const stamp = readValid(StampSchema, path.join(dir, STAMP));
      let realHash = stamp?.realHash ?? '';
      let dirChanged = false;
      for (const name of TOOLS) {
        const exe = path.join(dir, name + '.exe');
        const real = path.join(dir, name + '.real.exe');
        if (exists(exe)) {
          if (await isShim(exe)) {
            if (exists(real) && stamp?.shimHash === shimHash) continue; // this very shim is in place
          } else {
            await replaceFile(exe, real);
            if (name === 'link') realHash = await hashOf(real);
          }
        } else if (!exists(real)) continue;
        await replaceFile(shim, exe);
        dirChanged = true;
      }
      if (dirChanged || stamp?.shimHash !== shimHash) {
        await writeJsonAtomicAsync(path.join(dir, STAMP), { shimHash, realHash });
      }
      changed ||= dirChanged;
    } catch (e) {
      warn('link shim: not installed in ' + dir + ' (' + errMsg(e) + ')');
    }
  }
  return changed ? 'installed' : 'current';
}

/** The call for the toolchain steps: installs the shim and tells the agent in the summary. */
export async function linkShimStep(env: ToolEnv, msvcRoot: string): Promise<void> {
  if ((await installLinkShim(msvcRoot)) !== 'skipped') env.summary.push(LINK_SHIM_SUMMARY);
}
