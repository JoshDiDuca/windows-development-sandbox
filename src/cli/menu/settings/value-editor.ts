// Editing one value with the screen that fits its Field (app/kernel/fields.ts, the same descriptor the web's inputs
// read): on/off flips, choices are picked from a list, numbers and text are typed and checked as you type, lists and
// maps get an editor of their own (add, change, remove), and objects (a mapped folder, an agent) open as a small form.
// JSON is only the last resort for shapes none of these fit.
import _ from 'lodash';
import { DEFAULTS } from '../../../core/config/index.js';
import { type App, Text } from '../../tui/index.js';
import { sizeText } from '../../../app/features/settings/index.js';
import {
  autoMeaning,
  choiceLabel,
  fieldOf,
  isAutoWord,
  pathLiterals,
  type Field,
  type SchemaNode,
} from '../../../app/kernel/index.js';
import { StringListEditor } from './collections/string-list-editor.js';
import { MapEditor } from './collections/map-editor.js';
import { ObjectListEditor } from './collections/object-list-editor.js';
import { ObjectMapEditor } from './collections/object-map-editor.js';
import { ObjectEditor } from './object-editor.js';
import { askPath } from './ask-path.js';

/** What is wrong with the text typed for a number setting (true = fine), in words that name the allowed range. */
export function numberProblem(node: SchemaNode, text: string): true | string {
  const n = Number(text);
  if (text.trim() === '' || !Number.isFinite(n)) return 'Enter a number.';
  if (node.integer && !Number.isInteger(n)) return 'Enter a whole number.';
  const verdict = node.check(n);
  if (verdict === true) return true;
  const range = node.rangeText();
  return range ? 'Use ' + range + '.' : verdict;
}

/** The new value, or undefined when you backed out without changing anything. */
export type Edited = { value: unknown } | undefined;

/** Optional extra knowledge: values to suggest for some settings (the configured agents for defaultHarness). */
export interface EditorHints {
  suggestions?: (key: string[]) => string[] | undefined;
}

export class ValueEditor {
  constructor(
    private readonly app: App,
    private readonly hints: EditorHints = {},
  ) {}

  /** `isSet`: the value is written in the file (a setting that is not starts empty where typing auto resets it). */
  async edit(path: string[], key: string[], node: SchemaNode, current: unknown, isSet = true): Promise<Edited> {
    const field = fieldOf(node, key);
    const suggestions = this.hints.suggestions?.(key);
    if (suggestions?.length && node.type === 'string') return this.suggest(path, key, node, current, suggestions);
    switch (field.kind) {
      case 'boolean':
        return { value: !(current ?? false) };
      case 'enum':
        return field.open ? this.custom(path, key, node, current) : this.pick(path, node, current, node.choiceValues);
      case 'number':
        return this.number(path, key, node, current, node, isSet);
      case 'path':
        return this.folderOrFile(path, key, node, current, field.pathKind ?? 'dir');
      case 'text':
      case 'secret': {
        const typed = await this.app.text({
          path,
          label: Text.humanize(key[key.length - 1]),
          about: field.help ? [field.help] : [],
          initial: typeof current === 'string' ? current : '',
          allowEmpty: node.check('') === true,
          masked: field.kind === 'secret',
          validate: (v) => node.check(v),
        });
        return typed === undefined ? undefined : { value: typed };
      }
      case 'list':
        return this.list(path, key, node, field, current);
      case 'map':
        return field.element?.kind === 'object'
          ? new ObjectMapEditor(this.app, path, node, this, key).run(
              _.isPlainObject(current) ? (current as Record<string, Record<string, unknown>>) : {},
            )
          : new MapEditor(this.app, path, node, this, key).run(
              _.isPlainObject(current) ? (current as Record<string, unknown>) : {},
            );
      case 'object':
        return new ObjectEditor(this.app, path, node, this, key).run(
          _.isPlainObject(current) ? (current as Record<string, unknown>) : (node.initial() as Record<string, unknown>),
        );
      default:
        return this.json(path, key, node, current);
    }
  }

  /** A choice with "Custom…" for a value of your own (a number or a text besides the fixed values). */
  private async custom(path: string[], key: string[], node: SchemaNode, current: unknown): Promise<Edited> {
    const open = node.openOption!;
    const custom = '@custom';
    const picked = await this.app.choose(
      path,
      node.description ?? '',
      [
        ...node.choiceValues.map((v) => ({ value: v as unknown, label: choiceLabel(v) })),
        {
          value: custom as unknown,
          label: 'Custom ' + open.type + '…',
          description: 'Type a ' + open.type + ' of your own.',
        },
      ],
      node.choiceValues.includes(current) ? current : current !== undefined ? custom : undefined,
    );
    if (picked === undefined) return undefined;
    if (picked !== custom) return { value: picked };
    const own = node.choiceValues.includes(current) ? undefined : current;
    return open.type === 'number' ? this.number(path, key, open, own, node, true) : this.edit(path, key, open, own);
  }

