// Whose settings an elevated update would touch. An over-the-shoulder admin (another account's elevated window) runs
// the update, but the settings folder it sees is the ADMIN's, not the signed-in user's: the settings step is skipped
// then, as the installer does (Test-SettingsOwner). Asked of Windows only when a switch goes to an older version.
import { execFile } from 'node:child_process';
import os from 'node:os';
import { isWin } from '../../core/util/index.js';
import { SYSTEM } from '../../shared/system.js';
import { nativeScript } from '../native.js';
import { selfTestRunning } from '../test-guard.js';

const TIMEOUT_MS = 15 * 1000;

/** True unless the console user is known and is another account than `domain\user`. */
export function isSameAccount(consoleUser: string, domain: string, user: string): boolean {
  const console = consoleUser.trim();
  return !console || console.toLowerCase() === (domain + '\\' + user).toLowerCase();
}

/** Whether this process runs as the user signed in at the console (true when that cannot be told). */
export function runsAsConsoleUser(): Promise<boolean> {
  if (!isWin || selfTestRunning()) return Promise.resolve(true);
  return new Promise((resolve) => {
    execFile(
      SYSTEM.powershell(),
      nativeScript('get-console-user.ps1'),
      { encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_MS },
      (error, stdout) => {
        if (error) return resolve(true);
        resolve(isSameAccount(stdout, process.env.USERDOMAIN ?? os.hostname(), os.userInfo().username));
      },
    );
  });
}
