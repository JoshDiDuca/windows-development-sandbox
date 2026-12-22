// agent-account: named second logins for agents. Usage in USAGE below. Runs in a terminal tab: nothing waits on it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { errMsg } from '../../core/util/errors.js';
import { SYSTEM } from '../../shared/system.js';
import { localDir } from '../runtime/paths.js';
import { session, stateDir } from '../runtime/session.js';
import { warn } from '../runtime/log.js';
import { exists } from '../runtime/fs.js';
import { agentCommand, codexConfigOwned, MAX_CODEX_CONFIG_BYTES } from './agent-files.js';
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

/** Boot and after add/remove: moves old claude-user accounts, then writes `agent-account.cmd`, `claude-user.cmd`
 *  and one shim per saved account of a configured agent; old ones go. Never throws; problems go to the log. */
export async function refreshShims(): Promise<void> {
  try {
    await store.migrateLegacy(path.join(stateDir, 'claude-users'));
    const agents = configuredAgents();
    const accounts = await store.list();
    const runner = {
      node: process.execPath,
      script: path.join(path.dirname(process.argv[1] ?? ''), 'agent-account.js'),
    };
    const { shims, skipped } = planShims(accounts, agents, await baseTaken(), runner);
    for (const s of skipped)
      warn('Account ' + s.account.agent + ' "' + s.account.name + '" has no command: ' + s.reason);
    const all: ShimPlan[] = [];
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

/** Runs a command shim with the terminal and returns its exit code. `quietSignals`: Ctrl+C belongs to the child. */
function runShim(
  shim: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  quietSignals: boolean,
): Promise<number> {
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
      ? spawn(exe, [...args], { stdio: 'inherit', env })
      : spawn(SYSTEM.cmd(), ['/d', '/c', shim, ...args], { stdio: 'inherit', env });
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
  if (!account) return (console.error('No ' + agent + ' account "' + name + '".'), 1);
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
  if (process.stdout.isTTY) {
    process.stdout.write('\u001b]0;' + agent.charAt(0).toUpperCase() + agent.slice(1) + ' (' + name + ')\u0007');
    // Both share one .credentials.json: /login and /logout act on the main login there, never on this token.
    if (agent === 'claude')
      console.log(
        'Account "' + name + '". Do not use /login or /logout here: they change your MAIN Claude login, not this one.',
      );
  }
  return runShim(path.join(binDir, agentCommand(agent, harness) + '.cmd'), args, env, true);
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
      console.log(
        accountTable(accounts, (x) =>
          Object.hasOwn(agents, x.agent) ? accountCommand(x.agent, agents[x.agent]!, x.name) : '(agent off)',
        ),
      );
      return 0;
    }
    if (verb === 'add') return await add(a, b, rest.includes('--token-stdin'));
    if (verb === 'remove') return await remove(a, b, rest.includes('--yes'));
    if (verb === 'agents') return (console.log(agentsTable()), 0);
    if (verb === 'run') return await runAccount(a, b, rest);
    if (verb === 'help' || verb === '--help' || verb === '-h') return (console.log(USAGE), 0);
    console.error(USAGE);
    return 1;
  } catch (e) {
    console.error(errMsg(e));
    return 1;
  }
}
