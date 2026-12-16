// This PC's Unreal derived data cache (toolchains.unreal.derivedDataCache "pc"): the folder UE-LocalDataCachePath names
// on this PC (its saved environment or this terminal's), else the default in the launching user's local app data.
// It is mapped writable at C:\PcInstalls\unreal\DDC, so the PC's editor and the sandbox share one cache and clearing
// it on the PC clears both. A folder that is missing is created; one that cannot be used is reported and the sandbox
// keeps its own cache instead.
import fs from 'node:fs';
import path from 'node:path';
import type { PcInstall } from '../../shared/paths/index.js';
import type { PcEnv } from '../accounts/index.js';
import type { PcInstallSource } from './source.js';

const win = path.win32;
export const DDC_ENV = 'UE-LocalDataCachePath';

export type PcDdc = { readonly dir: string } | { readonly problem: string };

/** What the lookup does on this PC (the self-test passes fixtures). */
export interface DdcFiles {
  readonly isDir: (dir: string) => boolean;
  readonly mkdirp: (dir: string) => void;
}

export const PC_DDC_FILES: DdcFiles = {
  isDir: (dir) => {
    try {
      return fs.lstatSync(dir).isDirectory();
    } catch {
      return false; // Missing or unreadable: not a folder we can use yet.
    }
  },
  mkdirp: (dir) => {
    fs.mkdirSync(dir, { recursive: true });
  },
};

/** The folder to share: the variable's, else the default; created when missing. */
export function pcDdcDir(pc: PcEnv, files: DdcFiles = PC_DDC_FILES): PcDdc {
  const named = (pc.env?.[DDC_ENV] || pc.userVariable?.(DDC_ENV) || '').trim();
  let dir = '';
  if (named) {
    if (!win.isAbsolute(named) || named.includes('%') || named.length > 240)
      return { problem: DDC_ENV + ' on this PC is "' + named + '", which is not a plain folder path' };
    dir = win.normalize(named);
  } else {
    if (!pc.localAppData) return { problem: 'this PC has no local app data folder to find its Unreal cache in' };
    dir = win.join(pc.localAppData, 'UnrealEngine', 'Common', 'DerivedDataCache');
  }
  if (!files.isDir(dir)) {
    try {
      files.mkdirp(dir);
    } catch (e) {
      return { problem: dir + ' cannot be created (' + (e instanceof Error ? e.message : String(e)) + ')' };
    }
    if (!files.isDir(dir)) return { problem: dir + ' is not a folder' };
  }
  return { dir };
}

/** The install to map writable at C:\PcInstalls\unreal\DDC. */
export function ddcInstall(dir: string): PcInstall {
  return {
    kind: 'unreal-ddc',
    id: 'DDC',
    name: "This PC's Unreal derived data cache",
    host: dir,
    guest: '',
    writable: true,
  };
}

export const unrealDdc: PcInstallSource = {
  kind: 'unreal-ddc',
  setting: 'derivedDataCache',
  find(_wanted: true | readonly (string | number)[], pc: PcEnv): PcInstall[] {
    const found = pcDdcDir(pc);
    if ('problem' in found) throw new Error(found.problem);
    return [ddcInstall(found.dir)];
  },
};
