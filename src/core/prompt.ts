// Questions asked on the terminal, all through @inquirer/prompts. askYesNo is for optional offers: without an
// interactive terminal the answer is "no". askRequired, askChoice and askName are for questions a command cannot go on
// without: with no terminal they fail and say how to answer on the command line.
import { checkbox, confirm, input, password, select } from '@inquirer/prompts';
import { fail } from './util/errors.js';

/** One entry of a list question; `description` is shown under the highlighted entry. */
export interface PromptChoice<T> {
  readonly name: string;
  readonly value: T;
  readonly description?: string;
}

/** The terminal check every required question starts with. */
function requireTerminal(fix: string): void {
  if (!process.stdin.isTTY) fail('Cannot ask here (no terminal).', fix);
}

/** A yes/no question (default no). */
export async function askYesNo(question: string, defaultYes = false): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  return confirm({ message: question, default: defaultYes });
}

/** A yes/no question the command needs answered: no terminal fails (`--yes` answers yes on the command line). */
export async function askRequired(
  question: string,
  fix = 'Add --yes to answer yes.',
  defaultYes = false,
): Promise<boolean> {
  requireTerminal(fix);
  return confirm({ message: question, default: defaultYes });
}

/** Asks the user to type `expected` (a stronger confirmation than yes/no). */
/** A typed confirmation matches only the exact word (case included): a branch `Main` is not `main`. */
export function typedWordMatches(given: string, expected: string): boolean {
  return given.trim() === expected;
}

export async function askTyped(question: string, expected: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const answer = await input({ message: question + ' Type "' + expected + '" to confirm:' });
  return typedWordMatches(answer, expected);
}

/** Pick one entry from a list (for an argument that was left out); `fix` says what to type instead. */
export async function askChoice<T>(message: string, choices: readonly PromptChoice<T>[], fix: string): Promise<T> {
  requireTerminal(fix);
  return select({ message, choices: [...choices] });
}

/** Tick any number of entries from a list (`ticked` start ticked); `fix` says what to type instead. */
export async function askChoices<T>(
  message: string,
  choices: readonly PromptChoice<T>[],
  fix: string,
  ticked: readonly T[] = [],
): Promise<T[]> {
  requireTerminal(fix);
  return checkbox({ message, choices: choices.map((c) => ({ ...c, checked: ticked.includes(c.value) })) });
}

/** Type a name or a path. `validate` returns true, or the problem to show. */
export async function askName(
  message: string,
  fix: string,
  validate?: (value: string) => true | string,
): Promise<string> {
  requireTerminal(fix);
  const answer = await input({ message, validate: validate ? (v) => validate(v.trim()) : undefined });
  return answer.trim();
}

/**
 * Type a secret (a password, an API key) with each character shown as *. Never echoed, never kept; `fix` says what to
 * do without a terminal.
 */
export async function askSecret(message: string, fix: string): Promise<string> {
  requireTerminal(fix);
  return password({
    message,
    mask: '*',
    validate: (v) => (v.length > 0 ? true : 'Type it, or press Ctrl+C to cancel.'),
  });
}