  /** A list: ticks for fixed values, a form per entry for objects, otherwise text (or paths) one per entry. */
  private async list(path: string[], key: string[], node: SchemaNode, field: Field, current: unknown): Promise<Edited> {
    const kind = field.element?.kind;
    if (kind === 'enum') {
      const ticked = Array.isArray(current) ? current : [];
      const picked = await this.app.list<unknown>({
        path,
        intro: node.description,
        multi: true,
        items: node.element!.choices.map((v) => ({ value: v, label: String(v), checked: ticked.includes(v) })),
      });
      return picked.kind === 'multi' ? { value: picked.values } : undefined;
    }
    if (kind === 'object')
      return new ObjectListEditor(this.app, path, node, this, key).run(
        Array.isArray(current) ? (current as Record<string, unknown>[]) : [],
      );
    return new StringListEditor(this.app, path, node, this, key, field.element?.pathKind).run(
      Array.isArray(current) ? (current as string[]) : [],
    );
  }

  /**
   * A number typed in. `autoNode` is the setting itself (the union when this is the number of a union): when it takes
   * auto, the letters of the word are accepted and auto stores "auto" or puts the default back, as the setting says.
   */
  private async number(
    path: string[],
    key: string[],
    node: SchemaNode,
    current: unknown,
    autoNode: SchemaNode,
    isSet: boolean,
  ): Promise<Edited> {
    const range = node.rangeText();
    const auto = autoMeaning(autoNode);
    const dflt = _.get(DEFAULTS, key) as unknown;
    const autoHint =
      auto === 'value'
        ? ', or auto'
        : auto === 'default'
          ? ', or auto for the default' + (typeof dflt === 'number' ? ' (' + sizeText(key, dflt) + ')' : '')
          : '';
    const digits = node.integer ? (node.min !== undefined && node.min >= 0 ? '0-9' : '-0-9') : '-0-9.';
    const typed = await this.app.text({
      path,
      label: Text.humanize(key[key.length - 1]),
      about: node.description ? [node.description] : [],
      hint: 'A ' + (node.integer ? 'whole number' : 'number') + (range ? ': ' + range : '') + autoHint + '.',
      accept: new RegExp('[' + digits + (auto === 'none' ? '' : 'autoAUTO') + ']'),
      initial: current === undefined || (auto === 'default' && !isSet) ? '' : String(current),
      validate: (v) => (auto !== 'none' && isAutoWord(v) ? true : numberProblem(node, v)),
    });
    if (typed === undefined) return undefined;
    if (auto !== 'none' && isAutoWord(typed)) return { value: auto === 'value' ? 'auto' : undefined };
    return { value: Number(typed) };
  }

  /** A folder or file on this PC: the path picker (typing a path still works). */
  private async folderOrFile(
    path: string[],
    key: string[],
    node: SchemaNode,
    current: unknown,
    kind: 'dir' | 'file',
  ): Promise<Edited> {
    const picked = await askPath(this.app, {
      path,
      title: 'Choose ' + (kind === 'file' ? 'the file' : 'the folder') + ': ' + Text.humanize(key[key.length - 1]),
      about: node.description ? [node.description] : [],
      kind,
      initial: typeof current === 'string' && current !== 'auto' ? current : '',
      literals: pathLiterals(node),
      validate: (v) => node.check(v),
    });
    return picked === undefined ? undefined : { value: picked };
  }

  private async pick(path: string[], node: SchemaNode, current: unknown, values: unknown[]): Promise<Edited> {
    const picked = await this.app.choose(
      path,
      node.description ?? '',
      values.map((v) => ({ value: v, label: choiceLabel(v) })),
      current,
    );
    return picked === undefined ? undefined : { value: picked };
  }

  private async suggest(
    path: string[],
    key: string[],
    node: SchemaNode,
    current: unknown,
    suggestions: string[],
  ): Promise<Edited> {
    const other = '@other';
    const picked = await this.app.choose<string>(
      path,
      node.description ?? '',
      [
        ...suggestions.map((s) => ({ value: s, label: s })),
        { value: other, label: 'Other…', description: 'Type a name that is not in the list.' },
      ],
      typeof current === 'string' ? current : undefined,
    );
    if (picked === undefined) return undefined;
    if (picked !== other) return { value: picked };
    const typed = await this.app.text({
      path,
      label: Text.humanize(key[key.length - 1]),
      initial: typeof current === 'string' ? current : '',
      validate: (v) => node.check(v),
    });
    return typed === undefined ? undefined : { value: typed };
  }

  private async json(path: string[], key: string[], node: SchemaNode, current: unknown): Promise<Edited> {
    const typed = await this.app.text({
      path,
      label: Text.humanize(key[key.length - 1]) + ' (JSON)',
      about: node.description ? [node.description] : [],
      initial: current === undefined ? '' : JSON.stringify(current),
      validate: (v) => {
        try {
          return node.check(JSON.parse(v));
        } catch {
          return 'This is not valid JSON.';
        }
      },
    });
    return typed === undefined ? undefined : { value: JSON.parse(typed) };
  }
}
