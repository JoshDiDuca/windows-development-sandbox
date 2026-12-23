// Writes a launch folder for one sandbox: session.json (what the guest needs to know), the bundled runtime, hooks, the
// staged Claude settings and the .wsb file that starts Windows Sandbox. The pieces live in the sibling files.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import type { Config, GenerateOptions, Generated, ProfileResult } from '../../core/types.js';
import type { BootWant } from '../../core/local-config/index.js';
import { isServiceKind, type Payloads } from '../../shared/accounts/index.js';
import { widenForProjects } from '../../core/local-config/index.js';
import { dirExists, ensureDir, fail, writeJson } from '../../core/util/index.js';
import { engineFor, realLiveFolders, type EnginePlan, type SandboxEngine } from '../engines/index.js';
import {
  capturePersonalization,
  hostGlobalStateFile,
  ownPcLogin,
  stageClaudeProfile,
  stageSandboxLayer,
} from '../profile/index.js';
import { resolveClipboard } from '../../core/clipboard.js';
import { newClipboardLink } from '../../shared/clipboard/index.js';
import { removeOldClipboardFolder, saveClipboardSettings } from '../clipboard/index.js';
import { clearSecrets, writeSecrets } from '../secrets/index.js';
import { clearBuildDiskStatus } from '../storage/build-disk/index.js';
import { githubTokenAllowed } from '../github/index.js';
import { folderAttachment } from '../storage/providers/index.js';
import { assertTestWritable } from '../test-guard.js';
import { writeLoadSettings } from '../life/watchdog.js';
import { launchHasSandboxSource, stagePcLogs } from './pc-logs.js';
import { planBootProjects } from './boot-projects.js';
import { planDatabases } from './database-plan.js';
import { collectMappings } from './mappings.js';
import { guestSession, logonEnv } from './session-file.js';
import { copyRuntime, stageGitIdentity, stageHooks } from './stage.js';
import { decideProjectToolchains } from './toolchains.js';
import { buildLaunchPlan } from './launch-plan.js';
import { startSizeMb, StartSizeMemory } from './start-retry.js';
import {
  cappedMemoryMb,
  decideMemory,
  GUEST,
  memoryNote,
  residentNote,
  resolveMemoryMb,
  VGPU_RESERVE_MB,
} from './wsb-file.js';

/** The handed-over sign-ins still shared in the configs the sandbox boots with, as the secrets-file field. */
function withSharedAccounts(
  given: Payloads | undefined,
  config: Config,
  others: readonly BootWant[],
): { serviceAccounts?: Payloads } {
  const kept = Object.fromEntries(
    Object.entries(given ?? {}).filter(
      ([kind, payload]) =>
        payload !== undefined &&
        isServiceKind(kind) &&
        config.accounts[kind].share &&
        others.every((p) => p.config.accounts[kind].share),
    ),
  ) as Payloads;
  return Object.keys(kept).length ? { serviceAccounts: kept } : {};
}

const NO_PROFILE: ProfileResult = { hostDir: null, staged: [], skipped: [], credentials: false, secretsRemoved: [] };

/** Moves the staged copy of this PC's Claude login out of the launch folder; its text goes in the one-shot file. */
function takeStagedCredentials(launchPath: string): string | undefined {
  const file = path.join(launchPath, 'claude-profile', '.credentials.json');
  if (!fs.existsSync(file)) return undefined;
  const text = fs.readFileSync(file, 'utf8');
  fs.rmSync(file, { force: true });
  return text;
}

/** A new launch's id: the time and 6 random hex digits. */
export function newLaunchId(): string {
  return Date.now() + '-' + crypto.randomBytes(3).toString('hex');
}

/**
 * The newest launch folder before `launchId` that has staged Claude settings: ids are `<ms>-<hex>`, so names sort by
 * time. Only a real folder counts (a link there is never followed); null when there is none.
 */
export function previousLaunchPath(storageRoot: string, launchId: string): string | null {
  const launches = path.join(storageRoot, 'launches');
  let names: string[];
  try {
    names = fs.readdirSync(launches);
  } catch {
    return null;
  }
  const earlier = names.filter((name) => /^\d+-[0-9a-f]+$/.test(name) && compareLaunchIds(name, launchId) < 0);
  earlier.sort(compareLaunchIds);
  for (const name of earlier.reverse()) {
    const folder = path.join(launches, name);
    try {
      if (fs.lstatSync(folder).isDirectory() && fs.lstatSync(path.join(folder, 'claude-profile')).isDirectory())
        return folder;
    } catch {
      // No staged settings in that one: the one before it.
    }
  }
  return null;
}

/** Launch ids by time (the number before the dash), then by name; a plain string sort breaks when the digits grow. */
function compareLaunchIds(a: string, b: string): number {
  return Number.parseInt(a, 10) - Number.parseInt(b, 10) || (a < b ? -1 : a > b ? 1 : 0);
}

