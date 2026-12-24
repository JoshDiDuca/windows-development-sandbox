// agent-account: named second logins for agents. Usage in USAGE below. Runs in a terminal tab: nothing waits on it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_LOGINS_FOLDER, type ClaudeLogin } from '../../shared/accounts/claude-logins.js';
import { errMsg } from '../../core/util/errors.js';
import { SYSTEM } from '../../shared/system.js';
import { localDir, toolsDir } from '../runtime/paths.js';
import { claudeDir, session, stateDir } from '../runtime/session.js';
import { warn } from '../runtime/log.js';
import { exists } from '../runtime/fs.js';
import { agentCommand, agentPaths, codexConfigOwned, MAX_CODEX_CONFIG_BYTES, pendingPath } from './agent-files.js';
import {
  configOf,
  leadsToMain,
  linkOf,
  loginEnv,
  otherSignIn,
  readClaudeLogins,
  saysLoggedIn,
  startCheck,
  tabOnMain,
  viewOf,
  type LoginPlaces,
} from './claude-logins.js';
import { approveKey, prepareView, syncView } from './claude-view.js';
import {
  ACCOUNT_KINDS,
  AgentAccountStore,
  KNOWN_COMMANDS,
  NOT_SUPPORTED,
  accountCommand,
  accountEnv,
  accountKind,
  accountTable,
  agentsTable,
  cleanToken,
  commandProblem,
  foreignCommands,
  joinPasted,
  legacyArguments,
  managerShimText,
  nameProblem,
  planLoginShims,
  planShims,
  shellShim,
  syncShims,
  type Account,
  type ShimPlan,
} from './agent-accounts.js';

const USAGE = [
  'Usage: agent-account [list [agent]]            the saved accounts',
  '       agent-account add <agent> <name>        save another login (then start it with <agent>-<name>)',
  '       agent-account remove <agent> <name>     delete one',
  '       agent-account agents                    which agents can have accounts',
  'Names: lowercase letters, digits and hyphens (personal, work-2). claude-user <name> still works for Claude.',
].join('\n');

const binDir = path.join(localDir, 'bin');
const store = new AgentAccountStore(path.join(stateDir, 'agent-accounts'), warn);
const localRoot = path.join(localDir, 'agent-accounts');

export const loginPlaces: LoginPlaces = {
  stateRoot: path.join(stateDir, CLAUDE_LOGINS_FOLDER),
  mainDir: claudeDir,
  localRoot: path.join(localDir, CLAUDE_LOGINS_FOLDER),
  warn,
};

/** The logins saved on the PC that this sandbox was given. */
async function savedLogins(): Promise<readonly ClaudeLogin[]> {
  return (await readClaudeLogins(loginPlaces)).logins;
}

async function savedLogin(name: string): Promise<ClaudeLogin | null> {
  const logins = await savedLogins();
  const lower = name.toLowerCase();
  return logins.find((l) => l.name === name) ?? logins.find((l) => l.name.toLowerCase() === lower) ?? null;
}

function configuredAgents(): NonNullable<typeof session.agents> {
  return session.agents ?? {};
}

/** Commands that exist apart from account shims: known ones, the configured agents', files in the bin folder that
 *  this code did not write. */
async function baseTaken(): Promise<Set<string>> {
  const taken = new Set<string>(KNOWN_COMMANDS);
  for (const [name, harness] of Object.entries(configuredAgents()))
    taken.add(agentCommand(name, harness).toLowerCase());
  for (const c of await foreignCommands(binDir)) taken.add(c);
  return taken;
}

