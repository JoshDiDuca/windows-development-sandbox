// pcInstalls: this PC's games, engines and editors, found by each kind's source and mapped under C:\PcInstalls
// (nothing is copied): read-only, apart from the engine folders you registered (pcInstalls.unrealEngineFolders).
// Every folder is checked like any other mapping (never a whole drive, a user profile or this tool's own folders) and
// must exist. Yours only: these settings are never in a project file. pcInstalls.unrealEngines "auto" maps the
// engines when this launch sets the sandbox up for Unreal.
import type { Config, ResolvedMapping } from '../../core/types.js';
import { assertSafeMapping } from '../../core/safe-paths.js';
import { dirExists, errMsg } from '../../core/util/index.js';
import { pcInstallGuest, type PcInstall, type PcInstallManifest } from '../../shared/paths/index.js';
import { relocateItem } from '../../shared/unreal/index.js';
import { pcEnv, type PcEnv } from '../accounts/index.js';
import { epicInstalls } from './epic.js';
import type { PcInstallSource } from './source.js';
import { steamInstalls } from './steam.js';
import { unityInstalls } from './unity.js';
import { unityAssets } from './unity-assets.js';
import { unrealFolders, unrealInstalls } from './unreal.js';
import { unrealDdc } from './unreal-ddc.js';
import { unrealVault } from './unreal-vault.js';

export type PcInstalls = Config['pcInstalls'];

/** At most this many installs are mapped (each one is a mapping in the .wsb). */
export const MAX_PC_INSTALLS = 40;

// Engines first: a folder is mapped once, as the first source that finds it.
export const PC_INSTALL_SOURCES: readonly PcInstallSource[] = [
  unrealFolders,
  unrealInstalls,
  unrealVault,
  unrealDdc,
  steamInstalls,
  epicInstalls,
  unityInstalls,
  unityAssets,
];

export interface DiscoverOptions {
  readonly packageRoot: string;
  readonly storageRoot: string;
  readonly sources?: readonly PcInstallSource[];
  /** This launch sets the sandbox up for Unreal ("auto" maps this PC's engines and vault cache then). */
  readonly unrealOn?: boolean;
  /** This launch sets the sandbox up for Unity ("auto" maps this PC's editors and Asset Store downloads then). */
  readonly unityOn?: boolean;
  /** toolchains.unreal.derivedDataCache is "pc": this PC's Unreal cache is mapped writable. */
  readonly unrealDdc?: boolean;
}

export interface DiscoveredInstalls {
  readonly mappings: ResolvedMapping[];
  readonly manifest: PcInstallManifest;
  readonly notes: string[];
}

/** The toolchain an "auto" setting follows. */
export const AUTO_FOLLOWS: Readonly<Partial<Record<PcInstallSource['setting'], 'unreal' | 'unity'>>> = {
  unrealEngines: 'unreal',
  unrealAssets: 'unreal',
  unityEditors: 'unity',
  unityAssets: 'unity',
};

/** What a setting asks for: false (nothing), true (everything) or a list; "auto" follows its toolchain. */
function wantedOf(
  s: PcInstalls,
  setting: PcInstallSource['setting'],
  on: { readonly unreal: boolean; readonly unity: boolean },
): boolean | (string | number)[] {
  if (setting === 'derivedDataCache') return false;
  const value = s[setting];
  if (value !== 'auto') return value;
  const follows = AUTO_FOLLOWS[setting];
  return follows ? on[follows] : false;
}

export function discoverPcInstalls(s: PcInstalls, o: DiscoverOptions, pc: PcEnv = pcEnv()): DiscoveredInstalls {
  const mappings: ResolvedMapping[] = [];
  const items: Omit<PcInstall, 'host'>[] = [];
  const notes: string[] = [];
  for (const source of o.sources ?? PC_INSTALL_SOURCES) {
    const wanted =
      source.setting === 'derivedDataCache'
        ? o.unrealDdc === true
        : wantedOf(s, source.setting, { unreal: o.unrealOn === true, unity: o.unityOn === true });
    if (wanted === false || (Array.isArray(wanted) && !wanted.length)) continue;
    let found: PcInstall[] = [];
    try {
      found = source.find(wanted, pc);
    } catch (e) {
      notes.push(
        source.setting === 'derivedDataCache'
          ? "Unreal derived data cache: this PC's folder is not used, the sandbox keeps its own (" + errMsg(e) + ').'
          : 'pcInstalls.' + source.setting + ': could not look on this PC (' + errMsg(e) + ').',
      );
      continue;
    }
    for (const install of found) {
      if (mappings.length >= MAX_PC_INSTALLS) {
        notes.push('pcInstalls: only the first ' + MAX_PC_INSTALLS + ' installs are mapped.');
        break;
      }
      try {
        const guest = pcInstallGuest(install.kind, install.id);
        // Once each: a folder you registered (writable, listed first) is not mapped again read-only.
        const same = (m: ResolvedMapping): boolean =>
          m.guest.toLowerCase() === guest.toLowerCase() || m.host.toLowerCase() === install.host.toLowerCase();
        if (mappings.some(same)) continue;
        if (!dirExists(install.host)) {
          notes.push('pcInstalls: ' + install.name + ' is not there any more (' + install.host + ').');
          continue;
        }
        assertSafeMapping(install.host, o.packageRoot, o.storageRoot);
        const writable = install.writable === true;
        mappings.push({
          host: install.host,
          guest,
          readOnly: !writable,
          label: writable ? 'this PC, writable' : 'this PC, read-only',
        });
        const { host: _host, launcherItem, ...shown } = install;
        // The manifest names the sandbox's folder, or it is left out: no path of this PC goes to the sandbox.
        const moved = launcherItem ? relocateItem(launcherItem.text, install.host, guest) : null;
        items.push({ ...shown, guest, ...(moved ? { launcherItem: { name: launcherItem!.name, text: moved } } : {}) });
      } catch (e) {
        notes.push('pcInstalls: ' + install.name + ' is not mapped: ' + errMsg(e));
      }
    }
    if (Array.isArray(wanted) && found.length < wanted.length)
      notes.push(
        'pcInstalls.' +
          source.setting +
          (source.setting === 'unrealEngineFolders'
            ? ': some of the listed folders are missing or hold no engine (Engine\\Build\\Build.version).'
            : ': some of the listed ones are not installed on this PC.'),
      );
  }
  return { mappings, manifest: { items }, notes };
}
