// `agent-sandbox self-test [suite...]`: offline logic and security tests, plus live tests of the session daemon,
// ptyhost and the git guard when running on Windows (they need csc.exe and ConPTY, both part of Windows 10/11). They
// start real processes (the guest runtime, the daemon, csc, git), so they only run on a throwaway machine.
//
// Each area is one suite in its own *.test.ts file; the list below is the order they run in. Give suite names (or a
// comma-separated list) to run only those: `sandbox self-test config`, `npm test -- live-daemon`.
import os from 'node:os';
import path from 'node:path';
import { errMsg } from '../core/util/index.js';
import { createFixtures } from './support/fixtures.js';
import { createHarness, type RunningHarness } from './support/harness.js';
import { liveTestsAvailable } from './support/live.js';
import { watchMachinePath } from './support/machine-path.js';
import type { Suite } from './support/suite.js';
import { changedFiles, describeSelection, findMentions, loadReach, selectSuites } from './runner/affected.js';
import { runWithLanes, printSummaryRows } from './runner/lanes-run.js';
import { workerCount } from './runner/lanes.js';
import { doneMarker, suiteMarker } from './runner/markers.js';
import { accountsSuite } from './accounts.test.js';
import { serviceAccountsSuite } from './service-accounts.test.js';
import { persistedInstallsSuite } from './persisted-installs.test.js';
import { pcInstallsSuite } from './pc-installs.test.js';
import { steamSuite } from './steam.test.js';
import { enginesSuite } from './engines.test.js';
import { mixamoSuite } from './mixamo.test.js';
import { unitySuite } from './unity.test.js';
import { unitySetupSuite } from './unity-setup.test.js';
import { unityAccountsSuite } from './unity-accounts.test.js';
import { unityPageSuite } from './unity-page.test.js';
import { unityAgentSuite } from './unity-agent.test.js';
import { fivemSuite } from './fivem.test.js';
import { agentsWebSuite } from './agents-web.test.js';
import { storeAppSuite } from './store-app.test.js';
import { credentialsSuite } from './credentials.test.js';
import { vpnSuite } from './vpn.test.js';
import { githubSuite } from './github.test.js';
import { agentCommandsSuite } from './agent-commands.test.js';
import { fileLockSuite } from './file-lock.test.js';
import { ownershipSuite } from './ownership.test.js';
import { agentAccountsSuite } from './agent-accounts.test.js';
import { channelSuite } from './channel.test.js';
import { heavyLoadSuite } from './heavy-load.test.js';
import { cliSuite } from './cli.test.js';
import { agentPathsSuite } from './agent-paths.test.js';
import { agentSettingsSuite } from './agent-settings.test.js';
import { claudeSettingsSuite } from './claude-settings.test.js';
import { claudePluginsSuite } from './claude-plugins.test.js';
import { cmdlineSuite } from './cmdline.test.js';
import { pnpmRcSuite } from './pnpm-rc.test.js';
import { bunShimSuite } from './bun-shim.test.js';
import { sdkResolverSuite } from './sdk-resolver.test.js';
import { nodeBindSuite } from './node-bind.test.js';
import { shimArgsSuite } from './shim-args.test.js';
import { configSuite } from './config.test.js';
import { recommendSuite } from './recommend.test.js';
import { clipboardSuite } from './clipboard.test.js';
import { migrateSuite } from './migrate.test.js';
import { storageSuite } from './storage.test.js';
import { updateSuite } from './update.test.js';
import { installSuite } from './install.test.js';
import { powershellVariablesSuite } from './powershell-variables.test.js';
import { sharedUseSuite } from './shared-use.test.js';
import { updateServiceSuite } from './update-service.test.js';
import { sharingSuite } from './sharing.test.js';
import { dataSuite } from './data.test.js';
import { detectSuite } from './detect.test.js';
import { generateSuite } from './generate.test.js';
import { engineSuite } from './engine.test.js';
import { containedSuite } from './contained.test.js';
import { buildDiskSuite } from './build-disk.test.js';
import { storageHelperSuite } from './storage-helper.test.js';
import { hcsSuite } from './hcs.test.js';
import { liveFoldersSuite } from './live-folders.test.js';
import { gitAccessSuite } from './git-access.test.js';
import { gitLocalSuite } from './git-local.test.js';
import { gitSuite } from './git.test.js';
import { guestBootSuite } from './guest-boot.test.js';
import { hostileInputSuite } from './hostile-input.test.js';
import { hostSimSuite } from './host-sim.test.js';
import { linksSuite } from './links.test.js';
import { liveDaemonSuite } from './live-daemon.test.js';
import { liveGitHooksSuite, liveGitSuite } from './live-git.test.js';
import { liveProjectsSuite } from './live-projects.test.js';
import { localConfigSuite } from './local-config.test.js';
import { mirrorSuite } from './mirror.test.js';
import { networkSuite } from './network.test.js';
import { personalizationSuite } from './personalization.test.js';
import { projectsSuite } from './projects.test.js';
import { repairSuite } from './repair.test.js';
import { healthSuite } from './health.test.js';
import { vmCrashSuite } from './vm-crash.test.js';
import { repoGuardSuite } from './repo-guard.test.js';
import { liveWorktreeTidySuite, worktreeTidySuite } from './worktree-tidy.test.js';
import { secretsSuite } from './secrets.test.js';
import { setupSuite } from './setup.test.js';
import { syncSuite } from './sync.test.js';
import { testGuardSuite } from './test-guard.test.js';
import { toolchainsSuite } from './toolchains.test.js';
import { linkShimSuite } from './link-shim.test.js';
import { freezeCasesSuite } from './freeze-cases.test.js';
import { freezeLogSuite } from './freeze-log.test.js';
import { freezeReportSuite } from './freeze-report.test.js';
import { bashLauncherSuite } from './bash-launcher.test.js';
import { gitRuntimeSuite } from './git-runtime.test.js';
import { flightRecorderSuite } from './flight-recorder.test.js';
import { webSuite } from './web.test.js';
import { remoteSuite } from './remote.test.js';
import { workspaceSuite } from './workspace.test.js';
import { workspaceViewSuite } from './workspace-view.test.js';
import { liveNetworkSuite } from './live-network.test.js';
import { clipboardLiveSuite } from './clipboard-live.test.js';
import { liveTerminalSuite } from './live-terminal.test.js';
import { gitGcSuite } from './git-gc.test.js';
import { hygieneSuite } from './hygiene.test.js';
import { agentNoticeSuite } from './agent-notice.test.js';
import { appSuite } from './app.test.js';
import { uiTextSuite } from './ui-text.test.js';
import { menuCoverageSuite } from './menu-coverage.test.js';
import { auditSuite } from './audit.test.js';
import { bootRunnerSuite } from './boot-runner.test.js';
import { buildDiskGuestSuite, liveBuildDiskSuite } from './build-disk-guest.test.js';
import { bootConsoleSuite } from './boot-console.test.js';
import { layoutSuite } from './layout.test.js';
import { menuSuite } from './menu.test.js';
import { menuPerfSuite } from './menu-perf.test.js';
import { resumeSuite } from './resume.test.js';
import { testRunnerSuite } from './test-runner.test.js';
import { laneJobSuite } from './lane-job.test.js';

