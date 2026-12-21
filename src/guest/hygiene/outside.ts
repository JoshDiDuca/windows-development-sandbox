// Starts a server that every session shares outside every session's job, so it keeps running when the session that
// asked for it ends (a session's job ends everything in it). Used by sbx-db and the boot's database start.
import path from 'node:path';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { warn } from '../runtime/log.js';
import { isWin } from '../runtime/paths.js';
import { execResultAsync } from '../runtime/process.js';

/** How long jobrun may take to hand the command to WMI. */
const START_MS = 30000;

/** One argument as the Windows command line holds it: quoted when it needs it, backslashes before a quote doubled. */
export function quoteArg(arg: string): string {
  if (arg !== '' && !/[\s"&|<>^()%!]/.test(arg)) return arg;
  // Inside quotes cmd still expands %VAR%: a doubled % keeps it text.
  return (
    '"' +
    arg
      .replace(/(\\*)"/g, '$1$1\\"')
      .replace(/(\\+)$/, '$1$1')
      .replace(/%/g, '%%') +
    '"'
  );
}

/**
 * Starts `exe args` outside every job (`jobrun --outside`, through WMI), its output appended to `logFile`. True when it
 * started; false (after one warning) when it could not: the caller then starts it the old way, inside this session,
 * where it ends with the session. `env` is what the program gets (default: this process's).
 */
export async function startOutside(
  exe: string,
  args: readonly string[],
  logFile: string,
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<boolean> {
  const name = path.win32.basename(exe);
  const fail = (why: string): boolean => {
    warn(name + ': started inside this session; it ends when the session ends (' + why + ')');
    return false;
  };
  if (!isWin) return false;
  let jobrun: string;
  try {
    jobrun = await ensureCompiledAsync('jobrun');
  } catch {
    return fail('jobrun is not available');
  }
  const result = await execResultAsync(
    jobrun,
    ['--outside', quoteArg(logFile), [exe, ...args].map(quoteArg).join(' ')],
    {
      cwd,
      timeout: START_MS,
      ...(env ? { env } : {}),
      windowsVerbatimArguments: true,
    },
  );
  return result.status === 0 || fail(result.stderr.trim().split(/\r?\n/)[0]?.slice(0, 200) || 'exit ' + result.status);
}
