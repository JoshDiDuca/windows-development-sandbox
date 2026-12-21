// The GitHub token the host handed over (github.shareToken or github.usePcLogin, only with git access "full"): gh logs
// in with it in a folder on the sandbox's own disk (gone with the sandbox, never in the persistent state), and https
// git asks gh. The token goes to gh on stdin, never in an argument, a file of ours or a log line.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { ghLoginCommand, ghOutputText, ghSetupGitCommand, type GhCommand } from '../../shared/github/index.js';
import { deliveredGhConfigDir, ghConfigDir, ghExePath } from '../toolchains/tools/cli.js';
import { addMachineEnvironmentAsync } from './environment.js';
import { dryRun } from '../runtime/paths.js';
import { exists, mkdirp } from '../runtime/fs.js';
import { log } from '../runtime/log.js';

const GH_TIMEOUT_MS = 60_000;

/**
 * Before the tools are set up: the folder gh uses for a handed-over token exists only when one arrived (gh's setup
 * points GH_CONFIG_DIR at it while it exists). Without one, gh keeps the login you made in the sandbox.
 */
export function prepareGithubFolder(token: string | undefined): boolean {
  const dir = deliveredGhConfigDir();
  fs.rmSync(dir, { recursive: true, force: true });
  if (!token) return false;
  mkdirp(dir);
  return true;
}

/** Runs gh without blocking the event loop; the token goes in on stdin. */
function runGh(command: GhCommand, token: string, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.file, [...command.args], {
      env: command.env,
      windowsHide: true,
      timeout: GH_TIMEOUT_MS,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c: string) => {
      if (stdout.length < 8192) stdout += c;
    });
    child.stderr.on('data', (c: string) => {
      if (stderr.length < 8192) stderr += c;
    });
    child.once('error', (e) => reject(new Error(what + ' could not run: ' + ghOutputText(e.message, token))));
    child.once('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(what + ' failed: ' + ghOutputText(stderr || stdout, token)));
    });
    // gh may exit before it reads its input: that shows as its exit code, not as a write error.
    child.stdin.on('error', () => undefined);
    child.stdin.end(command.input ?? '');
  });
}

/** gh logs in with the token (stdin) in the sandbox-only folder, then https git to github.com asks gh. */
export async function loginGithub(token: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (dryRun) {
    log('(dry run) would log gh in with the GitHub token from your PC');
    return;
  }
  const gh = ghExePath();
  const dir = deliveredGhConfigDir();
  if (!exists(gh) || env.GH_CONFIG_DIR !== dir) {
    // Gone again, so gh set up later (a project added afterwards) keeps the login you make in the sandbox.
    fs.rmSync(dir, { recursive: true, force: true });
    log('A GitHub token arrived, but gh is not set up in this sandbox (toolchains.cli.gh), so it is not used.');
    return;
  }
  try {
    await runGh(ghLoginCommand(gh, dir, token, env), token, 'gh auth login');
    await runGh(ghSetupGitCommand(gh, dir, env), token, 'gh auth setup-git');
  } catch (e) {
    // gh goes back to the persistent folder (and a `gh auth login` you make inside is kept), for every session.
    fs.rmSync(dir, { recursive: true, force: true });
    env.GH_CONFIG_DIR = mkdirp(ghConfigDir());
    await addMachineEnvironmentAsync({ GH_CONFIG_DIR: env.GH_CONFIG_DIR }, []);
    throw e;
  }
  log(
    'gh and https git to github.com use the GitHub login from your PC (github.shareToken or github.usePcLogin); the agent can read it.',
  );
}
