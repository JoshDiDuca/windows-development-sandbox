// The updates area's work: checking, installing and going back for the program (UpdateService), automatic updates, and
// your saved settings (MigrateService). Talks only through io. The installer's own safety (rollback on failure; old
// versions kept while a sandbox runs) stays in host/update.
import { userDir } from '../../../core/config/index.js';
import { errMsg, fail, safeText } from '../../../core/util/index.js';
import { compareVersions, type SettingsProblem } from '../../../host/install/index.js';
import type { UpdateResult } from '../../../host/update/index.js';
import {
  AgentCommandsService,
  MigrateService,
  NPM_UPDATE_COMMAND,
  UpdateService,
} from '../../../cli/services/index.js';
import { implement } from '../../context.js';
import { cancelled, type InputOf, type OperationIO, type OutputOf } from '../../kernel/index.js';
import { describeResult, whereOf } from './update-lines.js';
import { stopOtherWebServer } from '../web/web.run.js';
import {
  migrateSettings,
  runUpdate,
  updatesStatus,
  updatesVersions,
  type UpdatesStatus,
  type Versions,
} from './updates.def.js';

/** The question after a switch to an older version that refuses some of your settings; says what is left either way. */
async function settingsQuestion(service: UpdateService, problem: SettingsProblem, io: OperationIO): Promise<void> {
  const keys = problem.keys.length ? problem.keys.join(', ') : 'what is listed above';
  const refused = problem.version + ' will refuse your settings until you remove: ' + keys + '.';
  io.log(safeText(problem.version + ' does not know a setting in config.json: ' + keys + '.'), 'warn');
  if (problem.offer === 'none') return io.log(safeText(refused), 'warn');
  const strip = problem.offer === 'strip';
  const ask = async (question: Parameters<OperationIO['confirm']>[0]): Promise<boolean> => {
    try {
      return await io.confirm(question);
    } catch {
      // No terminal to ask on: the version is installed; the sentence below says what is left.
      return false;
    }
  };
  const yes = await ask({
    title: strip
      ? 'Take ' + keys + ' out of config.json while ' + problem.version + ' runs?'
      : 'Use the settings you had with ' + problem.version + ' (saved ' + (problem.savedOn ?? 'earlier') + ')?',
    lines: strip
      ? [
          'Every other setting stays, your protections included.',
          'Yours are saved whole and come back when you update.',
        ]
      : ['Yours are kept for when you update.'],
    yes: strip ? 'Take out' : 'Use them',
    implied: false,
  });
  if (yes && (await service.fixSettings(problem))) return io.log(problem.version + ' accepts your settings now.');
  // Last resort, asked on its own and never answered by a blanket --yes: the built-in defaults loosen protections.
  if (strip && yes) {
    const defaults = await ask({
      title: 'Run ' + problem.version + ' on its built-in defaults instead?',
      lines: [
        'Taking the settings out was not enough. The defaults replace every setting you made: networking, git access, clipboard and the rest fall back to them.',
        'Yours are saved whole and come back when you update.',
      ],
      yes: 'Use the defaults',
      danger: true,
      skipWithYes: true,
      implied: false,
    });
    if (defaults && (await service.fixSettings(problem, true)))
      return io.log(problem.version + ' runs on its defaults; yours come back when you update.', 'warn');
  }
  io.log(safeText(refused), 'warn');
}

/** An install for everyone moved back: only the one who ran it had the settings checked. */
function eachUserNote(service: UpdateService, io: OperationIO): void {
  if (service.settingsSkipped()) {
    io.log(
      'Your settings were not copied or checked: this window runs as another account than the one signed in at this PC.',
      'warn',
    );
    io.log('Each user: run sandbox-rescue -Settings once.', 'warn');
    return;
  }
  const status = service.status();
  if (status.scope === 'machine' && status.held) io.log('Each user: run sandbox-rescue -Settings once.', 'warn');
}

/** What an install of one exact version says when it ended. */
function installedLine(result: UpdateResult): string {
  if (result.kind === 'installed')
    return (
      'Now on ' +
      result.version +
      '.' +
      (result.held ? ' Automatic updates are off until you update.' : '') +
      (result.endedHold ? ' Automatic updates are on again.' : '')
    );
  if (result.kind === 'failed') {
    const done = describeResult(result, false);
    return fail(done.line);
  }
  if (result.kind === 'skipped') return 'You are on ' + result.current + ' already.';
  return '';
}

