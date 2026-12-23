// Command lines for the agent: Windows argument quoting, and the extra layer cmd.exe needs for npm agents (.cmd files).
import path from 'node:path';

const quoted = (arg: string): string => '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
export function quoteArg(arg: string): string {
  return arg !== '' && !/[\s"]/.test(arg) ? arg : quoted(arg);
}

/**
 * Arguments on a `cmd /d /c <agent>.cmd ...` line (npm agents). cmd parses them twice: the /c line, then the .cmd's %*.
 * & | < > ^ are literal inside quotes, so arguments with them are quoted (https://x?a=1&b=2 survives). % expands even
 * inside quotes, so each one sits between quoted pieces ("50"%" off"): every %name% cmd could see then starts with a
 * quote, and no variable is called that. cmd's quote state runs across the whole line (an embedded \" toggles it too),
 * so a metacharacter it would see outside quotes gets ^^^ (one caret left after each parse). Arguments without any
 * of these are quoted as usual.
 */
export function cmdArgs(args: string[]): string {
  const pieces = args
    .map((arg) => (/[&|<>^%]/.test(arg) ? arg.split('%').map(quoted).join('%') : quoteArg(arg)))
    .join(' ');
  let inQuotes = false;
  return [...pieces]
    .map((c) => {
      if (c === '"') inQuotes = !inQuotes;
      return !inQuotes && /[&|<>^]/.test(c) ? '^^^' + c : c;
    })
    .join('');
}

/** The command line ptyhost starts; when the program is cmd.exe its arguments are quoted for cmd (cmdArgs). */
export function commandLine(file: string, args: string[]): string {
  return path.win32.basename(file).toLowerCase() === 'cmd.exe'
    ? [quoteArg(file), cmdArgs(args)].filter(Boolean).join(' ')
    : [file, ...args].map(quoteArg).join(' ');
}

/** What ptyhost reads on stdin: the command line and the restart one, each ended by a zero character (PtyHost.cs). */
export function ptyHostInput(command: string, restartCommand: string): string {
  if ((command + restartCommand).includes('\0')) throw new Error('A command line cannot contain a zero character.');
  return command + '\0' + restartCommand + '\0';
}

/** The longest command cmd.exe runs (learn.microsoft.com: "Command prompt line string limitation"). */
export const CMD_LINE_MAX = 8191;

/** What cmd.exe runs itself, whatever a file on PATH is called. */
const CMD_BUILTINS = new Set(
  (
    'assoc break call cd chdir cls color copy date del dir echo endlocal erase exit for ftype goto if md mkdir ' +
    'mklink move path pause popd prompt pushd rd rem ren rename rmdir set setlocal shift start time title type ver ' +
    'verify vol'
  ).split(' '),
);

/**
 * The program file cmd.exe would run for `name`, when that is one Windows starts itself (.exe, .com): looked for in the
 * folder first, then along PATH, with the extensions of PATHEXT. Null for a cmd builtin, a batch file or another kind
 * of file (only cmd can run those, and it takes no line past CMD_LINE_MAX) and for a name that is not found.
 */
export async function programFile(
  name: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  isFile: (file: string) => Promise<boolean>,
): Promise<string | null> {
  if (CMD_BUILTINS.has(name.toLowerCase())) return null;
  const value = (key: string): string =>
    Object.entries(env).find(([k]) => k.toUpperCase() === key)?.[1] ?? '';
  const extensions = (value('PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const names = path.win32.extname(name) ? [name] : extensions.map((e) => name + e.toLowerCase());
  const folders = /[\\/:]/.test(name) ? [''] : ['', ...value('PATH').split(';').filter(Boolean)];
  for (const folder of folders) {
    for (const candidate of names) {
      const file = path.win32.resolve(cwd, folder.replaceAll('"', ''), candidate);
      if (await isFile(file)) return /\.(exe|com)$/i.test(file) ? file : null;
    }
  }
  return null;
}

/** A plain shell session's program: which shell, its absolute path and its arguments. */
export interface ShellLaunch {
  readonly name: 'pwsh' | 'powershell' | 'cmd';
  readonly file: string;
  readonly args: string[];
}

/** Where the shells are in this sandbox (pwsh: null when PowerShell 7 is not installed). */
export interface ShellPaths {
  readonly pwsh: string | null;
  readonly powershell: string;
  readonly cmd: string;
}

/** The shell a session asked for runs as (auto: PowerShell 7 when present, else Windows PowerShell). Pure. */
export function shellLaunch(asked: 'auto' | ShellLaunch['name'], paths: ShellPaths): ShellLaunch {
  if (asked === 'cmd') return { name: 'cmd', file: paths.cmd, args: [] };
  if (asked === 'powershell' || (asked === 'auto' && !paths.pwsh))
    return { name: 'powershell', file: paths.powershell, args: ['-NoLogo'] };
  if (!paths.pwsh)
    throw new Error(
      'PowerShell 7 is not installed in this sandbox (toolchains.pwsh). Open powershell or cmd instead, or turn pwsh on.',
    );
  return { name: 'pwsh', file: paths.pwsh, args: ['-NoLogo'] };
}