/** baseTaken plus every program on PATH (the boot does not scan PATH: the toolchains are still installing). */
async function takenCommands(): Promise<Set<string>> {
  const taken = await baseTaken();
  for (const login of await savedLogins()) taken.add(login.command);
  const exts = new Set(
    (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean).concat('.ps1'),
  );
  const seen = new Set<string>([binDir.toLowerCase()]);
  const dirs: string[] = [];
  for (const d of (process.env.PATH ?? '').split(';')) {
    const key = d.trim().toLowerCase();
    if (key && !seen.has(key) && dirs.length < 256) {
      seen.add(key);
      dirs.push(d.trim());
    }
  }
  for (const dir of dirs) {
    let files: string[] = [];
    try {
      files = await fs.promises.readdir(dir);
    } catch {
      continue; // A PATH entry that does not exist or cannot be read has no commands to clash with.
    }
    for (const f of files) {
      const p = path.parse(f);
      if (exts.has(p.ext.toLowerCase())) taken.add(p.name.toLowerCase());
    }
  }
  return taken;
}

/** Boot, after add/remove and when the PC sends its logins: moves old claude-user accounts, then writes
 *  `agent-account.cmd`, `claude-user.cmd`, one shim per saved account of a configured agent and one per login saved
 *  on the PC; old ones go. Never throws; problems go to the log. */
export async function refreshShims(): Promise<void> {
  try {
    await store.migrateLegacy(path.join(stateDir, 'claude-users'));
    const agents = configuredAgents();
    const accounts = await store.list();
    const runner = {
      node: process.execPath,
      script: path.join(path.dirname(process.argv[1] ?? ''), 'agent-account.js'),
    };
    const taken = await baseTaken();
    const logins = planLoginShims(agents.claude ? await savedLogins() : [], taken, runner);
    for (const s of logins.skipped) warn('Saved login "' + s.login.name + '" has no command: ' + s.reason);
    const commands = new Set(logins.shims.map((s) => path.parse(s.file).name));
    const { shims, skipped } = planShims(accounts, agents, taken, runner, commands);
    for (const s of skipped)
      warn('Account ' + s.account.agent + ' "' + s.account.name + '" has no command: ' + s.reason);
    const all: ShimPlan[] = [...logins.shims];
    if (Object.keys(agents).some((a) => accountKind(a) !== null))
      all.push(
        { file: 'agent-account.cmd', text: managerShimText(runner, false) },
        shellShim('agent-account', runner, []),
      );
    if (agents.claude)
      all.push(
        { file: 'claude-user.cmd', text: managerShimText(runner, true) },
        shellShim('claude-user', runner, ['--claude-user']),
      );
    for (const file of await syncShims(binDir, [...all, ...shims]))
      warn('Account command ' + file + ' was not written: a file of that name is already there.');
  } catch (e) {
    warn('Agent account commands: ' + errMsg(e));
  }
}

async function readStdin(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (text.length > 4096) break;
  }
  return text;
}

/** How long after a line end more of the same paste may still arrive. */
const PASTE_GAP_MS = 250;

/**
 * Reads a token without echoing it. A token pasted over several lines comes back whole: the line that ends the answer
 * is the one nothing follows. What is pasted is never printed.
 */
function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      void readStdin().then((t) => resolve(joinPasted(t)));
      return;
    }
    let text = '';
    let end: NodeJS.Timeout | undefined;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      resolve(joinPasted(text));
    };
    const onData = (chunk: string): void => {
      clearTimeout(end);
      for (const ch of chunk) {
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\b' || ch === '\u007f') text = text.slice(0, -1);
        else text += ch === '\u0004' ? '\n' : ch;
      }
      if (/[\r\n\u0004]$/.test(chunk) && text.trim() !== '') end = setTimeout(done, PASTE_GAP_MS);
      else if (/^[\r\n\u0004]+$/.test(chunk)) done();
    };
    stdin.on('data', onData);
  });
}

/** One line from stdin (a yes/no question). */
function askLine(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', (d: string) => {
      process.stdin.pause();
      resolve(String(d).split(/\r?\n/)[0] ?? '');
    });
    process.stdin.resume();
  });
}

