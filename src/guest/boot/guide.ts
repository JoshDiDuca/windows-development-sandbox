// Tells the agent where it is. A generated section (between markers, rewritten every boot) is added to the agent's
// global instructions: Claude's CLAUDE.md and Codex's AGENTS.md inside the sandbox. It never travels back to this PC.
import fs from 'node:fs';
import path from 'node:path';
import { claudeDir, session, stateDir, workspace } from '../runtime/session.js';
import { dataDir, launchDir, logsDir, toolsDir } from '../runtime/paths.js';
import { addonGuideLine, APPS, headroomGuideLine, RTK_GUIDE_LINE } from '../../shared/apps/index.js';
import { installedAddon, installedRtk } from '../setup/agent-addons.js';
import {
  diskLines,
  pcLogsGuideLine,
  projectFolderLines,
  toolLines,
  type GuideProject,
  type MappedFolder,
} from './guide-lines.js';
import { currentLocations, refreshLocations } from '../hygiene/locations.js';
import { freeBytesAt } from '../../shared/io/disk.js';
import { sandboxScriptsDir } from '../../shared/scripts.js';
import { findUproject, unrealGuideLines } from '../../shared/unreal/index.js';
import { DISK } from '../toolchains/engines/unreal-engines.js';
import { readValid } from '../../shared/io/json.js';
import { UNITY_STATUS_FILE, UnityStatusSchema, unityGuideLines } from '../../shared/unity/index.js';
import { tool } from '../toolchains/tool-env.js';
import { buildDiskMounted } from '../builddisk/status.js';
import { buildDiskSettings } from '../builddisk/plan.js';
import { readUnrealStatus } from '../toolchains/engines/unreal-status.js';

const BEGIN = '<!-- agent-sandbox:begin (generated every boot, do not edit) -->';
const END = '<!-- agent-sandbox:end -->';

/** Drives other than C: are subst drives onto C:\Mirror\<letter> (mapped folders shown at their PC paths). */
const mirrorLine = (): string[] => {
  // Only the ones bootstrap.ps1 could create (a letter already in use is reported there and skipped).
  const drives = (session.substDrives ?? []).filter((d) => fs.existsSync(d.letter + ':\\'));
  if (!drives.length) return [];
  return [
    '- ' +
      drives.map((d) => d.letter + ':').join(', ') +
      ' = mapped folders at their PC paths (subst onto `' +
      drives.map((d) => d.target).join('`, `') +
      '`; real-path tools may print that form).',
  ];
};

/** The disk lines: free space (and C:'s size) as of this boot for C: and the mapped folders. */
const diskGuideLines = (): string[] => {
  const totalGb = ((): number | null => {
    try {
      const s = fs.statfsSync('C:\\');
      return (s.blocks * s.bsize) / 1073741824;
    } catch {
      return null; // not a Windows disk (a test): the size is left out
    }
  })();
  const places = currentLocations().locations.map((l) => {
    const free = freeBytesAt(l.guest);
    return {
      guest: l.guest,
      label: l.label,
      freeGb: free === null ? null : free / 1073741824,
      ...(/^c:\\?$/i.test(l.guest) ? { totalGb } : {}),
    };
  });
  return diskLines(places, session.hygiene?.keepInProjects !== false);
};

/** Folders mapped for other projects at boot; launch folders from before mappedProjects only list the guest side. */
const mappedFolders = (): MappedFolder[] =>
  session.mappedProjects ?? (session.roots ?? []).map((guest) => ({ host: 'a folder on the PC', guest }));

/** The Mixamo import template, when this version ships one. */
function mixamoScript(): string | null {
  const file = path.join(sandboxScriptsDir(), 'templates', 'unreal', 'import_mixamo.py');
  return fs.existsSync(file) ? file : null;
}

/** The Unreal lines (engine per project, build/test/package/debug commands) when the sandbox is set up for Unreal. */
function unrealLines(projects: readonly GuideProject[]): string[] {
  const any =
    session.toolchains.unreal.enabled === true || projects.some((p) => p.tools?.some((t) => /^unreal/.test(t)));
  if (!any) return [];
  const status = readUnrealStatus();
  if (!status.updatedAt) return [];
  const folders = [workspace, ...projects.map((p) => p.guest)];
  return unrealGuideLines(
    status,
    folders
      .filter((f, i) => folders.findIndex((g) => g.toLowerCase() === f.toLowerCase()) === i)
      .filter((f) => status.projects.some((p) => p.workspace.toLowerCase() === f.toLowerCase()))
      .map((f) => ({ workspace: f, uproject: findUproject(f, DISK) })),
    { mixamo: { downloads: path.join(dataDir, 'downloads'), script: mixamoScript() } },
  );
}