/** Every suite, in the order they run. The live ones come last: they are the slowest and need Windows. */
export const SUITES: Suite[] = [
  // settings and project files
  configSuite,
  recommendSuite,
  clipboardSuite,
  migrateSuite,
  storageSuite,
  updateSuite,
  updateServiceSuite,
  installSuite,
  powershellVariablesSuite,
  sharingSuite,
  sharedUseSuite,
  workspaceSuite,
  localConfigSuite,
  // the generated sandbox and the guest that boots it
  generateSuite,
  engineSuite,
  containedSuite,
  buildDiskSuite,
  storageHelperSuite,
  hcsSuite,
  liveFoldersSuite,
  guestBootSuite,
  mirrorSuite,
  projectsSuite,
  resumeSuite,
  // syncing with this PC
  syncSuite,
  accountsSuite,
  credentialsSuite,
  vpnSuite,
  githubSuite,
  serviceAccountsSuite,
  pcInstallsSuite,
  workspaceViewSuite,
  auditSuite,
  // an untrusted sandbox: what the host refuses to do with what it finds
  linksSuite,
  channelSuite,
  heavyLoadSuite,
  vmCrashSuite,
  gitAccessSuite,
  gitLocalSuite,
  gitSuite,
  repoGuardSuite,
  worktreeTidySuite,
  liveWorktreeTidySuite,
  secretsSuite,
  hostileInputSuite,
  webSuite,
  remoteSuite,
  testGuardSuite,
  // pure helpers and the command line
  layoutSuite,
  testRunnerSuite,
  laneJobSuite,
  bootRunnerSuite,
  buildDiskGuestSuite,
  liveBuildDiskSuite,
  bootConsoleSuite,
  toolchainsSuite,
  linkShimSuite,
  bashLauncherSuite,
  gitRuntimeSuite,
  flightRecorderSuite,
  freezeCasesSuite,
  freezeLogSuite,
  freezeReportSuite,
  persistedInstallsSuite,
  steamSuite,
  enginesSuite,
  mixamoSuite,
  unitySuite,
  unitySetupSuite,
  unityAccountsSuite,
  unityPageSuite,
  unityAgentSuite,
  fivemSuite,
  agentsWebSuite,
  storeAppSuite,
  detectSuite,
  networkSuite,
  personalizationSuite,
  cmdlineSuite,
  pnpmRcSuite,
  bunShimSuite,
  sdkResolverSuite,
  nodeBindSuite,
  shimArgsSuite,
  agentPathsSuite,
  agentSettingsSuite,
  claudeSettingsSuite,
  claudePluginsSuite,
  setupSuite,
  dataSuite,
  repairSuite,
  healthSuite,
  appSuite,
  uiTextSuite,
  menuCoverageSuite,
  cliSuite,
  menuSuite,
  menuPerfSuite,
  agentCommandsSuite,
  agentAccountsSuite,
  fileLockSuite,
  ownershipSuite,
  // every command as its own process
  hostSimSuite,
  // real processes
  liveDaemonSuite,
  liveProjectsSuite,
  liveGitSuite,
  liveGitHooksSuite,
  liveNetworkSuite,
  clipboardLiveSuite,
  liveTerminalSuite,
  gitGcSuite,
  hygieneSuite,
  agentNoticeSuite,
];

