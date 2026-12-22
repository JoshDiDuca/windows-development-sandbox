import path from 'node:path';
import { buildProgram, parseCli } from './args.js';
import { COMMANDS, commandSpec } from './manifest.js';
import { historyArgv, recordHistory } from './history.js';
import { menu } from './menu/index.js';
import { closest, validateOptions } from './validate.js';
import { loadConfig, setNewerVersionCheck, userDir } from '../core/config/index.js';
import { newerVersionHere } from '../host/update/index.js';
import { completePendingRestores } from '../host/install/index.js';
import * as commands from './commands/index.js';
import { fail } from '../core/util/index.js';
import { PACKAGE_ROOT, packageVersion } from '../core/package-info.js';
import { takeHiddenInstallNotice } from '../host/install/index.js';
import { c } from './output/index.js';
import { dropInheritedModulePath } from '../shared/system.js';
import { endsWithItsWork, withConfig, hoistConfig, withoutConfig } from './argv.js';
import { recordUnexpected, report, sawUnexpected } from './report.js';
import { versionText } from './version.js';
import { HANDLERS } from './commands/index.js';
import { definitionHandler, operationHandler } from './operations/index.js';
import { runUpdate } from '../app/features/updates/index.js';
import type { Context } from './commands/context.js';

const entry = path.join(PACKAGE_ROOT, 'dist', 'bin', 'sandbox.js');

export interface Preset {
  harness?: string;
  command?: string;
}

/** A first word that is no command and no agent, but close to one: "Did you mean: sandbox status?". */
function failOnTypo(word: string, agents: readonly string[]): void {
  const names = [...COMMANDS.filter((c) => !c.hidden).map((c) => c.name), ...agents];
  const hint = closest(word, names);
  if (hint)
    fail(
      'Unknown command "' + word + '". Did you mean: sandbox ' + hint + '?',
      'Run sandbox --help for the list of commands, or sandbox for the menu.',
    );
}

/** One yellow line, once per version, when this is not the managed install but one exists (it is hidden). */
function hiddenInstallNotice(storageRoot: string): void {
  try {
    const line = takeHiddenInstallNotice(storageRoot, PACKAGE_ROOT, packageVersion());
    if (line) console.log(c.yellow(line));
  } catch {
    // A note that cannot be saved is not worth stopping a start for.
  }
}

/** Runs an argv from the menu exactly as if it had been typed, reporting errors instead of throwing. */
const runFromMenu =
  (config: string | undefined) =>
  (argv: string[]): Promise<number> =>
    main(withConfig(argv, config)).catch((e: unknown) => report(e));

/**
 * CLI entry. `preset` lets wrapper binaries fix the command/agent (sandbox claude = launch --harness claude). No
 * arguments opens the menu; `sandbox <agent> [agent args]` starts that agent.
 */
