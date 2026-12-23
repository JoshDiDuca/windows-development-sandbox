// The real ports of the event feed: eventwatch.exe as a child of the daemon. Its standard input stays open for as long
// as the daemon lives, and it ends when that closes.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { timedSync } from '../runtime/blocking.js';
import { warn } from '../runtime/log.js';
import { dryRun, isWin } from '../runtime/paths.js';
import { EventFeed, type Helper, type Subscription } from './event-feed.js';

const ERROR_CHARS = 400;

async function open(args: readonly string[]): Promise<Helper> {
  const exe = await ensureCompiledAsync('eventwatch');
  const child = timedSync('starting eventwatch.exe', () =>
    spawn(exe, [...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }),
  );
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', (c: string) => {
    if (errors.length < ERROR_CHARS) errors += c;
  });
  child.stdin.on('error', () => undefined); // it has gone: 'close' says so
  const lines = createInterface({ input: child.stdout });
  return {
    listen(line, end) {
      let over = false;
      const gone = (why: string): void => {
        if (!over) end(why);
        over = true;
      };
      lines.on('line', line);
      child.once('error', (e) => gone(e.message));
      child.once('close', (code) => gone(errors.trim().slice(0, ERROR_CHARS) || 'exit code ' + code));
    },
    pause: () => void lines.pause(),
    resume: () => void lines.resume(),
    kill: () => void child.kill(),
  };
}

/** Watches the event logs for the daemon's life. */
export function startEventWatch(subscriptions: readonly Subscription[]): void {
  if (!isWin || dryRun || !subscriptions.length) return;
  const feed = new EventFeed(subscriptions, {
    open,
    warn,
    now: () => Date.now(),
    later: (ms, work) => {
      const timer = setTimeout(work, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
  });
  void feed.start();
}