/** Windows Sandbox (its user is always WDAGUtilityAccount) or a GitHub Actions runner: never someone's PC. */
export function onThrowawayMachine(): boolean {
  return os.userInfo().username.toLowerCase() === 'wdagutilityaccount' || process.env.GITHUB_ACTIONS === 'true';
}

interface Result {
  suite: Suite;
  checks: number;
  failed: number;
  seconds: number;
  note?: string;
}

/** A lane child of the parallel runner (runner/lanes-run.ts): prints markers around each suite and no summary. */
const LANE_MODE = process.env.AGENT_SANDBOX_TEST_LANE === '1';

const withDeadline = async <T>(work: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(what + ' did not finish within ' + Math.round(ms / 1000) + ' s')), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
};

const runSuite = async (suite: Suite, t: RunningHarness, f: ReturnType<typeof createFixtures>): Promise<Result> => {
  const checksBefore = t.checks();
  const failedBefore = t.failures();
  const started = Date.now();
  let note: string | undefined;
  if (LANE_MODE) console.log(suiteMarker(suite.name));
  if (suite.live && !liveTestsAvailable()) {
    t.section(suite.name);
    t.skip(suite.title + ' (needs Windows with the .NET Framework compiler)');
    note = 'skipped';
  } else {
    try {
      await withDeadline(Promise.resolve(suite.run(t, f)), suite.timeoutMs ?? 120000, 'suite "' + suite.name + '"');
    } catch (e) {
      t.check(
        false,
        'suite "' + suite.name + '" stopped with an unexpected error',
        errMsg(e) + (e instanceof Error && e.stack ? '\n' + e.stack : ''),
      );
    }
  }
  const result: Result = {
    suite,
    checks: t.checks() - checksBefore,
    failed: t.failures() - failedBefore,
    seconds: (Date.now() - started) / 1000,
    note,
  };
  if (LANE_MODE) console.log(doneMarker(suite.name, result.checks, result.failed, result.seconds, note));
  return result;
};

/** Resolves "a,b" / ["a", "b"] to suites; throws with the list of valid names for an unknown one. */
export function pickSuites(names: string[]): Suite[] {
  const wanted = names
    .flatMap((n) => n.split(','))
    .map((n) => n.trim())
    .filter(Boolean);
  if (wanted.length === 0) return SUITES;
  const unknown = wanted.filter((name) => !SUITES.some((s) => s.name === name));
  if (unknown.length)
    throw new Error('No test suite called ' + unknown.join(', ') + '. Suites: ' + SUITES.map((s) => s.name).join(', '));
  return SUITES.filter((s) => wanted.includes(s.name));
}

export interface SelfTestOptions {
  /** Only the suites this change can reach (runner/affected.ts). */
  affected?: boolean;
  /** `affected`: compare with this ref (default: the merge-base with master). */
  base?: string;
  /** One suite after another in this process, as before. */
  serial?: boolean;
  /** Print every suite's output, not only failed ones. */
  verbose?: boolean;
}