/** Runs a command shim with the terminal and returns its exit code. `quietSignals`: Ctrl+C belongs to the child.
 *  `silent`: without the terminal, showing nothing. */
function runShim(
  shim: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  quietSignals: boolean,
  silent = false,
): Promise<number> {
  const stdio = silent ? 'ignore' : 'inherit';
  return new Promise((resolve) => {
    const ignore = (): void => undefined;
    if (quietSignals) {
      process.on('SIGINT', ignore);
      process.on('SIGBREAK', ignore);
    }
    const done = (code: number): void => {
      if (quietSignals) {
        process.off('SIGINT', ignore);
        process.off('SIGBREAK', ignore);
      }
      resolve(code);
    };
    // The .exe beside the .cmd where the boot wrote one: no batch file reads the arguments or answers Ctrl+C.
    const exe = shim.replace(/\.cmd$/i, '.exe');
    const child = exists(exe)
      ? spawn(exe, [...args], { stdio, env })
      : spawn(SYSTEM.cmd(), ['/d', '/c', shim, ...args], { stdio, env });
    child.on('error', (e) => {
      console.error('Could not start ' + path.parse(shim).name + ': ' + e.message);
      done(1);
    });
    child.on('exit', (code) => done(code ?? 1));
  });
}

function supportedList(): string {
  return Object.keys(ACCOUNT_KINDS).join(', ');
}

async function add(agent: string | undefined, name: string | undefined, fromStdin: boolean): Promise<number> {
  if (!agent || !name) return (console.error('Usage: agent-account add <agent> <name>'), 1);
  const kind = accountKind(agent);
  if (!kind) {
    const why = Object.hasOwn(NOT_SUPPORTED, agent) ? NOT_SUPPORTED[agent] : undefined;
    console.error(
      why
        ? agent + ' cannot have a second account: ' + why + '.'
        : '"' + agent + '" is not an agent that can have accounts. These can: ' + supportedList() + '.',
    );
    return 1;
  }
  const harness = Object.hasOwn(configuredAgents(), agent) ? configuredAgents()[agent] : undefined;
  if (!harness) {
    console.error(agent + ' is not an agent of this sandbox (turn it on in the agent settings).');
    return 1;
  }
  const problem = nameProblem(name) ?? commandProblem(accountCommand(agent, harness, name), await takenCommands());
  if (problem) return (console.error(problem), 1);
  const command = accountCommand(agent, harness, name);
  let token: string | null = null;
  if (kind.kind === 'token') {
    if (fromStdin) token = cleanToken(kind, joinPasted(await readStdin()));
    else {
      if (kind.howTo === null) {
        console.log('A browser sign-in opens next. Sign in with the Claude account for "' + name + '".');
        console.log('Claude then prints a token: copy it and paste it here.');
        const code = await runShim(
          path.join(binDir, agentCommand(agent, harness) + '.cmd'),
          ['setup-token'],
          process.env,
          true,
        );
        if (code !== 0) return (console.error('claude setup-token did not finish.'), 1);
      } else console.log(kind.howTo);
      token = cleanToken(kind, await askHidden('Paste the token: '));
    }
    if (!token) {
      console.error(
        'That is not a whole token for ' +
          agent +
          (kind.prefix ? ' (it starts with ' + kind.prefix + ')' : '') +
          ': nothing was saved. Copy all of it, without other text, and run the command again.',
      );
      return 1;
    }
  }
  await store.save(agent, name, token);
  await refreshShims();
  console.log('Saved. Start it with: ' + command);
  if (kind.kind === 'home')
    console.log(
      'The first start signs in: ' +
        kind.signIn +
        (session.persistAgentState === false
          ? ' Agent state is not kept between sandboxes here, so it lasts until this sandbox closes.'
          : ' It stays signed in between sandboxes.'),
    );
  return 0;
}

