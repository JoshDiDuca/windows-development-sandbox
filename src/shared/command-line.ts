// How long a command line may be in the sandbox. A program started with a command line of about 26,600 to 30,300
// characters stops every mapped folder and Windows' own files for good (seen with Git Bash, 17 freezes of 17; up to
// about 25,700 was always fine). Not known: why, and whether other programs do it too, so the limit is for every
// program. Longer text goes by stdin or in a file. No imports: host, guest and tests use it.

/** The longest command line, counted as Windows gets it (quoted), that anything of ours may start. */
export const COMMAND_LINE_LIMIT = 20000;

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