/** The Unity lines (editor per project, build/test/import commands) when the sandbox is set up for Unity. */
function unityLines(projects: readonly GuideProject[]): string[] {
  const any = session.toolchains.unity.enabled === true || projects.some((p) => p.tools?.some((t) => /^unity/.test(t)));
  if (!any) return [];
  const status = readValid(UnityStatusSchema, path.join(tool('unity'), UNITY_STATUS_FILE));
  if (!status?.updatedAt) return [];
  const folders = [workspace, ...projects.map((p) => p.guest)];
  return unityGuideLines(
    status,
    folders
      .filter((f, i) => folders.findIndex((g) => g.toLowerCase() === f.toLowerCase()) === i)
      .filter((f) => status.projects.some((p) => p.workspace.toLowerCase() === f.toLowerCase()))
      .map((f) => ({ workspace: f })),
  );
}

/** One line when the build disk is attached (the boot writes its status before the guide). */
function buildDiskLines(): string[] {
  const settings = buildDiskSettings((session as { buildDisk?: unknown }).buildDisk);
  if (!settings || !buildDiskMounted()) return [];
  const copy = settings.copyBinaries;
  return [
    '- Build disk: the Intermediate and Binaries folders of Unreal projects are on a local disk (`C:\\BuildDisk`, kept between sandboxes): same paths, fast, but not in the project folder on the PC' +
      (copy ? ' (finished Binaries are copied back there after a build)' : ' (find them in `C:\\BuildDisk\\p`)') +
      '. A big folder is copied to the disk once, in the background: before the first build of a big project wait until `C:\\BuildDisk\\.builddisk\\ready` exists. If a build fails oddly after a crash, the owner can run `sandbox build-disk reset` on the PC. Put files the owner must get somewhere else in the project.',
  ];
}

/** Deliberately tiny: it is loaded into every conversation. */
export function sandboxGuide(
  toolSummary: string[],
  lan: 'blocked' | 'open' | 'offline' = 'blocked',
  projects: GuideProject[] = [],
  addons: string[] = [],
): string {
  return [
    BEGIN,
    '## Sandbox manifest — you are in a DISPOSABLE Windows Sandbox',
    'Wiped on close: everything except the paths below (installers, winget/choco, C:\\Users, Program Files, registry).',
    ...projectFolderLines(workspace, session.workspaceHost, mappedFolders(), projects),
    '- RW, persists: `' +
      toolsDir +
      '` (toolchains) — put portable exes in `' +
      path.join(toolsDir, 'bin') +
      '` (on PATH)',
    '- RW, persists: `' +
      stateDir +
      '` (agent config/history; do not edit logins) · logs: `' +
      path.join(dataDir, 'logs') +
      '`',
    '- RO: `' + launchDir + "` (this boot's scripts) · lost on close: everything else, incl. `C:\\nvm` (Node symlink)",
    ...mirrorLine(),
    ...diskGuideLines(),
    ...pcLogsGuideLine(launchDir, fs.existsSync),
    ...toolLines(session.project, toolSummary, projects),
    ...unrealLines(projects),
    ...unityLines(projects),
    ...buildDiskLines(),
    // Agent add-ons that change how the agent works (rtk, Headroom, MCP servers, ccusage).
    ...addons,
    '- To prepare a commit message for the owner, write it to .git/COMMIT_EDITMSG.',
    '- Persistent installs: `npm i -g` (per nvm version), `pip`, `cargo install`, `dotnet tool -g`, `uv tool`, `bun add -g`. Real installers must re-run each boot via a hook (ask the user).',
    "- Mapped folders (workspace, C:\\AgentData) allow NO symlinks or junctions: pnpm runs hoisted (set) and deno node_modules dirs fail there (use `C:\\nvm\\work\\<project>`, local disk, wiped on close). npm, pnpm, yarn and bun workspaces and `file:` deps work: on an install the sandbox's shim shows the root `node_modules` from a local folder (C:\\nvm\\local-binds), so run the install before building in a new sandbox, so `<project>\\node_modules` is on the sandbox disk and the PC keeps its own (AGENT_NODE_BIND=0 turns this off). `bun install/add/remove/update` write bun.lock through the sandbox's bun shim (resolved on C:\\, copied back); with a `file:`/`link:` dependency outside the project it runs `--no-save` instead (AGENT_BUN_SHIM=0 turns the shim off).",
    '- Network: ' +
      (lan === 'offline'
        ? 'OFF'
        : lan === 'blocked'
          ? 'internet yes, host LAN blocked'
          : 'internet yes, host LAN NOT blocked this time') +
      '. Other sessions may share this workspace; the user may be typing from the host.',
    '- Never wait in a shell with `until`/`while ... sleep` loops (they can run for hours): run the command in the background with a timeout and read its result when it ends.',
    END,
  ].join('\n');
}

