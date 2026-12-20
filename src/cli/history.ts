// The last commands run (menu or typed), kept in ~/.agent-sandbox/history.json so the menu can offer them again.
import path from 'node:path';
import { z } from 'zod';
import { userDir } from '../core/config/index.js';
import { JsonFile } from '../shared/io/index.js';

const HistorySchema = z.array(z.strictObject({ argv: z.array(z.string()).max(200), at: z.string() })).max(20);
type History = z.output<typeof HistorySchema>;
function historyFile(): JsonFile<History> {
  return new JsonFile(HistorySchema, path.join(userDir(), 'history.json'));
}
const HIDDEN = new Set(['menu', '_watch', '_web', 'self-test']);
/** Commands whose arguments can hold a secret or a private command line: never kept. */
const NEVER_KEPT = new Set(['exec', 'account', 'vpn', 'github', 'remote', 'config']);

/** What history keeps of a command line: nothing for NEVER_KEPT, and never what goes to the agent or the program. */
export function historyArgv(argv: readonly string[], passthrough: readonly string[]): string[] | null {
  if (!argv.length || NEVER_KEPT.has(argv[0]) || HIDDEN.has(argv[0])) return null;
  // Nothing after `--` is kept. Options may follow the operands (`claude "prompt" --yes`), so take the operands out
  // where they stand instead of cutting the tail.
  const cut = argv.indexOf('--');
  const head = cut < 0 ? [...argv] : argv.slice(0, cut);
  // Operands follow their options far more often than options follow operands, so match them from the end:
  // `claude --name deploy deploy` drops the prompt and keeps the option's value.
  const afterCut = cut < 0 ? 0 : argv.length - cut - 1;
  const operands = passthrough.slice(0, Math.max(0, passthrough.length - afterCut));
  const drop = new Set<number>();
  let k = operands.length - 1;
  for (let i = head.length - 1; i > 0 && k >= 0; i--) {
    if (head[i] === operands[k]) {
      drop.add(i);
      k--;
    }
  }
  return head.filter((_token, i) => !drop.has(i));
}

export function readHistory(): History {
  // An old file may hold lines that are no longer kept (exec ...): never offer them again.
  return (historyFile().read() ?? []).filter((h) => !NEVER_KEPT.has(h.argv[0]));
}

/** Remembers a command (menu or typed) so the menu can offer it again. Never fails the command itself. */
export function recordHistory(argv: string[]): void {
  if (!argv.length || HIDDEN.has(argv[0]) || argv.includes('--help')) return;
  try {
    historyFile().write(
      [
        { argv, at: new Date().toISOString() },
        ...readHistory().filter((h) => h.argv.join('\0') !== argv.join('\0')),
      ].slice(0, 10),
    );
  } catch {
    /* history is a convenience */
  }
}

/** argv as you would type it (quoted where needed). */
export function commandLine(argv: string[]): string {
  return ['sandbox', ...argv]
    .map((a) => (/[\s"]/.test(a) || a === '' ? '"' + a.replace(/"/g, '\\"') + '"' : a))
    .join(' ');
}
