// `sandbox claude-settings [show|get|set|unset|allow|ask|deny|edit]`: the actions are the Claude settings feature's
// definitions (src/app/features/claude); with no action the command shows the settings.
import { fail } from '../../core/util/index.js';
import { claudeSettings } from '../../app/features/claude/claude.def.js';
import { definitionHandler } from '../operations/index.js';
import { type Context } from './context.js';

export function claudeSettingsCommand(ctx: Context): number | Promise<number | void> {
  const action = ctx.options.positionals[0];
  if (action === undefined) return definitionHandler(claudeSettings)(ctx);
  return fail(
    'Unknown Claude settings action "' + action + '".',
    'Use: sandbox claude-settings show | get | set | unset | allow | ask | deny | edit',
  );
}