/** Inserts or replaces the generated section, keeping whatever else the file contains (the host's CLAUDE.md). */
export function upsertGuide(file: string, guide: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const start = current.indexOf(BEGIN);
  const end = current.indexOf(END);
  const without = start >= 0 && end > start ? current.slice(0, start) + current.slice(end + END.length) : current;
  fs.writeFileSync(file, without.trimEnd() + (without.trim() ? '\n\n' : '') + guide + '\n', 'utf8');
}

/**
 * Claude Code loads the machine-wide managed memory (C:\Program Files\ClaudeCode\CLAUDE.md on Windows) before the
 * user and project CLAUDE.md, in every session. The sandbox is disposable and we are admin, so the manifest lives
 * there: the user's own global CLAUDE.md and every project's CLAUDE.md stay exactly as they are.
 * Codex/Gemini have no machine-level file, so the block goes into their sandbox-only global instruction files.
 */
export function managedClaudeMd(): string {
  return path.join(
    process.env.AGENT_MANAGED_DIR ?? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'ClaudeCode'),
    'CLAUDE.md',
  );
}

/** Whether the managed settings point Claude Code at the Headroom proxy (written just before the guide). */
const headroomRuns = (): boolean => {
  try {
    const file = path.join(path.dirname(managedClaudeMd()), 'managed-settings.json');
    const settings = JSON.parse(fs.readFileSync(file, 'utf8')) as { env?: { ANTHROPIC_BASE_URL?: unknown } };
    return typeof settings.env?.ANTHROPIC_BASE_URL === 'string';
  } catch {
    return false; // no managed settings: nothing points at the proxy
  }
};

/** The lines for the agent add-ons that are on and installed (rtk, Headroom, MCP servers, ccusage). */
function addonLines(): string[] {
  const mcp = APPS.flatMap((a) => (a.mcp && installedAddon(a.id) ? [a.mcp.name] : []));
  return [
    ...(installedRtk() ? [RTK_GUIDE_LINE] : []),
    ...(installedAddon('headroom') && headroomRuns() ? [headroomGuideLine(path.join(logsDir, 'headroom.log'))] : []),
    ...addonGuideLine(mcp, Boolean(installedAddon('ccusage'))),
  ];
}

export function writeGuides(
  toolSummary: string[],
  lan: 'blocked' | 'open' | 'offline',
  projects: GuideProject[] = [],
): string {
  const guide = sandboxGuide(toolSummary, lan, projects, addonLines());
  // Projects registered since boot: Claude's file fence must allow their folders too.
  if (projects.length) refreshLocations(projects.map((p) => p.guest));
  const managed = managedClaudeMd();
  fs.mkdirSync(path.dirname(managed), { recursive: true });
  fs.writeFileSync(managed, guide + '\n', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'SANDBOX.md'), guide + '\n', 'utf8');
  upsertGuide(path.join(stateDir, 'codex', 'AGENTS.md'), guide);
  upsertGuide(path.join(stateDir, 'gemini', '.gemini', 'GEMINI.md'), guide);
  removeGuide(path.join(claudeDir, 'CLAUDE.md'));
  return managed;
}

/** Older versions put the block into the user's CLAUDE.md; take it out again. */
const removeGuide = (file: string): void => {
  if (!fs.existsSync(file)) return;
  const current = fs.readFileSync(file, 'utf8');
  const start = current.indexOf(BEGIN);
  const end = current.indexOf(END);
  if (start >= 0 && end > start)
    fs.writeFileSync(file, (current.slice(0, start) + current.slice(end + END.length)).trim() + '\n', 'utf8');
};