export async function main(rawArgv: string[], preset: Preset = {}): Promise<number> {
  // Settings this version does not know are ignored only when a newer version has been here (they are its settings).
  setNewerVersionCheck(() => newerVersionHere(PACKAGE_ROOT, userDir(), packageVersion()));
  try {
    // Settings another account (the update task) could not put back for this user come back now.
    completePendingRestores(userDir());
  } catch {
    // A folder that cannot be read is tried again at the next start.
  }
  const argv = preset.command || preset.harness ? rawArgv : hoistConfig(rawArgv);
  const isAgent = (name: string | undefined): name is string => {
    if (!name || name.startsWith('-') || commandSpec(name)) return false;
    const at = argv.indexOf('--config');
    try {
      return Boolean(loadConfig(at >= 0 ? argv[at + 1] : undefined).config.harnesses[name]);
    } catch {
      return false;
    }
  };
  if (!preset.command && !preset.harness) {
    const version = versionText(withoutConfig(argv), PACKAGE_ROOT);
    if (version !== null) {
      console.log(version);
      return 0;
    }
    if (argv.length === 0)
      return process.stdin.isTTY ? main(['menu']) : (buildProgram(() => undefined).outputHelp(), 0);
    if (isAgent(argv[0])) return main(argv.slice(1), { harness: argv[0] });
    const first = argv.slice(0, 1)[0] as string | undefined;
    if (first && !first.startsWith('-') && !commandSpec(first) && first !== 'help') {
      const at = argv.indexOf('--config');
      let agents: string[] = [];
      try {
        agents = Object.keys(loadConfig(at >= 0 ? argv[at + 1] : undefined).config.harnesses);
      } catch {
        // A broken settings file: the commands alone are suggested.
      }
      failOnTypo(first, agents);
    }
  }
  const options = parseCli(preset.command ? [preset.command, ...argv] : argv, Boolean(preset.harness));
  if (preset.harness) options.harness = preset.harness;
  const typed = preset.harness
    ? ['launch', '--harness', preset.harness, ...argv]
    : preset.command
      ? [preset.command, ...argv]
      : argv;
  if (options.command === 'menu') {
    const menuCtx = commands.createContext(PACKAGE_ROOT, entry, options);
    hiddenInstallNotice(menuCtx.storageRoot);
    await commands.migrateBeforeCommand(menuCtx, options.command);
    commands.updatesBeforeCommand(entry, options.command);
    await commands.storageBeforeCommand(menuCtx, options.command);
    return menu(menuCtx, runFromMenu(options.config));
  }
  // Loaded only when asked for: normal commands never load test code.
  if (options.command === 'self-test')
    return (await import('../selftest/index.js')).selfTest(PACKAGE_ROOT, options.positionals, {
      affected: options.raw.affected === true,
      base: typeof options.raw.base === 'string' ? options.raw.base : undefined,
      serial: options.raw.serial === true,
      verbose: options.raw.verbose === true,
    });
  // repair must run even when the config file is broken (createContext would refuse it).
  if (options.command === 'repair') {
    keepInHistory(typed, []);
    return commands.repairCommand(PACKAGE_ROOT, entry, options);
  }
  // update works on the install, not on a sandbox: it needs no settings (and a broken file must not stop it).
  if (options.command === 'update')
    return (await definitionHandler(runUpdate)(commands.contextOrDefaults(PACKAGE_ROOT, entry, options))) ?? 0;
  const handler = operationHandler(options.command, options.positionals) ?? HANDLERS[options.command];
  if (!handler)
    return fail(
      'Unknown command "' + options.command + '".',
      'Run sandbox --help for the list of commands, or sandbox for the menu.',
    );
  const ctx = commands.createContext(PACKAGE_ROOT, entry, options);
  validateOptions(ctx);
  noteIgnoredSettings(ctx, options.command);
  if (options.command === 'launch') hiddenInstallNotice(ctx.storageRoot);
  await commands.migrateBeforeCommand(ctx, options.command);
  commands.updatesBeforeCommand(entry, options.command);
  await commands.storageBeforeCommand(ctx, options.command);
  // Only what parsed and validated is offered again by the menu, without the --config (it is the same every time).
  keepInHistory(typed, options.passthrough);
  return (await handler(ctx)) ?? 0;
}

/** Commands that run in the background: nobody reads what they print. */
const SILENT_COMMANDS = new Set(['_web', '_watch']);

/**
 * A settings file written by a newer version can hold settings this one does not know. They are ignored and kept in the
 * file; say so once per command, on stderr (stdout may be JSON).
 */
function noteIgnoredSettings(ctx: Context, command: string): void {
  const ignored = ctx.loaded.ignoredKeys ?? [];
  if (!ignored.length || SILENT_COMMANDS.has(command)) return;
  console.error(
    c.yellow(
      'Warning: config.json has settings this version does not know (' +
        ignored.join(', ') +
        '); a newer version wrote them. They are kept and ignored.',
    ),
  );
}

/** Remembers a typed command for the menu, minus whatever must never be kept (see historyArgv). */
function keepInHistory(typed: readonly string[], passthrough: readonly string[]): void {
  const argv = historyArgv(withoutConfig([...typed]), passthrough);
  if (argv) recordHistory(argv);
}

/** Commands that run for as long as the user uses them: an error nobody caught does not change their exit code. */
const KEEPS_RUNNING = new Set(['menu', '_web', '_watch', 'launch', 'attach', 'host', 'resume', 'start']);

/** True when `name` is one of the configured agents (`sandbox claude ...` typed directly). */
function isConfiguredAgent(name: string | undefined, argv: readonly string[]): boolean {
  if (!name || commandSpec(name)) return false;
  const at = argv.indexOf('--config');
  try {
    return Boolean(loadConfig(at >= 0 ? argv[at + 1] : undefined).config.harnesses[name]);
  } catch {
    return false;
  }
}

export function run(argv: string[], preset?: Preset): void {
  dropInheritedModulePath();
  // Background work that throws must not end the menu or the web server: the error is kept with its stack instead.
  process.on('unhandledRejection', (e) => recordUnexpected(e, 'unhandled rejection'));
  process.on('uncaughtException', (e) => recordUnexpected(e, 'uncaught exception'));
  const settled = main(argv, preset).then(
    (code) => {
      // A background error does not stop a command, but it must not end as a success either (an agent session and
      // the long-running commands keep their own code).
      // Only a background error asks (the config is read again to see whether `first` is an agent).
      const failedQuietly = (): boolean => {
        const first = withoutConfig(argv).find((a) => !a.startsWith('-'));
        const longLived =
          Boolean(preset?.harness) || KEEPS_RUNNING.has(first ?? 'menu') || isConfiguredAgent(first, argv);
        return !longLived;
      };
      process.exitCode = code === 0 && sawUnexpected() && failedQuietly() ? 1 : code;
    },
    (e: unknown) => {
      process.exitCode = report(e);
    },
  );
  if (endsWithItsWork(argv)) void settled.then(() => process.exit());
}
