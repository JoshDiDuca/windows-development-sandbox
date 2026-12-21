// Permission rules (Field kind 'rules'): tags with the tool names offered while typing, each entry checked as a rule.
// Not wired into FieldInput yet: FieldInput belongs to W2, so after W2 merges add one line there:
//   case 'rules': return <RulesInput field={field} value={value} onChange={onChange} error={error} />;
import { TagsInput } from '@mantine/core';
import { fieldProblem, RULE_TOOLS, type Field } from '../../../../src/app/kernel/index';

interface RulesInputProps {
  readonly field: Field;
  readonly value: unknown;
  readonly onChange: (value: unknown) => void;
  readonly error?: string;
}

export function RulesInput({ field, value, onChange, error }: RulesInputProps) {
  const items = Array.isArray(value) ? value.map((v) => String(v)) : [];
  return (
    <TagsInput
      label={field.label}
      description={field.help}
      value={items}
      data={[...RULE_TOOLS]}
      placeholder="Bash(git status:*)"
      onChange={(next) => onChange(next)}
      error={error ?? fieldProblem(field, items)}
      clearable
    />
  );
}
