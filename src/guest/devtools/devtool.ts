// One `sbx-<name>` helper for terminals and the agent (sbx-steam, sbx-fivem): runtime\tool.js
// runs it with the rest of the command line. Boot writes the .cmd shims for the toolchains that are on.
export type DevToolName = 'steam' | 'fivem';

export interface DevTool {
  readonly name: DevToolName;
  /** One line for its usage and the agent's guide. */
  readonly summary: string;
  run(args: readonly string[]): Promise<number>;
}