export async function selfTest(
  packageRoot: string,
  suiteNames: string[] = [],
  options: SelfTestOptions = {},
): Promise<number> {
  // The whole run (all lanes) must leave the machine's PATH as it found it.
  // Only this run's own temp folders count (the run id is in their names; lanes inherit it): another agent's run on
  // the same machine may be writing too, and is not this run's fault.
  const watching = !LANE_MODE && onThrowawayMachine();
  if (watching) process.env.AGENT_SANDBOX_TEST_RUN = Math.random().toString(36).slice(2, 8) + '-';
  const changed = watching ? await watchMachinePath() : null;
  const code = await runSelfTest(packageRoot, suiteNames, options);
  const runId = process.env.AGENT_SANDBOX_TEST_RUN ?? '';
  const added = changed && runId ? (await changed()).filter((f) => f.includes('agent-sandbox-test-' + runId)) : [];
  if (!added.length) return code;
  console.log(
    '\nFAIL  the run changed the machine PATH (a test wrote the real registry): added ' +
      added.length +
      ' folders, e.g. ' +
      added.slice(0, 3).join('; ') +
      '\n1 TEST(S) FAILED (machine PATH guard; the line "ALL TESTS PASSED" above does not count)',
  );
  return 1;
}

async function runSelfTest(packageRoot: string, suiteNames: string[], options: SelfTestOptions): Promise<number> {
  if (!onThrowawayMachine()) {
    console.error(
      "The self-test only runs inside a Windows Sandbox, so it can never change this PC.\nRun it there: `sandbox start` in this folder, then `npm test` in the sandbox's terminal.",
    );
    return 1;
  }
  let chosen: Suite[];
  try {
    chosen = pickSuites(suiteNames);
  } catch (e) {
    console.error(errMsg(e));
    return 1;
  }
  let scope: string | null = null;
  if (options.affected) {
    const changed = await changedFiles(packageRoot, options.base);
    if (typeof changed === 'string') {
      console.log('everything: ' + changed);
    } else {
      const sel = selectSuites(changed.files, chosen, loadReach(packageRoot, chosen), (f) =>
        findMentions(packageRoot, f),
      );
      console.log(describeSelection(sel, chosen.length, changed.base, changed.files));
      chosen = chosen.filter((s) => sel.suites.includes(s.name));
      if (!sel.everything) scope = 'affected: ' + chosen.length + ' of ' + SUITES.length + ' suites';
    }
  }
  if (chosen.length > 1 && !options.serial && !LANE_MODE) {
    // Each lane is a child process that runs this function again with --serial.
    process.env.AGENT_SANDBOX_SELFTEST = '1';
    return runWithLanes(chosen, { workers: workerCount(), scope, verbose: options.verbose === true });
  }
  // Defence in depth (shared/test-guard.ts): with this set, host code refuses outward actions and writes outside temp.
  process.env.AGENT_SANDBOX_SELFTEST = '1';
  const t = createHarness(packageRoot);
  // The machine folder too: a real machine config (an all-users install) must never change what the tests load.
  const saved = {
    home: process.env.AGENT_SANDBOX_HOME,
    machine: process.env.AGENT_SANDBOX_MACHINE_HOME,
    windir: process.env.WINDIR,
    localAppData: process.env.LOCALAPPDATA,
  };
  process.env.AGENT_SANDBOX_HOME = path.join(t.temp, 'user-home');
  process.env.AGENT_SANDBOX_MACHINE_HOME = path.join(t.temp, 'machine-home');
  // The old storage folder (%LOCALAPPDATA%\AgentSandbox) of this PC must not change what the migrations decide.
  process.env.LOCALAPPDATA = t.dir('local-app-data');
  const results: Result[] = [];
  try {
    const f = createFixtures(t);
    for (const suite of chosen) results.push(await runSuite(suite, t, f));
  } catch (e) {
    t.check(false, 'unexpected error: ' + errMsg(e), e instanceof Error ? e.stack : undefined);
  } finally {
    if (saved.home === undefined) delete process.env.AGENT_SANDBOX_HOME;
    else process.env.AGENT_SANDBOX_HOME = saved.home;
    if (saved.machine === undefined) delete process.env.AGENT_SANDBOX_MACHINE_HOME;
    else process.env.AGENT_SANDBOX_MACHINE_HOME = saved.machine;
    if (saved.localAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = saved.localAppData;
    if (saved.windir === undefined) delete process.env.WINDIR;
    else process.env.WINDIR = saved.windir;
    t.dispose();
  }
  if (results.length > 1 && !LANE_MODE)
    printSummaryRows(
      results.map((r) => ({
        name: r.suite.name,
        checks: r.checks,
        failed: r.failed,
        seconds: r.seconds,
        note: r.note,
      })),
    );
  const failures = t.failures();
  if (!LANE_MODE) {
    const tail = scope ? ' (' + scope + ')' : '';
    console.log(failures === 0 ? '\nALL TESTS PASSED' + tail : '\n' + failures + ' TEST(S) FAILED' + tail);
  }
  return failures === 0 ? 0 : 1;
}
