// The Perplexity desktop app (a Microsoft Store package, Electron inside) in this sandbox: the profile folder it runs
// with and the command line of its shortcut. Its sign-in is Credential Manager entries (guest/accounts/kinds/
// perplexityapp.ts). The profile is on the sandbox's own disk. No runtime imports: the sign-in adapter and the
// self-test load this file.
import path from 'node:path';
import { PERPLEXITY_DESKTOP_PACKAGE } from '../../shared/apps/catalogue-agents-web.js';
import { psFile } from '../../shared/scripts.js';
import { localAppData } from '../accounts/adapter.js';

/** The app's profile: on the sandbox's own disk, wiped with it. */
export function perplexityAppProfileDir(): string {
  return path.join(localAppData(), 'AgentSandbox', 'perplexity-app-profile');
}

/**
 * The powershell.exe arguments of the app's shortcut: start-store-app.ps1 with the package, the profile and a free
 * DevTools port (0). `script` is the full path of the script in the launch folder.
 */
export function perplexityAppShortcutArgs(script: string, profile: string = perplexityAppProfileDir()): string {
  return [
    '-NoLogo',
    '-NoProfile',
    '-WindowStyle',
    'Hidden',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    '"' + psFile(script) + '"',
    '-PackageName',
    PERPLEXITY_DESKTOP_PACKAGE,
    '-UserDataDir',
    '"' + profile + '"',
    '-Port',
    '0',
  ].join(' ');
}
