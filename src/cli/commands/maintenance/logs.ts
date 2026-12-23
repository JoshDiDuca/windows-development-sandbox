// `sandbox logs`: the end of the newest log, the last crash report (--crash), and with --follow the new text until
// Ctrl+C. It reads through the logs feature's queries (readQuery) and only prints and loops: --follow cannot be a
// one-shot operation (see logs.def.ts).
import { CRASH, FREEZE, listLogs, tailLog, type LogTail } from '../../../app/features/logs/index.js';
import { readQuery } from '../../../app/registry.js';
import { fail, sleep } from '../../../core/util/index.js';
import { requireOnPc, type Context } from '../context.js';

export async function logs(ctx: Context): Promise<number> {
  const crash = Boolean(ctx.options.crash);
  if (crash && !(await readQuery(listLogs, ctx)).crash) {
    console.log('No crash report yet: no sandbox has ended in a crash since this was installed.');
    return 0;
  }
  const tail = await readQuery(tailLog, ctx, { name: crash ? CRASH : undefined });
  if (!tail.file) {
    const listed = await readQuery(listLogs, ctx);
    fail('No sandbox logs yet in ' + listed.folder + '.', 'Logs appear after the first start (sandbox claude).');
  }
  console.log('== ' + tail.file + ' ==');
  if (crash) {
    console.log(tail.text);
    return 0;
  }
  process.stdout.write(tail.text);
  if (!ctx.options.follow) return 0;
  console.error('(following; Ctrl+C to stop)');
  return follow(ctx, tail);
}

/** `sandbox freeze-report`: the last freeze's suspects and all recorded freezes compared (the logs page has it too). */
export async function freezeReportCommand(ctx: Context): Promise<number> {
  requireOnPc('freeze-report');
  process.stdout.write((await readQuery(tailLog, ctx, { name: FREEZE })).text);
  return 0;
}

/** Prints what is added to the log until Ctrl+C, and moves on to a newer log when one starts. */
async function follow(ctx: Context, first: LogTail): Promise<number> {
  let stop = false;
  const onInt = (): void => {
    stop = true;
  };
  process.on('SIGINT', onInt);
  let tail = first;
  let gone = false;
  try {
    for (let tick = 1; !stop; tick++) {
      // A 1 s wait in small steps, so Ctrl+C is noticed at once.
      for (let waited = 0; waited < 1000 && !stop; waited += 100) await sleep(100);
      if (stop) break;
      try {
        if (tick % 5 === 0) {
          const newest = (await readQuery(listLogs, ctx)).files[0];
          if (newest && newest.name !== tail.name) {
            process.stdout.write('\n== ' + newest.path + ' ==\n');
            tail = { ...tail, name: newest.name, file: newest.path, next: 0 };
          }
        }
        const more = await readQuery(tailLog, ctx, { name: tail.name, from: tail.next });
        process.stdout.write(more.text);
        tail = { ...tail, next: more.next };
        gone = false;
      } catch {
        // The log was deleted (data clean logs): wait for a new one and read it from the start.
        if (!gone) console.error('(the log is gone; waiting for a new one)');
        gone = true;
        tail = { ...tail, next: 0 };
      }
    }
  } finally {
    process.off('SIGINT', onInt);
  }
  console.error('\n(stopped following)');
  return 0;
}
