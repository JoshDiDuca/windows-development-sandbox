// What a value of a catalogue key must look like, as a zod schema. Pure.
import { z } from 'zod';
import { parseRule } from '../../kernel/index.js';
import type { KeySpec } from './catalogue-types.def.js';

const RulesSchema = z.array(
  z.string().superRefine((text, ctx) => {
    const rule = parseRule(text);
    if (!rule.ok) ctx.addIssue({ code: 'custom', message: text + ': ' + rule.problem });
  }),
);

/** The schema of one key's value. `rules`: the key holds permission rules. */
export function specZod(spec: KeySpec, rules = false): z.ZodType {
  if (rules) return RulesSchema;
  switch (spec.kind) {
    case 'boolean':
      return z.boolean();
    case 'enum': {
      const values = spec.choices ?? [];
      const fixed = z.enum(values as [string, ...string[]]);
      return spec.open ? z.union([fixed, z.string().min(1)]) : fixed;
    }
    case 'text':
      return z.string();
    case 'number': {
      let n = z.number();
      if (spec.integer) n = n.int();
      if (spec.min !== undefined) n = n.min(spec.min);
      if (spec.max !== undefined) n = n.max(spec.max);
      return n;
    }
    case 'list':
      return z.array(z.string());
    case 'map':
      return z.record(z.string(), spec.itemKind === 'boolean' ? z.boolean() : z.string());
    default:
      return z.unknown();
  }
}