export function generateSandbox(
  given: GenerateOptions,
  /** The engine launch.ts opened (hcs needs a look at this PC first); Windows Sandbox when left out. */
  opened?: SandboxEngine,
): Generated & { personalization: string; enginePlan: EnginePlan } {
  // Several projects at boot: the sandbox also gets what the others want and you allowed (core/local-config).
  const others = given.bootWants?.projects ?? [];
  const boot = planBootProjects({
    run: given.run,
    packageRoot: given.packageRoot,
    extraProjects: given.extraProjects,
    knownProjects: given.knownProjects,
  });
  const wide = widenForProjects(given.run.config, others, { keepOff: given.bootWants?.keepOff, exists: dirExists });
  const o: GenerateOptions = { ...given, run: { ...given.run, config: wide.config } };
  const { config, dataPath, workspaceHost, harnessName, storageRoot } = o.run;
  const clipboard = resolveClipboard(config.sandbox);
  const harness =
    harnessName === 'none'
      ? null
      : (config.harnesses[harnessName] ??
        fail('Unknown agent: ' + harnessName, 'Configured agents: ' + Object.keys(config.harnesses).join(', ')));
  if (!dirExists(workspaceHost))
    fail('The workspace folder does not exist: ' + workspaceHost, 'cd into the project first.');
  // An engine or storage kind that cannot work yet stops the launch here, before anything is written.
  const engine = opened ?? engineFor(config);
  if (config.storage.contained !== 'off' && !o.dataMappings)
    fail(
      'Contained storage was not prepared for this launch.',
      'Launch with sandbox launch (it mounts the image first).',
    );
  assertTestWritable(storageRoot);
  assertTestWritable(dataPath);

  // Checked before anything is written, so a refusal leaves nothing behind.
  const commitAvailableMb = o.commitAvailableMb ?? null;
  const askedMb = Math.max(
    resolveMemoryMb(config.sandbox, o.freeMemoryBytes, undefined, commitAvailableMb, o.commitLimitMb ?? null),
    ...others.map((p) => (typeof p.config.sandbox.memoryMb === 'number' ? p.config.sandbox.memoryMb : 0)),
  );
  // Never more than this PC can keep in RAM for it, whatever was asked.
  const residentMb = cappedMemoryMb(askedMb, config.sandbox, Math.floor(os.totalmem() / 1048576));
  // With vGPU Hyper-V must map the VM's memory directly, so the size follows the free memory (start-retry).
  const freeMb = Math.floor((o.freeMemoryBytes ?? os.freemem()) / 1048576);
  const vgpuMb = config.sandbox.vGpu
    ? startSizeMb(residentMb, freeMb, new StartSizeMemory(storageRoot).read(), Date.now(), VGPU_RESERVE_MB)
    : residentMb;
  const memoryMb =
    o.memoryCapMb === undefined ? vgpuMb : Math.max(Math.min(vgpuMb, o.memoryCapMb), Math.min(vgpuMb, 4096));
  const launchId = o.launchId ?? newLaunchId();
  const launchPath = path.join(storageRoot, 'launches', launchId);
  // Whatever must stay secret goes in a one-shot file in the data folder, never into the launch folder (the sandbox
  // maps it read-only and it is kept for days). Leftovers of earlier launches go first.
  ensureDir(dataPath);
  clearSecrets(storageRoot, dataPath);
  removeOldClipboardFolder(dataPath);
  clearBuildDiskStatus(dataPath);
  ensureDir(launchPath);
  const mappingNotes: string[] = [];
  const mappings = collectMappings(o, launchPath, boot, mappingNotes);

  const profile =
    harnessName === 'claude'
      ? stageClaudeProfile(
          config.claudeProfile,
          launchPath,
          workspaceHost,
          config.secrets,
          previousLaunchPath(storageRoot, launchId),
        )
      : NO_PROFILE;
  if (harnessName === 'claude') stageSandboxLayer(storageRoot, launchPath);
  // This PC's Claude login leaves the launch folder for the one-shot file (with the agent environment and VPN login).
  let claudeCredentials = takeStagedCredentials(launchPath);
  let loginNote: string | null = null;
  if (claudeCredentials && !ownPcLogin(dataPath, hostGlobalStateFile(config.claudeProfile))) {
    // Under another account's name its renewals would be saved to that account.
    claudeCredentials = undefined;
    loginNote =
      "This PC's Claude login was not copied: the sandbox's Claude state could not be updated. Sign in with /login there.";
  }
  stageGitIdentity(launchPath);
  const personalization = config.personalization.enabled ? capturePersonalization(launchPath) : 'disabled';
  const databases = o.databases ?? planDatabases(config.databases, workspaceHost);
  const toolchains = decideProjectToolchains(o);

  if (o.vpn?.profile) {
    ensureDir(path.join(launchPath, 'vpn'));
    fs.writeFileSync(path.join(launchPath, 'vpn', 'server.ovpn'), o.vpn.profile, 'utf8');
  }
  const session = guestSession(o, {
    launchId,
    launchPath,
    harness,
    boot,
    mappings,
    profile,
    databases,
    toolchains,
    memoryMb,
    clipboard,
  });
  const sessionPath = path.join(launchPath, 'session.json');
  writeJson(sessionPath, session);
  writeLoadSettings(storageRoot, dataPath, {
    reserveHostMb: config.sandbox.reserveHostMb,
    pressureResponse: config.sandbox.pressureResponse,
  });
  // A new port and token per launch: the sandbox gets them in the one-shot file, the watcher from the host-only one.
  const clipboardLink = clipboard.bridge ? newClipboardLink() : undefined;
  saveClipboardSettings(storageRoot, dataPath, clipboard, clipboardLink);
  // Live folders through HCS (opt-in alpha, Windows Sandbox only): a new key per launch, sealed on this side and handed
  // over in the one-shot file; without the setting, an earlier launch's record goes.
  const live = realLiveFolders(storageRoot, dataPath);
  const liveFoldersKey =
    config.projects.liveFolders === 'hcs' && engine.id === 'windows-sandbox' ? live.startLaunch(launchId) : undefined;
  if (!liveFoldersKey) live.clear();
  writeSecrets(dataPath, launchId, {
    ...(liveFoldersKey ? { liveFoldersKey } : {}),
    ...(clipboardLink ? { clipboard: clipboardLink } : {}),
    ...(harness && Object.keys(harness.environment).length ? { harnessEnvironment: harness.environment } : {}),
    ...(claudeCredentials ? { claudeCredentials } : {}),
    ...(o.vpn?.credentials ? { vpn: o.vpn.credentials } : {}),
    ...(o.vpn?.wireguardConfig ? { wireguardConfig: o.vpn.wireguardConfig } : {}),
    // Checked again on the configs the sandbox boots with: never when a project in it has git access below "full".
    ...(o.githubToken && githubTokenAllowed(config, others) ? { githubToken: o.githubToken } : {}),
    // Checked again here: only the kinds you share, and none a project in this sandbox turned off.
    ...withSharedAccounts(o.serviceAccounts, config, others),
    // Decided by prepareClaudeLogins; an empty list tells the sandbox to clear what an earlier launch left.
    ...(o.claudeLogins ? { claudeLogins: o.claudeLogins } : {}),
  });
  fs.writeFileSync(path.join(launchPath, 'env.cmd'), logonEnv(session.workspace), 'utf8');
  copyRuntime(o.packageRoot, launchPath);
  stageHooks(o.packageRoot, launchPath, o.run.scripts);
  // Developing the sandbox inside a sandbox: this PC's recent crash reports and logs (never for other projects).
  if (launchHasSandboxSource([workspaceHost, ...boot.projects.map((p) => p.host)], o.packageRoot))
    stagePcLogs(storageRoot, dataPath, launchPath);

  const enginePlan = engine.plan(
    buildLaunchPlan({
      config,
      memoryMb,
      mappings,
      launchPath,
      storage: o.dataMappings
        ? o.dataMappings.map((m) => ({ kind: 'folder' as const, host: m.host, guest: m.guest, readOnly: m.readOnly }))
        : [folderAttachment({ dataPath, guest: GUEST.data })],
    }),
  );
  for (const file of enginePlan.files) fs.writeFileSync(file.path, file.text, 'utf8');
  const wsbPath = enginePlan.entry;
  return {
    wsbPath,
    enginePlan,
    launchPath,
    launchId,
    sessionPath,
    memoryMb,
    freeMbAtStart: freeMb,
    loginNote,
    memoryNote:
      residentNote(askedMb, residentMb) ??
      (memoryMb < residentMb
        ? 'With vGPU the sandbox gets ' +
          Math.floor(memoryMb / 1024) +
          ' GB, not ' +
          Math.floor(residentMb / 1024) +
          " GB: Windows needs about 6 GB of this PC's free memory left over for it to start (" +
          Math.floor(freeMb / 1024) +
          ' GB free now).'
        : null) ??
      (config.sandbox.memoryMb === 'auto'
        ? memoryNote(
            decideMemory(
              config.sandbox,
              Math.floor((o.freeMemoryBytes ?? os.freemem()) / 1048576),
              Math.floor(os.totalmem() / 1048576),
              commitAvailableMb,
              o.commitLimitMb ?? null,
            ),
          )
        : null),
    bootConfig: config,
    widened: wide.widened,
    mappings,
    profile,
    personalization,
    databases,
    toolchains,
    projects: { ...boot, notes: [...boot.notes, ...wide.notes] },
    mappingNotes,
    clipboard,
  };
}
