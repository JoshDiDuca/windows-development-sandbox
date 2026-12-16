// `claude-user`: Claude with another account. Usage: claude-user [list] | add <name> [--token-stdin] | remove <name> |
// <name> [claude arguments]. Accounts share Claude's folder (conversations, settings); only the login token differs.
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { SYSTEM } from '../../shared/system.js';
import { localDir } from '../runtime/paths.js';
import { stateDir } from '../runtime/session.js';
import { warn } from '../runtime/log.js';
import {
  ClaudeUserStore,
  accountEnv,
  accountTable,
  cleanToken,
  nameProblem,
  syncAccountShims,
} from './claude-users.js';

const USAGE =
  'Usage: claude-user list | claude-user add <name> | claude-user remove <name> | claude-user <name> [args]';
const binDir = path.join(localDir, 'bin');
const claudeShim = path.join(binDir, 'claude.cmd');

const store = (): ClaudeUserStore => new ClaudeUserStore(path.join(stateDir, 'claude-users'), warn);

async function readStdin(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (text.length > 4096) break;
  }
  return text;
}

/** Reads a line without echoing it. */
function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      void readStdin().then((t) => resolve(t.split(/\r?\n/)[0] ?? ''));
      return;
    }
    let text = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stdout.write('\n');
          resolve(text);
          return;
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\n');
          process.exit(130);
        }
        if (ch === '\b' || ch === '\u007f') text = text.slice(0, -1);
        else text += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function runClaude(args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(SYSTEM.cmd(), ['/d', '/c', claudeShim, ...args], { stdio: 'inherit', env });
    child.on('error', (e) => {
      console.error('Could not start claude: ' + e.message);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

async function add(name: string | undefined, fromStdin: boolean): Promise<number> {
  const problem = name ? nameProblem(name) : 'Usage: claude-user add <name>';
  if (!name || problem) {
    console.error(problem);
    return 1;
  }
  let token: string | null;
  if (fromStdin) token = cleanToken(await readStdin());
  else {
    console.log('A browser sign-in opens next. Sign in with the Claude account for "' + name + '".');
    console.log('Claude then prints a token: copy it and paste it here.');
    const r = spawnSync(SYSTEM.cmd(), ['/d', '/c', claudeShim, 'setup-token'], { stdio: 'inherit' });
    if (r.status !== 0) {
      console.error('claude setup-token did not finish.');
      return 1;
    }
    token = cleanToken(await askHidden('Paste the token: '));
  }
  if (!token) {
    console.error('That is not a Claude token (it starts with sk-ant-oat).');
    return 1;
  }
  const users = store();
  users.save(name, token);
  syncAccountShims(
    binDir,
    users.list().map((u) => u.name),
  );
  console.log('Saved. Start it with: claude-user-' + name);
  return 0;
}

/** Runs one claude-user command; returns the exit code. */
export async function runClaudeUser(argv: readonly string[]): Promise<number> {
  const [verb, name, ...rest] = argv;
  const users = store();
  try {
    if (verb === undefined || verb === 'list') {
      console.log(accountTable(users.list()));
      return 0;
    }
    if (verb === 'add') return await add(name, rest.includes('--token-stdin'));
    if (verb === 'remove') {
      if (!name) return (console.error(USAGE), 1);
      if (!users.remove(name)) return (console.error('No account "' + name + '".'), 1);
      syncAccountShims(
        binDir,
        users.list().map((u) => u.name),
      );
      console.log('Removed ' + name + '.');
      return 0;
    }
    if (verb === 'help' || verb === '--help') return (console.log(USAGE), 0);
    const user = users.get(verb);
    if (!user) {
      const names = users.list().map((u) => u.name);
      console.error(
        'No account "' +
          verb +
          '". ' +
          (names.length ? 'Saved: ' + names.join(', ') + '. ' : '') +
          'Add one with: claude-user add ' +
          verb,
      );
      return 1;
    }
    if (process.stdout.isTTY) process.stdout.write('\u001b]0;Claude (' + user.name + ')\u0007');
    return await runClaude(argv.slice(1), accountEnv(process.env, user.token));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}
