// A whole JSON value in a monospace editor, checked as you type (Field kind 'json'). Not wired into FieldInput yet
// (W2's file); FieldInput's own JsonFieldInput does this today, so this one is for after W2.
import { JsonInput as MantineJson } from '@mantine/core';
import type { Field } from '../../../../src/app/kernel/index';

interface JsonInputProps {
  readonly field: Field;
  readonly value: unknown;
  readonly onChange: (value: unknown) => void;
  readonly error?: string;
}

export function JsonInput({ field, value, onChange, error }: JsonInputProps) {
  return (
    <MantineJson
      label={field.label}
      description={field.help}
      error={error}
      formatOnBlur
      autosize
      minRows={6}
      maxRows={24}
      validationError="That is not valid JSON."
      defaultValue={JSON.stringify(value ?? {}, null, 2)}
      onChange={(text) => {
        try {
          onChange(JSON.parse(text));
        } catch {
          // Not valid yet: the value stays as it was until it parses.
        }
      }}
    />
  );
}
