// Running the shared core's actions inside the menu: an operation's questions become the menu's dialogs (yes/no over
// the screen, a text field, the path picker, a list), its fields the settings editors, its progress the page's notice,
// and what it said so far is shown above its next question. The result is one notice line: what it did, or what went
// wrong and how to fix it. A link leaves the menu for what needs the terminal (attach, a start).
import { operationById } from '../../app/features/defs.js';
import { runDefinition } from '../../app/registry.js';
import {
  Cancelled,
  ioFromAsker,
  SchemaNode,
  toWireError,
  zodOfField,
  type Action,
  type Answer,
  type AnyDefinition,
  type Asker,
  type OperationAction,
  type OperationIO,
  type Question,
  type Target,
  type WireError,
} from '../../app/kernel/index.js';
import { spawn } from 'node:child_process';
import { errMsg } from '../../core/util/index.js';
import { SYSTEM } from '../../shared/system.js';
import type { Context } from '../commands/context.js';
import { ExitRequested, Text, Theme, type App } from '../tui/index.js';
import { askPath } from './settings/ask-path.js';
import { ValueEditor } from './settings/value-editor.js';
import type { ShellExit } from './shell.js';
import { MENU_VIEWS } from './views.js';

/** Where the dialogs say they are (the menu's path line). */
type Where = readonly string[];

async function ask(app: App, where: Where, q: Question, said: readonly string[]): Promise<Answer> {
  const lines = [
    ...said,
    ...(q.lines ?? []),
    ...(q.kind === 'confirm' && q.consequence ? [q.consequence] : []),
    ...('problem' in q && q.problem ? [Theme.warn(q.problem)] : []),
  ];
  const path = [...where];
  switch (q.kind) {
    case 'confirm': {
      if (!q.typed) return app.ask(q.title, lines, q.yes ?? 'Yes', q.danger ?? false);
      const typed = await app.text({ path, label: 'Type "' + q.typed + '" to confirm', about: [q.title, ...lines] });
      return typed?.trim().toLowerCase() === q.typed;
    }
    case 'choose':
      return app.choose(path, [q.title, ...lines].join(' '), q.choices, q.initial);
    case 'checklist': {
      const picked = await app.list<string>({
        path,
        intro: [q.title, ...lines],
        multi: true,
        items: q.choices.map((ch) => ({ ...ch, checked: q.checked?.includes(ch.value) ?? false })),
      });
      return picked.kind === 'multi' ? picked.values : undefined;
    }
    case 'path':
      return askPath(app, {
        path,
        title: q.title,
        about: lines,
        kind: q.pathKind,
        initial: q.initial,
        literals: q.literals,
      });
    case 'text':
    case 'secret':
      return app.text({
        path,
        label: q.title,
        about: lines,
        initial: q.kind === 'text' ? q.initial : undefined,
        allowEmpty: q.kind === 'text' ? q.allowEmpty : false,
        masked: q.kind === 'secret',
      });
  }
}

/** How a page shows progress while an operation runs (ListPage.busy). */
export type ShowBusy = (text: string) => void;

/** What an action did: leave the menu to run a command, and/or a notice after the page loads again. */
export interface Performed {
  readonly exit?: ShellExit;
  readonly notice?: string;
  readonly reload?: boolean;
}

/** The menu section (and category) that shows a view, for a link to it. */
function placeOf(view: string): { section: string; category?: string } | undefined {
  const place = MENU_VIEWS.find((m) => m.view.id === view);
  if (!place) return undefined;
  return { section: place.section, ...(view === 'agentEnv' ? { category: 'env' } : {}) };
}

