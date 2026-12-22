// How long a command line may be in the sandbox. A program started with a command line of about 26,600 to 30,300
// characters stops every mapped folder and Windows' own files for good (seen with Git Bash, 17 freezes of 17; up to
// about 25,700 was always fine). Not known: whether other programs do it too, so the limit is for every program.
// Longer text goes by stdin or in a file. No imports: host, guest and tests use it. The same numbers in C#:
// sandbox\csharp\CommandLength.cs (the agent-notice suite compares the two).

/** The longest command line, counted as Windows gets it (quoted), that anything of ours may start. */
export const COMMAND_LINE_LIMIT = 20000;

/**
 * Windows starts no program with a command line of this many characters or more (CreateProcess: 32,767 with the ending
 * zero). A text of this length can therefore never become one command line, whatever program tries.
 */
export const WINDOWS_COMMAND_LINE_MAX = 32767;

/** The length of one argument as Node and .NET quote it for Windows. */
export function quotedLength(arg: string): number {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg.length;
  let extra = 2;
  let slashes = 0;
  for (const c of arg) {
    if (c === '\\') {
      slashes++;
      continue;
    }
    if (c === '"') extra += slashes + 1;
    slashes = 0;
  }
  return arg.length + extra + slashes;
}

/** The length of the whole command line of a program and its arguments. */
export function commandLineLength(file: string, args: readonly string[]): number {
  return args.reduce((sum, arg) => sum + 1 + quotedLength(arg), file.length + 2);
}

/**
 * The length of a Bash command once Claude Code has quoted it twice (inside `eval '...'`, then for Windows), without
 * the fixed 1,000 or so characters around it. Counted high: a ' becomes 7 characters, a " 2, a \ 2, and a \ just
 * before a " 9.
 */
export function bashCommandLength(command: string): number {
  let length = command.length;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'") length += 6;
    else if (c === '"') length += 1;
    else if (c === '\\') length += command[i + 1] === '"' ? 8 : 1;
  }
  return length;
}
