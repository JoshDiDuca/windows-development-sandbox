// Recommended settings and Reset to defaults: what to change for this PC and why, and putting settings back to their
// defaults. Pure: schemas and the text of the list; the work is in recommend.run.ts.
import { z } from 'zod';
import { defineOperation, defineQuery } from '../../kernel/index.js';
import { KeySchema, ScopeSchema } from './settings-keys.def.js';

export const RecommendationSchema = z.object({
  rule: z.string().describe('The id of the recommendation'),
  key: z.string().nullable().describe('The setting; none for advice (nothing in your file changes)'),
  currentText: z.string(),
  toText: z.string(),
  reason: z.string(),
});
export type RecommendationRow = z.output<typeof RecommendationSchema>;

const RecommendOutput = z.object({
  pc: z.array(z.string()).describe('What was found about this PC, one line each'),
  items: z.array(RecommendationSchema),
});
export type RecommendList = z.output<typeof RecommendOutput>;

/** The list as plain lines: the PC, then each recommendation with its reason (wrapped at `width`). */
export function recommendLines(list: RecommendList, width = 100): string[] {
  if (!list.items.length) return [...list.pc, '', 'Your settings already match the recommendations for this PC.'];
  const keyWidth = Math.max(...list.items.map((i) => (i.key ?? i.rule).length));
  const out = [
    ...list.pc,
    '',
    list.items.length === 1 ? '1 recommendation' : list.items.length + ' recommendations',
    '',
  ];
  for (const item of list.items) {
    const name = (item.key ?? item.rule).padEnd(keyWidth);
    out.push(
      '  ' + name + '  ' + (item.key === null ? item.currentText : item.currentText + '  →  ' + item.toText),
      ...wrap(item.reason, width - 4).map((l) => '    ' + l),
      '',
    );
  }
  return out.slice(0, -1);
}

/** Text cut into lines of at most `width` characters at spaces. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? line + ' ' + word : word;
  }
  return line ? [...lines, line] : lines;
}

export const listRecommendations = defineQuery({
  id: 'settings.recommendations',
  title: 'Recommended settings',
  summary: 'what to change for this PC, and why',
  input: z.object({}),
  output: RecommendOutput,
  text: (o) => recommendLines(o).join('\n'),
  surfaces: {
    except: {
      menu: 'Recommended settings shows the list before it asks',
      web: 'the Recommended settings action shows the list',
    },
  },
  cli: { name: 'config', action: 'recommendations', json: true },
});

const AppliedOutput = z.object({
  changed: z.number().describe('How many settings changed'),
  backup: z.string().nullable().describe('Where your old file was kept (none when nothing changed)'),
  message: z.string().describe('What happened'),
});

export const applyRecommendations = defineOperation({
  id: 'settings.recommend',
  title: 'Recommended settings…',
  summary: 'look at this PC, show what to change and why, and apply what you pick (your old file is kept)',
  input: z.object({
    rules: z.array(z.string().max(60)).max(50).optional().describe('Only these (the ids in the list)'),
    apply: z.boolean().default(false).describe('Apply every recommendation without asking'),
  }),
  output: AppliedOutput,
  text: (o) => o.message,
  cli: { name: 'config', action: 'recommend', positional: ['rules'], flags: { apply: { flag: '--apply' } } },
});

export const resetToDefaults = defineOperation({
  id: 'settings.defaults',
  title: 'Reset to defaults…',
  summary: 'put one setting, a group, a category or every setting back to its default (your old file is kept)',
  input: z.object({
    scope: ScopeSchema.default('user'),
    key: KeySchema.optional().describe('A setting or a group, e.g. sandbox or sandbox.memoryMb; none = everything'),
    category: z.string().max(40).optional().describe('A category id, e.g. machine'),
  }),
  output: AppliedOutput,
  text: (o) => o.message,
  cli: {
    name: 'config',
    action: 'defaults',
    positional: ['key'],
    flags: { scope: { flag: '--scope', value: 'user|project' }, category: { flag: '--category', value: 'id' } },
  },
});
