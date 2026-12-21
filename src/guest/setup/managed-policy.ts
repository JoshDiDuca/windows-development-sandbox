// Claude Code managed settings for the sandbox (C:\Program Files\ClaudeCode\managed-settings.json). Managed settings
// have the highest precedence and cannot be overridden by user or project settings, so they carry the hard rules (the
// git access mode), the sandbox's own hooks (rtk, when it is installed) and the Headroom proxy's address while it runs
// (env.ANTHROPIC_BASE_URL) and, unless provisioning.git.attribution is on, empty attribution (no Claude trailer in
// commits or pull requests) and, unless provisioning.claude.autoModeSandboxContext is off, autoMode notes that say
// this is a disposable sandbox. Rewritten every boot; removed when there is nothing to write. Your Claude settings from
// this PC are never changed for this.
import fs from 'node:fs';
import path from 'node:path';
import type { GitAccess } from '../../core/types.js';
import { writeFileAtomic } from '../../shared/io/json.js';
import { claudeManagedSettings, type MappedPlace } from '../../shared/apps/index.js';
import { gitDenyRules } from './git-rules.js';
import { managedClaudeMd } from '../boot/guide.js';
import { installedRtk } from './agent-addons.js';
import { noticeDueFile, writeLocations } from '../hygiene/locations.js';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { log, warn } from '../runtime/log.js';
import { isWin, testMode } from '../runtime/paths.js';
import { session } from '../runtime/session.js';
import { errMsg } from '../../core/util/errors.js';

/** AgentNotice.exe once prepared (null: not compiled or not on Windows: the managed settings carry no notice hooks). */
let noticeExe: string | null = null;

/**
 * Compiles AgentNotice.exe and writes the locations file it reads, before the managed settings name it. A failure
 * leaves the hooks out (one warning): a broken helper must never keep a session from starting.
 */
export async function prepareAgentNotice(): Promise<void> {
  if (!isWin || testMode) return;
  try {
    noticeExe = await ensureCompiledAsync('agentnotice');
    writeLocations();
  } catch (e) {
    noticeExe = null;
    warn('Agent notice hooks left out: ' + errMsg(e));
  }
}

export function managedSettingsFile(): string {
  return path.join(path.dirname(managedClaudeMd()), 'managed-settings.json');
}

/** `headroom`: the proxy's base URL when it answered at this boot (null: Claude Code talks to the API directly). */
export function writeManagedSettings(
  access: GitAccess,
  headroom: string | null = null,
  /** provisioning.git.attribution: false (the default) turns Claude's commit and pull request attribution off. */
  allowAttribution: boolean = session.provisioning.git.attribution === true,
  /** provisioning.claude.autoModeSandboxContext: tell Claude's auto mode it is in a disposable sandbox. */
  autoModeContext: boolean = session.provisioning.claude?.autoModeSandboxContext === true,
  /** The folders session.json says are mapped from this PC (what the environment text names). */
  folders: readonly MappedPlace[] = session.mappedFolders ?? [],
): void {
  const file = managedSettingsFile();
  const rtk = installedRtk();
  const settings = claudeManagedSettings(
    gitDenyRules(access),
    rtk,
    headroom,
    !allowAttribution,
    autoModeContext ? { gitFull: access === 'full', folders } : null,
    noticeExe ? { exe: noticeExe, fence: session.hygiene?.keepInProjects !== false, dueFlag: noticeDueFile() } : null,
  );
  if (!settings) {
    fs.rmSync(file, { force: true });
    return;
  }
  const text = JSON.stringify(settings, null, 2) + '\n';
  // Same content: nothing to write. Otherwise write aside and rename: a session starting now never reads half a file.
  if (!(fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text)) writeFileAtomic(file, text);
  if (rtk) log("rtk: Claude Code's Bash commands go through it (hook in " + file + ')');
}
