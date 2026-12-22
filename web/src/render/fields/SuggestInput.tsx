// Text with suggestions (Field.suggestions): any text is fine.
import { Autocomplete } from '@mantine/core';
import type { Field } from '../../../../src/app/kernel/index';

interface SuggestInputProps {
  readonly field: Field;
  readonly value: unknown;
  readonly onChange: (value: unknown) => void;
  readonly error?: string;
}

export function SuggestInput({ field, value, onChange, error }: SuggestInputProps) {
  return (
    <Autocomplete
      label={field.label}
      description={field.help}
      error={error}
      data={[...(field.suggestions ?? [])]}
      value={typeof value === 'string' ? value : ''}
      onChange={onChange}
    />
  );
}
