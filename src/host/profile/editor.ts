// The owner's editor for a temp file: GIT_EDITOR, VISUAL or EDITOR, else Notepad. Always started by absolute path (the
// current folder is often a project the sandbox can write). Waits for it to close.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fail, findOnPath } from '../../core/util/index.js';
import { SYSTEM, system32 } from '../../shared/system.js';

/** A command line split into words, double quotes kept together. */
export function splitCommand(text: string): string[] {
  const words: string[] = [];
  for (const m of text.matchAll(/"([^"]*)"|(\S+)/g)) words.push(m[1] ?? m[2]);
  return words;
}

/** One word of a cmd.exe command line, in double quotes. cmd expands % and ends a quote at ", so those are refused. */
function cmdWord(word: string): string {
  if (/["%\r\n]/.test(word)) fail('The editor setting has a character that cmd cannot take safely.', 'Remove it.');
  return '"' + word + '"';
}

/**
 * The editor program and its arguments, as absolute paths where it is a program. With `file`, the file is the last
 * argument (a script editor needs it inside the cmd line); without, the caller adds it. `verbatim` means the
 * arguments are already a finished cmd line and must not be quoted again.
 */
export function editorCommand(
  env: NodeJS.ProcessEnv = process.env,
  file?: string,
): { program: string; args: string[]; verbatim?: true } {
  for (const name of ['GIT_EDITOR', 'VISUAL', 'EDITOR']) {
    const [first, ...args] = splitCommand(env[name] ?? '');
    if (!first) continue;
    const full = path.isAbsolute(first)
      ? fs.existsSync(first)
        ? first
        : null
      : findOnPath([first, first + '.exe', first + '.cmd', first + '.bat']);
    if (!full) continue;
    const rest = file === undefined ? args : [...args, file];
    if (/\.(cmd|bat)$/i.test(full)) {
      // Node refuses to start a script without a shell. VS Code's code.cmd has the real program one folder up.
      const codeExe = path.join(path.dirname(full), '..', 'Code.exe');
      if (/^code\.cmd$/i.test(path.basename(full)) && fs.existsSync(codeExe))
        return { program: path.resolve(codeExe), args: ['--wait', ...rest] };
      // Anything else runs through cmd as one quoted line: cmd /d /s /c ""script" "arg" "file"".
      const line = '"' + [full, ...rest].map(cmdWord).join(' ') + '"';
      return { program: SYSTEM.cmd(), args: ['/d', '/s', '/c', line], verbatim: true };
    }
    return { program: full, args: rest };
  }
  return { program: system32('notepad.exe'), args: [] };
}

/** Opens the file in the editor and resolves when it closes. */
export function openInEditor(file: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    fail('Editing needs a terminal.', 'Give the whole file with --from <file>.');
  const { program, args, verbatim } = editorCommand(process.env, file);
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      stdio: 'inherit',
      windowsHide: false,
      windowsVerbatimArguments: verbatim === true,
    });
    child.once('error', (e) => reject(e));
    child.once('exit', () => resolve());
  });
}