/** sandbox update --version x.y.z, and --pick: any release, also an older one. */
async function installExact(
  service: UpdateService,
  input: InputOf<typeof runUpdate>,
  io: OperationIO,
): Promise<OutputOf<typeof runUpdate>> {
  const status = service.status();
  const list: Versions = await service.versions();
  let version = input.version;
  if (input.pick) {
    const rows = list.rows.filter((r) => !r.current);
    if (!rows.length) fail('There is no other version to install.', 'Connect to GitHub to list more.');
    version = await io.choose({
      title: 'Install which version?',
      choices: rows.map((r) => ({
        value: r.version,
        label: r.version + (r.date ? '  ' + r.date : ''),
        description: [r.installed ? 'installed' : null, r.previous ? 'previous' : null, r.newest ? 'newest' : null]
          .filter((m) => m !== null)
          .join(', '),
      })),
      initial: rows.find((r) => r.previous)?.version ?? rows[0].version,
      noTerminal: { message: 'Cannot ask here (no terminal).', fix: 'Name the version: --version x.y.z.' },
    });
    if (!version) cancelled('Nothing was changed.');
  }
  if (!version) return { line: '', latest: null };
  if (version === status.version) return { line: 'You are on ' + version + ' already.', latest: null };
  const older = compareVersions(version, status.version) < 0;
  const newest = list.rows.find((r) => r.newest)?.version ?? null;
  const toNewest = newest === version;
  const lines = toNewest
    ? status.held
      ? ['You are on the newest version again; automatic updates go back on.']
      : []
    : older || status.held
      ? ['Automatic updates stay off until you update.']
      : [];
  const yes = await io.confirm({
    title: 'Install ' + version + (older ? ' (older than ' + status.version + ')' : '') + '?',
    lines,
    yes: 'Install',
    danger: true,
    implied: true,
  });
  if (!yes) cancelled('Nothing was changed.');
  io.progress('Installing ' + version);
  const result = await service.install(version, input.force);
  const line = installedLine(result);
  const problem = result.kind === 'installed' ? (result.settings ?? service.settingsProblem()) : null;
  if (result.kind === 'installed' && result.settingsKeptAt)
    io.log('Your settings from before are kept in ' + result.settingsKeptAt + '.');
  if (problem) await settingsQuestion(service, problem, io);
  eachUserNote(service, io);
  return { line, latest: null };
}

/** sandbox update's work, given the service (tests pass their own). */
export async function updateWith(
  service: UpdateService,
  input: InputOf<typeof runUpdate>,
  io: OperationIO,
): Promise<OutputOf<typeof runUpdate>> {
  if (!service.managed)
    return { line: 'This copy was installed with npm. Update it with: ' + NPM_UPDATE_COMMAND, latest: null };
  // The scheduled task (it may outlive a removal that needed admin) and background starts only run when updates are on.
  if (input.unattended && !input.auto && !service.status().autoUpdate) return { line: '', latest: null };
  if (input.auto) {
    io.progress('Turning automatic updates ' + input.auto);
    service.setAuto(input.auto === 'on');
    return { line: 'Automatic updates are ' + input.auto + '.', latest: null };
  }
  if (input.pick || input.version) return installExact(service, input, io);
  if (input.rollback) {
    const { version, rollbackTo } = service.status();
    const target = rollbackTo ?? 'the version before the last update';
    const yes = await io.confirm({
      title: 'Go back from version ' + version + ' to ' + target + '?',
      lines: ['Takes effect the next time you start it.', 'Automatic updates stay off until you update.'],
      yes: 'Go back',
      danger: true,
      noTerminal: { message: 'Cannot ask here (no terminal).', fix: 'Add --yes to go back without asking.' },
    });
    if (!yes) cancelled('Nothing was changed.');
    const back = await service.rollback(input.force);
    const problem = service.settingsProblem();
    if (problem) await settingsQuestion(service, problem, io);
    eachUserNote(service, io);
    return {
      line:
        'Went back to ' + back + '.' + (service.status().held ? ' Automatic updates are off until you update.' : ''),
      latest: null,
    };
  }
  if (input.check) {
    io.progress('Looking for a newer version');
    const found = await service.check();
    if (found.available && found.latest)
      return {
        line: 'Version ' + found.latest.version + ' is available (you have ' + found.current + ').',
        latest: found.latest.version,
      };
    if (found.blocked)
      return {
        line: 'A newer version exists but failed to install before; you have ' + found.current + '.',
        latest: null,
      };
    return { line: 'You have the newest version (' + found.current + ').', latest: null };
  }
  // Implied: the command line never asks (typing it was the decision, and --unattended runs from a task); the menu and
  // the web ask, because they replace the program from a click.
  const held = service.status().held;
  const go = await io.confirm({
    title: 'Install the newest version if there is one?',
    lines: [
      ...(held ? ['Ends the hold at ' + held.version + '.'] : []),
      'The program files are replaced. Open a new terminal afterwards to use it.',
      'A running sandbox keeps the version it started with until it restarts.',
    ],
    yes: 'Install',
    danger: true,
    implied: true,
  });
  if (!go) cancelled();
  io.progress('Installing the newest version');
  const result = await service.run(input.unattended);
  const done = describeResult(result, input.unattended);
  if (done.code !== 0) fail(done.line);
  if (result?.kind === 'installed' && result.endedHold)
    return { line: 'Installed ' + result.version + '; automatic updates are on again.', latest: null };
  return { line: done.line, latest: null };
}