async function remove(agent: string | undefined, name: string | undefined, yes: boolean): Promise<number> {
  if (!agent || !name) return (console.error('Usage: agent-account remove <agent> <name>'), 1);
  const account = await store.get(agent, name);
  if (!account) {
    if (agent === 'claude' && (await savedLogin(name))) {
      console.error('"' + name + '" is a login saved on your PC: remove it there, under Accounts > claude.');
      return 1;
    }
    return (console.error('No ' + agent + ' account "' + name + '".'), 1);
  }
  if (account.kind.kind === 'home' && process.stdin.isTTY && !yes) {
    const answer = (
      await askLine('Delete ' + agent + ' account "' + name + '" with its sign-in and conversations? [y/N] ')
    )
      .trim()
      .toLowerCase();
    if (answer !== 'y' && answer !== 'yes') return (console.log('Kept.'), 0);
  }
  await store.remove(agent, name);
  await refreshShims();
  console.log('Removed ' + agent + ' account "' + name + '".');
  return 0;
}

/** First start of a home account in this sandbox: its sandbox-disk folders, and the files that only work on the
 *  machine that wrote them are cleared. */
async function prepareHome(account: Account, home: string, local: string): Promise<void> {
  const kind = account.kind;
  if (kind.kind !== 'home') return;
  const first = await fs.promises.access(local).then(
    () => false,
    () => true,
  );
  if (first && kind.resetMachineBound) {
    const harness = configuredAgents()[account.agent];
    const firstVar = Object.values(kind.homes)[0] ?? '';
    const homeFolder = firstVar ? path.join(home, firstVar) : home;
    for (const rel of harness?.bootReset ?? []) {
      const target = path.resolve(homeFolder, rel);
      if (!target.toLowerCase().startsWith(path.resolve(homeFolder).toLowerCase() + path.sep)) continue;
      await fs.promises.rm(target, { recursive: true, force: true });
    }
  }
  if (first)
    for (const sub of Object.values(kind.local ?? {}))
      await fs.promises.mkdir(path.join(local, sub), { recursive: true });
  if (account.agent === 'codex' && session.codex) {
    const file = path.join(home, 'config.toml');
    const size = await fs.promises.stat(file).then(
      (s) => s.size,
      () => 0,
    );
    if (size > MAX_CODEX_CONFIG_BYTES) {
      warn('codex: config.toml of account ' + account.name + ' is over 1 MB; left as it is.');
      return;
    }
    const before = size ? await fs.promises.readFile(file, 'utf8') : '';
    const after = codexConfigOwned(before, session.codex);
    if (after !== before) await fs.promises.writeFile(file, after, 'utf8');
  }
}

async function runAccount(
  agent: string | undefined,
  rawName: string | undefined,
  args: readonly string[],
): Promise<number> {
  if (!agent || !rawName) return (console.error('Usage: agent-account run <agent> <name> [args]'), 1);
  const name = rawName.toLowerCase().replace(/_/g, '-');
  const account = await store.get(agent, name);
  if (!account) {
    if (agent === 'claude' && (await savedLogin(rawName))) return runLogin(rawName, args);
    const names = (await store.list()).filter((a) => a.agent === agent).map((a) => a.name);
    console.error(
      'No ' +
        agent +
        ' account "' +
        rawName +
        '". ' +
        (names.length ? 'Saved: ' + names.join(', ') + '. ' : '') +
        'Add one with: agent-account add ' +
        agent +
        ' ' +
        rawName,
    );
    return 1;
  }
  const harness = Object.hasOwn(configuredAgents(), agent) ? configuredAgents()[agent] : undefined;
  if (!harness) return (console.error(agent + ' is not an agent of this sandbox.'), 1);
  const home = store.homeDir(agent, name);
  const local = path.join(localRoot, agent, name);
  await prepareHome(account, home, local);
  const env = accountEnv(process.env, account, { home, local });
  // Started inside a claude-<login> tab: a token account shares the main folder, not that login's.
  if (agent === 'claude' && insideLogins(env.CLAUDE_CONFIG_DIR)) env.CLAUDE_CONFIG_DIR = claudeDir;
  if (process.stdout.isTTY) {
    setTitle(agent.charAt(0).toUpperCase() + agent.slice(1) + ' (' + name + ')');
    // Both share one .credentials.json: /login and /logout act on the main login there, never on this token.
    if (agent === 'claude')
      console.log(
        'Account "' + name + '". Do not use /login or /logout here: they change your MAIN Claude login, not this one.',
      );
  }
  return runShim(path.join(binDir, agentCommand(agent, harness) + '.cmd'), args, env, true);
}

