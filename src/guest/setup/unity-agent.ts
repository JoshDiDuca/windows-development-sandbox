// Unity for the agents: the Unity CLI's MCP server (sbx-unity) and its skills in the sandbox's Claude Code and Codex.
// The project is never changed. A failure is a warning: the editor itself still works without the agent tools.
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, writeJsonAtomic } from '../../shared/io/json.js';
import { tool } from '../toolchains/tool-env.js';
import { UNITY_CLI_ENV, UNITY_MCP_NAME, unityCliMcpServer } from '../../shared/unity/index.js';
import { execAsync } from '../runtime/process.js';
import { log, warn } from '../runtime/log.js';
import { claudeDir, session, stateDir } from '../runtime/session.js';
import { setEngineMcp, writeAddonMcpServers } from './addon-mcp.js';

export interface UnityAgentInput {
  readonly unityExe: string;
  readonly projectPath: string | null;
  readonly mcp: boolean;
  readonly skills: boolean;
  /** The Unity CLI's version: skills already synced by this version are not synced again. */
  readonly cliVersion?: string;
}

const SYNCED = (): string => tool('unity', '.skills-synced.json');

const skillsHome = (agent: 'claude' | 'codex'): string =>
  agent === 'claude' ? claudeDir : path.join(stateDir, 'codex');

function syncedVersions(): Record<string, string> {
  return readJsonFile<Record<string, string>>(SYNCED()) ?? {};
}

/** Syncs Unity's skills for one agent, with that agent's home folder in its variable; false on failure. */
async function syncSkills(unityExe: string, agent: 'claude' | 'codex', cliVersion?: string): Promise<boolean> {
  // Same CLI version as the last sync, and the agent's skills folder is still there: nothing to do.
  if (cliVersion && syncedVersions()[agent] === cliVersion && fs.existsSync(skillsHome(agent))) return true;
  const home = agent === 'claude' ? { CLAUDE_CONFIG_DIR: claudeDir } : { CODEX_HOME: path.join(stateDir, 'codex') };
  try {
    // The Unity CLI's client names: claude-code, codex.
    await execAsync(unityExe, ['skill', 'sync', agent === 'claude' ? 'claude-code' : 'codex'], {
      env: { ...process.env, ...UNITY_CLI_ENV, ...home },
    });
    if (cliVersion) {
      try {
        writeJsonAtomic(SYNCED(), { ...syncedVersions(), [agent]: cliVersion });
      } catch {
        // Only a cache: the next boot syncs again.
      }
    }
    return true;
  } catch (e) {
    warn('Unity skills for ' + agent + ' were not synced: ' + (e instanceof Error ? e.message : String(e)));
    return false;
  }
}

/** Sets up what is asked; returns the MCP server's name when it was registered and whether the skills were synced. */
export async function setupUnityAgentTools(i: UnityAgentInput): Promise<{ mcp: string | null; skills: boolean }> {
  setEngineMcp(UNITY_MCP_NAME, i.mcp ? unityCliMcpServer(i.unityExe, i.projectPath) : null);
  const names = writeAddonMcpServers();
  const mcp = names.includes(UNITY_MCP_NAME) ? UNITY_MCP_NAME : null;
  let skills = false;
  if (i.skills) {
    const results = [await syncSkills(i.unityExe, 'claude', i.cliVersion)];
    if (session.agents?.codex) results.push(await syncSkills(i.unityExe, 'codex', i.cliVersion));
    skills = results.some(Boolean);
    if (skills) log('Unity skills synced for the agents');
  }
  return { mcp, skills };
}