export const runUpdateRun = implement(runUpdate, async (ctx, input, io) => {
  // A folder of the user's choosing is installed from only on the command line (the web and the menu send no feed).
  if (input.feed !== undefined && input.feed !== ctx.options.feed) fail('--feed works only on the command line.');
  const service = UpdateService.forPackage(ctx.packageRoot, input.feed, { userDir: userDir() });
  const result = await updateWith(service, input, io);
  // The web UI server of the version just left would keep running its old files: stop it (never the one asking).
  if (service.managed && !input.check && !input.auto && !input.unattended) {
    try {
      const now = service.status().version;
      const was = await stopOtherWebServer(ctx, now, service.activeEntry(), service.activeNodeExe());
      if (was?.restarting) io.log('The web UI restarts on ' + now + ' in a moment (it ran ' + was.ran + ').');
      else if (was) io.log('Stopped the web UI (it ran ' + was.ran + ').');
    } catch {
      // The update worked; a web server that did not stop is found by the next 'web start'.
    }
  }
  // The agent commands (claude, codex ...) point at the program: bring them in line with what is installed now.
  if (ctx.loaded.config.agentCommands.enabled && !input.check && !input.rollback && !input.auto) {
    try {
      new AgentCommandsService(ctx).reconcile(ctx.loaded.config);
    } catch {
      // The update itself worked; the agent commands are put right at the next launch.
    }
  }
  return result;
});

/** sandbox migrate's work, given the service (tests pass their own). */
export async function migrateWith(
  service: MigrateService,
  input: InputOf<typeof migrateSettings>,
  io: OperationIO,
): Promise<OutputOf<typeof migrateSettings>> {
  if (input.restore) {
    const restore = input.restore;
    const yes = await io.confirm({
      title: 'Put back the files saved in ' + restore + '? Your current settings files are replaced.',
      yes: 'Put back',
      danger: true,
      noTerminal: { message: 'Cannot ask here (no terminal).', fix: 'Add --yes to put them back without asking.' },
    });
    if (!yes) cancelled('Nothing was changed.');
    service.restore(restore);
    return { line: 'Put back the files saved in ' + restore + '.' };
  }
  if (input.dryRun) {
    const plan = service.plan();
    if (!plan.length) return { line: 'Nothing to update.' };
    io.log('Would update:');
    for (const line of plan) io.log('  ' + line);
    return { line: '' };
  }
  const result = await service.run((line) => io.log(line, 'muted'));
  const sentences: string[] = [];
  if (result.applied.length) sentences.push('Updated: ' + result.applied.join(', ') + '.');
  else if (!result.postponed.length) sentences.push('Nothing to update.');
  if (result.postponed.length) sentences.push('Waiting for no sandbox to run: ' + result.postponed.join(', ') + '.');
  const last = sentences.pop() ?? 'Nothing to update.';
  for (const s of sentences) io.log(s);
  return { line: last };
}

export const migrateSettingsRun = implement(migrateSettings, (ctx, input, io) =>
  migrateWith(new MigrateService(whereOf(ctx)), input, io),
);

/** What the page shows: the program's state and saved settings, each read on its own (one failure keeps the rest). */
export const updatesStatusRun = implement(updatesStatus, (ctx): UpdatesStatus => {
  let program: Omit<UpdatesStatus, 'settings'>;
  try {
    const service = UpdateService.forPackage(ctx.packageRoot, undefined, { userDir: userDir() });
    const s = service.status();
    program = {
      held: s.held?.version ?? null,
      rescue: s.rescue ?? false,
      managed: s.managed,
      version: s.version,
      scope: s.scope,
      autoUpdate: s.autoUpdate,
      autoOffText: s.autoOffText ?? null,
      previous: s.rollbackTo ?? s.state.previous ?? null,
      failed: s.state.failed ? { version: s.state.failed.version, reason: s.state.failed.reason } : null,
      latest: service.lastFound(),
      npmCommand: NPM_UPDATE_COMMAND,
      error: null,
    };
  } catch (e) {
    program = {
      held: null,
      rescue: false,
      managed: false,
      version: '',
      scope: null,
      autoUpdate: false,
      autoOffText: null,
      previous: null,
      failed: null,
      latest: null,
      npmCommand: NPM_UPDATE_COMMAND,
      error: errMsg(e),
    };
  }
  let settings: UpdatesStatus['settings'];
  try {
    settings = { pending: new MigrateService(whereOf(ctx)).plan(), error: null };
  } catch (e) {
    settings = { pending: [], error: errMsg(e) };
  }
  return { ...program, settings };
});

/** What the page shows for sandbox versions: every release and every installed version, newest first. */
export const updatesVersionsRun = implement(updatesVersions, async (ctx): Promise<Versions> => {
  const service = UpdateService.forPackage(ctx.packageRoot, undefined, { userDir: userDir() });
  if (!service.managed)
    fail(
      'This copy was installed with npm, so it cannot install other versions.',
      'Update it with: ' + NPM_UPDATE_COMMAND,
    );
  return service.versions();
});