/** Whether `dir` is a saved login's config folder (or the view behind it). */
const insideLogins = (dir: string | undefined): boolean =>
  !!dir &&
  ['configs', 'views'].some((name) =>
    dir.toLowerCase().startsWith(path.join(loginPlaces.localRoot, name).toLowerCase() + path.sep),
  );

function setTitle(title: string): void {
  process.stdout.write('\u001b]0;' + title + '\u0007');
}

/** How long `claude auth status` may take before the start is given up. */
const PROOF_MS = 15_000;
const MAX_STATUS = 64 * 1024;

/**
 * Whether this Claude uses the login file the environment points it at. Fails closed: no answer in time, a crash or
 * output that is not the status all mean no. Nothing it prints is shown (it names the account).
 */
function acceptsLogin(program: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    const status = ['auth', 'status'];
    const child = /\.cmd$/i.test(program)
      ? spawn(SYSTEM.cmd(), ['/d', '/c', program, ...status], { stdio: ['ignore', 'pipe', 'ignore'], env })
      : spawn(program, status, { stdio: ['ignore', 'pipe', 'ignore'], env });
    let output = '';
    child.stdout.on('data', (d: Buffer) => {
      if (output.length < MAX_STATUS) output += d.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill();
      // A .cmd launcher's own child would hold the pipe open and keep this command waiting.
      child.stdout.destroy();
      resolve(false);
    }, PROOF_MS);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && saysLoggedIn(output));
    });
  });
}