/** Opens a page in the browser (https://github.com/ only). */
function openUrl(href: string): void {
  if (!/^https:\/\/github\.com\//.test(href)) return;
  const child = spawn(SYSTEM.cmd(), ['/c', 'start', '""', href.replace(/&/g, '^&')], {
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
  });
  child.on('error', () => undefined);
  child.unref();
}

/** Where a link goes in the menu: what needs the terminal is run on the normal screen. */
function follow(target: Target, app?: App): Performed | Promise<Performed> {
  switch (target.kind) {
    case 'terminal':
      return { exit: { kind: 'run', argv: ['attach', target.session] } };
    case 'start-agent':
      return { exit: { kind: 'run', argv: ['launch', '--harness', target.agent] } };
    case 'command':
      return { exit: { kind: 'run', argv: [...target.argv] } };
    case 'view': {
      const place = placeOf(target.view);
      if (!place || !app) return {};
      return app.goTo(place.section, { category: place.category }).then(() => ({}));
    }
    case 'setting':
      if (!app) return {};
      return app.goTo('Settings', { search: target.key }).then(() => ({}));
    case 'url':
      openUrl(target.href);
      return { notice: Theme.muted('Opened ' + target.href + ' in your browser.') };
  }
}

/** How a definition is run: in this process (the menu), or on the owner's web UI (sandbox remote). */
export type DefinitionRunner = (id: string, input: unknown, io: OperationIO) => Promise<unknown>;

export class MenuOperations {
  constructor(
    private readonly app: App,
    ctx: Context,
    private readonly runner: DefinitionRunner = (id, input, io) => runDefinition(id, ctx, input, io),
  ) {}

  /** Does what an action of a page says: follows a link, or asks for its fields and runs its operation. */
  async perform(
    action: Action,
    where: Where,
    busy?: ShowBusy,
    onOutput?: (output: unknown) => void,
  ): Promise<Performed> {
    if (action.kind === 'link') return follow(action.target, this.app);
    const def = operationById(action.op);
    if (!def) return { notice: Theme.error(Theme.glyph.cross + ' Unknown operation ' + action.op + '.') };
    const answers = await this.fields(action, def, where);
    if (!answers) return {};
    // An operation that opens a session's terminal (a new shell) leaves the menu to attach to it.
    let opened: Target | undefined;
    const notice = await this.run(def, { ...action.input, ...answers }, where, busy, (output) => {
      onOutput?.(output);
      opened = def.kind === 'operation' ? def.opens?.(output) : undefined;
    });
    const exit = opened ? (follow(opened) as Performed).exit : undefined;
    return { reload: true, notice, ...(exit ? { exit } : {}) };
  }

  /** The values of an action's fields, from the editors that fit them (undefined: one was backed out of). */
  private async fields(
    action: OperationAction,
    def: AnyDefinition,
    where: Where,
  ): Promise<Record<string, unknown> | undefined> {
    const answers: Record<string, unknown> = {};
    const editor = new ValueEditor(this.app);
    for (const field of action.fields ?? []) {
      const own = new SchemaNode(def.input).child(field.name);
      if (!own) continue;
      // An input that takes any value (a Claude setting) is edited as its Field says, not as raw JSON.
      const node = own.editor === 'json' && field.kind !== 'json' ? new SchemaNode(zodOfField(field)) : own;
      const edited = await editor.edit([...where, field.label], [...field.key], node, action.initial?.[field.name]);
      if (!edited) return undefined;
      answers[field.name] = edited.value;
    }
    return answers;
  }

  /**
   * The failure as one notice line. When message and fix do not fit on it, the whole text is shown in a dialog first
   * (the notice is cut to one row, and the fix is the part that says what to do).
   */
  private async notice(message: string, fix: string | undefined, where: Where): Promise<string> {
    const plain = message + (fix ? '  ' + fix : '');
    if (Text.width(plain) <= this.app.terminal.width - 3) {
      return Theme.error(Theme.glyph.cross + ' ' + message) + (fix ? Theme.muted('  ' + fix) : '');
    }
    await this.app.message({ path: [...where], title: message, lines: fix ? ['Fix: ' + fix] : [], tone: 'error' });
    return Theme.error(Theme.glyph.cross + ' ' + message);
  }

  /** A failure that names a fix: a dialog with the fix as a button; its result replaces the failure notice. */
  private async offerFix(problem: WireError, where: Where, busy: ShowBusy): Promise<string | undefined> {
    const fix = problem.action;
    const def = fix ? operationById(fix.op) : undefined;
    if (!fix || !def) return undefined;
    const yes = await this.app.ask(problem.message, problem.fix ? [problem.fix] : [], fix.label);
    if (!yes) return undefined;
    return (await this.run(def, fix.input ?? {}, where, busy)) ?? Theme.ok(Theme.glyph.ok + ' Done.');
  }

  /**
   * Runs a definition with this input and returns the notice to show: its text (✓), the problem and its fix (✘), or
   * undefined when a question was declined (nothing changed, nothing to say).
   */
  async run(
    def: AnyDefinition,
    input: unknown,
    where: Where,
    busy: ShowBusy = () => undefined,
    onOutput?: (output: unknown) => void,
  ): Promise<string | undefined> {
    const said: string[] = [];
    const asker: Asker = async (q) => (await ask(this.app, where, q, said.splice(0))) as never;
    const io = ioFromAsker(asker, {
      progress: (text) => busy(Theme.muted(text + '…')),
      log: (text, tone) => said.push(tone === 'warn' || tone === 'danger' ? Theme.warn(text) : text),
    });
    try {
      const output = await this.runner(def.id, input, io);
      onOutput?.(output);
      // The notice is one line: an operation that says several lines (accounts use) runs them together.
      const text = def.text?.(output)?.replace(/\n+/g, ' ');
      return text ? Theme.ok(Theme.glyph.ok + ' ' + text) : undefined;
    } catch (e) {
      // Ctrl+C inside a question leaves the menu, as it does anywhere else.
      if (e instanceof ExitRequested || (e instanceof Error && e.name === 'ExitPromptError')) throw e;
      if (e instanceof Cancelled) return undefined;
      const problem = toWireError(e);
      if (problem.kind === 'bug') return this.notice(errMsg(e), undefined, where);
      return (await this.offerFix(problem, where, busy)) ?? this.notice(problem.message, problem.fix, where);
    }
  }
}
