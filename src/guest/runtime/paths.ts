import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunDir } from '../../shared/channel/run-dir.js';

export const isWin = process.platform === 'win32';
export const dryRun = process.env.AGENT_DRY_RUN === '1';
/** Real provisioning, but nothing machine-wide (environment variables): for end-to-end tests outside a sandbox. */
export const testMode = process.env.AGENT_SANDBOX_TEST === '1';
export const launchDir = process.env.AGENT_LAUNCH_DIR ?? 'C:\\AgentLaunch';
export const dataDir = process.env.AGENT_DATA_DIR ?? 'C:\\AgentData';
export const hostToolsDir = process.env.AGENT_HOST_TOOLS_DIR ?? 'C:\\HostTools';
/** Folders that must stay on the sandbox's own disk (symlinks, SQLite) rather than in a mapped folder. */
export const localDir = process.env.AGENT_LOCAL_DIR ?? 'C:\\nvm';
export const toolsDir = path.join(dataDir, 'tools');
/** The Git that is kept between sandboxes. Nothing runs from it while this sandbox has its own copy: see gitRoot. */
export const gitStore = path.join(toolsDir, 'git');
/** This boot's copy of it on the sandbox's own disk. */
export const gitLocal = path.join(localDir, 'tools', 'git');
/** Written into the copy last, when it is whole and works (toolchains/tools/git-local.ts). */
export const GIT_COPY_STAMP = '.sandbox-copy.json';
/** The Git for Windows folder programs run from: the local copy once it is whole, else the store. */
export function gitRoot(store: string = gitStore, local: string = gitLocal): string {
  return fs.existsSync(path.join(local, GIT_COPY_STAMP)) ? local : store;
}
export const logsDir = path.join(dataDir, 'logs');
export const run = new RunDir(dataDir);
/** What the flight recorder (SandboxTools) is told goes through files in its folder on the sandbox's own disk. */
export const flightFile = (name: 'viewers.log' | 'boot-over'): string =>
  path.join(os.tmpdir(), 'agent-sandbox', 'flight', name);