/** `claude-<login>`: the installed Claude in that login's own config folder. */
async function runLogin(rawName: string, args: readonly string[]): Promise<number> {
  const login = await savedLogin(rawName);
  if (!login) {
    console.error('No login "' + rawName + '" saved on your PC was given to this sandbox.');
    return 1;
  }
  const harness = configuredAgents().claude;
  if (!harness) return (console.error('claude is not an agent of this sandbox.'), 1);
  const link = linkOf(loginPlaces, login.folder);
  // Without its junctions Claude would make folders of its own there, and keep the login in them.
  const configDir = configOf(loginPlaces, login.folder);
  for (const junction of [link, configDir]) {
    const there = await fs.promises.lstat(junction).catch(() => null);
    if (!there?.isSymbolicLink()) {
      console.error('The saved login "' + login.name + '" is not set up in this sandbox yet: try again in a moment.');
      return 1;
    }
  }
  const view = viewOf(loginPlaces, login);
  // The main login's tab is in the main folder itself: it has no view to make. Looked at before anything else of the
  // login is, so that a switch of the main login asks first, and one under way is over.
  if (!(await tabOnMain(loginPlaces, login.folder))) await prepareView(view);
  // Claude would fall back to a login file in the view: there is never to be one. By the view's own path: the config
  // junction can lead to the main folder.
  await fs.promises.rm(path.join(view.viewDir, '.credentials.json'), { force: true });
  if (login.apiKey) await approveKey(view.viewDir, login.apiKey);
  const settings = ['settings.json', 'settings.local.json'];
  const other = await otherSignIn(login, [
    path.join(configDir, 'settings.json'),
    ...settings.map((f) => path.join(process.cwd(), '.claude', f)),
  ]);
  if (other) {
    console.error(other + ' signs Claude in by itself, so "' + login.name + '" was not started: it would not be it.');
    return 1;
  }
  const env = loginEnv(process.env, login, loginPlaces);
  const shim = path.join(binDir, agentCommand('claude', harness) + '.cmd');
  if (login.kind === 'subscription') {
    // Again: it can have become the main login while its view was made. Noted and waited for, like any tab on main.
    await tabOnMain(loginPlaces, login.folder);
    const check = await startCheck(login, loginPlaces);
    if (check === 'different' || check === 'unknown') {
      console.error(
        check === 'different'
          ? '"' +
              login.name +
              '" is signed in to another account now, so it was not started. Your PC saves that account as a login ' +
              'of its own: try again in a minute.'
          : 'It cannot be told which account "' +
              login.name +
              '" is signed in to, so it was not started. Try again in a moment, or /login as that account in plain ' +
              'claude, then run on your PC: sandbox account save ' +
              login.name,
      );
      return 1;
    }
    if (check === 'start') {
      const paths = agentPaths(toolsDir, 'claude', harness);
      const program = paths.exe ?? paths.cmd;
      // Its command installs a missing program and swaps in a waiting update before it starts: both have to happen
      // before the proof, or another program than the proven one would run.
      if (program && !exists(program)) await runShim(shim, ['--version'], env, true);
      else if (paths.exe && exists(pendingPath(paths.exe))) await runShim(shim, ['--version'], env, true, true);
      if (!program || !(await acceptsLogin(program, env))) {
        console.error(
          'This version of Claude Code did not accept the saved login "' +
            login.name +
            '", so it was not started (it could have used another account). Start claude, or update Claude Code and ' +
            'try again.',
        );
        return 1;
      }
    } else console.log('The saved login "' + login.name + '" has ended: type /login to sign in to it again.');
  }
  if (process.stdout.isTTY) {
    setTitle('Claude (' + login.name + ')');
    if (login.kind === 'subscription')
      console.log('Login "' + login.name + '". /logout here ends this saved login everywhere, on your PC too.');
  }
  // Ctrl+C is Claude's: it stays ignored here until what this run left behind is taken care of.
  const ignore = (): void => undefined;
  process.on('SIGINT', ignore);
  process.on('SIGBREAK', ignore);
  try {
    return await runShim(shim, args, env, true);
  } finally {
    if (!(await leadsToMain(loginPlaces, configDir))) await syncView(view);
    process.off('SIGINT', ignore);
    process.off('SIGBREAK', ignore);
  }
}

/** Runs one agent-account command; returns the exit code. */
export async function runAgentAccount(argv: readonly string[]): Promise<number> {
  let args = [...argv];
  if (args[0] === '--claude-user') args = legacyArguments(args.slice(1));
  const [verb, a, b, ...rest] = args;
  try {
    if (verb === undefined || verb === 'list') {
      const accounts = (await store.list()).filter((x) => !a || x.agent === a);
      const agents = configuredAgents();
      const logins = !a || a === 'claude' ? await savedLogins() : [];
      const commandOf = (x: Account): string =>
        Object.hasOwn(agents, x.agent) ? accountCommand(x.agent, agents[x.agent]!, x.name) : '(agent off)';
      console.log(accountTable(accounts, commandOf, logins));
      return 0;
    }
    if (verb === 'add') return await add(a, b, rest.includes('--token-stdin'));
    if (verb === 'remove') return await remove(a, b, rest.includes('--yes'));
    if (verb === 'agents') return (console.log(agentsTable()), 0);
    if (verb === 'run') return await runAccount(a, b, rest);
    if (verb === 'run-login' && a) return await runLogin(a, args.slice(2));
    if (verb === 'help' || verb === '--help' || verb === '-h') return (console.log(USAGE), 0);
    console.error(USAGE);
    return 1;
  } catch (e) {
    console.error(errMsg(e));
    return 1;
  }
}
