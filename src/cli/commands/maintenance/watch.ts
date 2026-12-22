import { watch } from '../../../sync/index.js';
import { type Context } from '../context.js';

/** The watcher's process; it exits with its work (cli/index.ts endsWithItsWork). */
export async function watcher(ctx: Context): Promise<void> {
  await watch(ctx.dataPath, {
    restartAfterCrash: ctx.loaded.config.resume.restartAfterCrash,
    entry: ctx.entry,
    config: ctx.options.config,
    ...(typeof ctx.options.raw.launch === 'string' ? { launchId: ctx.options.raw.launch } : {}),
  });
}
