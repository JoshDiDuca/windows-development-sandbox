/** `--config <file>` right after the command name (where every command accepts it); argv unchanged without a config. */
export function withConfig(argv: string[], config: string | undefined): string[] {
  return config && argv.length ? [argv[0], '--config', config, ...argv.slice(1)] : argv;
}

/**
 * `sandbox --config f.json status` works like `sandbox status --config f.json`: a leading --config moves behind the
 * command.
 */
export function hoistConfig(argv: string[]): string[] {
  const eq = argv[0]?.startsWith('--config=');
  if (argv[0] !== '--config' && !eq) return argv;
  const value = eq ? argv[0].slice('--config='.length) : argv[1];
  const rest = argv.slice(eq ? 1 : 2);
  if (value === undefined || value === '') return argv;
  return rest.length ? withConfig(rest, value) : ['menu', '--config', value];
}

/** argv without `--config <file>` / `--config=<file>`. */
export function withoutConfig(argv: string[]): string[] {
  return argv.filter((a, i) => a !== '--config' && argv[i - 1] !== '--config' && !a.startsWith('--config='));
}

/**
 * A program nobody sees (the background sync, the web UI, an unattended update, a restart after a crash) ends with its
 * work. Without this, one that failed half-way stayed behind for as long as anything it had opened (a timer, a helper
 * program) was open.
 */
export function endsWithItsWork(argv: readonly string[]): boolean {
  const command = withoutConfig([...argv]).find((a) => !a.startsWith('-')) ?? '';
  return (
    command === '_watch' ||
    command === '_web' ||
    (command === 'update' && argv.includes('--unattended')) ||
    (command === 'resume' && argv.includes('--auto'))
  );
}
