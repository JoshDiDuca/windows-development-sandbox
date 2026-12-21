// The shape of one entry of the generated catalogue of Claude Code's settings. Pure.
export const KEY_KINDS = ['boolean', 'enum', 'text', 'number', 'list', 'map', 'json'] as const;
export type KeyKind = (typeof KEY_KINDS)[number];

export interface KeySpec {
  readonly key: readonly string[];
  readonly kind: KeyKind;
  readonly choices?: readonly string[];
  /** enum: other text is accepted too (a custom theme). */
  readonly open?: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly integer?: boolean;
  /** list and map: what one entry is. */
  readonly itemKind?: 'text' | 'boolean';
  readonly description: string;
  /** Only the managed settings may set it: never offered. */
  readonly managedOnly: boolean;
  readonly deprecated: boolean;
}
