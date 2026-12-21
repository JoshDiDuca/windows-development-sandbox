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

/** The editor program and its arguments (without the file), as absolute paths where it is a program. */
export function editorCommand(env: NodeJS.ProcessEnv = process.env): { program: string; args: string[] } {
  for (const name of ['GIT_EDITOR', 'VISUAL', 'EDITOR']) {
    const [first, ...args] = splitCommand(env[name] ?? '');
    if (!first) continue;
    const full = path.isAbsolute(first)
      ? fs.existsSync(first)
        ? first
        : null
      : findOnPath([first, first + '.exe', first + '.cmd', first + '.bat']);
    if (!full) continue;
    // A script (code.cmd) needs cmd to run it.
    if (/\.(cmd|bat)$/i.test(full)) return { program: SYSTEM.cmd(), args: ['/c', full, ...args] };
    return { program: full, args };
  }
  return { program: system32('notepad.exe'), args: [] };
}

/** Opens the file in the editor and resolves when it closes. */
export function openInEditor(file: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    fail('Editing needs a terminal.', 'Give the whole file with --from <file>.');
  const { program, args } = editorCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(program, [...args, file], { stdio: 'inherit', windowsHide: false });
    child.once('error', (e) => reject(e));
    child.once('exit', () => resolve());
  });
}
