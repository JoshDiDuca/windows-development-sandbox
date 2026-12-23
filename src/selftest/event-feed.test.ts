// The daemon's event-log watcher (guest/audit/event-feed.ts, audit-lines.ts): it resumes where it was, polls while the
// helper cannot start, and loses no line of a burst.
import { EventFeed, FIRST_WAIT_MS, type Helper, type Subscription } from '../guest/audit/event-feed.js';
import { AuditLines, LINES_PER_FILE } from '../guest/audit/audit-lines.js';
import type { Suite } from './support/suite.js';

interface Fake extends Helper {
  args: readonly string[];
  say(text: string): void;
  die(): void;
}

export const eventFeedSuite: Suite = {
  name: 'event-feed',
  title: 'the event-log watcher: resume, polling fallback, bursts',
  async run(t) {
    const taken: string[] = [];
    const polled: (number | undefined)[] = [];
    const timers: { ms: number; work: () => void }[] = [];
    const helpers: Fake[] = [];
    let broken = true;
    const subscription: Subscription = {
      name: 'audit',
      log: 'Security',
      predicate: '(EventID=4688)',
      start: 'new',
      pollMs: 15000,
      take: async (xml) => void taken.push(xml),
      poll: async (after) => {
        polled.push(after);
        return (after ?? 40) + 1;
      },
    };
    const feed = new EventFeed([subscription], {
      async open(args) {
        if (broken) throw new Error('no compiler');
        let line: (text: string) => void = () => undefined;
        let end: (why: string) => void = () => undefined;
        const fake: Fake = {
          args,
          listen: (l, e) => {
            line = l;
            end = e;
          },
          say: (text) => line(text),
          die: () => end('gone'),
          pause: () => undefined,
          resume: () => undefined,
          kill: () => end('killed'),
        };
        helpers.push(fake);
        return fake;
      },
      warn: () => undefined,
      now: () => 0,
      later: (ms, work) => {
        const timer = { ms, work };
        timers.push(timer);
        return () => void timers.splice(timers.indexOf(timer) >>> 0, timers.includes(timer) ? 1 : 0);
      },
    });
    const fire = (ms: number): void => {
      const i = timers.findIndex((x) => x.ms === ms);
      timers.splice(i, 1)[0]!.work();
    };
    const settle = async (): Promise<void> => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await feed.idle();
    };

    await feed.start();
    await settle();
    t.check(
      polled.length === 1 && polled[0] === undefined && timers.some((x) => x.ms === 15000),
      'a helper that cannot start: polled at once, and again on the old interval',
    );
    broken = false;
    fire(FIRST_WAIT_MS);
    await settle();
    const first = helpers[0]!;
    t.check(
      first.args.at(-1) === '41' && !timers.some((x) => x.ms === 15000),
      'the helper takes over from the last polled record and the polling stops',
    );
    first.say('ready');
    first.say('B audit 50 0 ' + Buffer.from('<Event/>').toString('base64'));
    first.say('B nonsense 99 0 x');
    await settle();
    t.check(taken.join() === '<Event/>', 'a batch reaches its subscription; an unknown line does nothing');
    first.die();
    fire(FIRST_WAIT_MS * 2);
    await settle();
    t.check(
      helpers[1]!.args.at(-1) === '50' && polled.length === 1,
      'after it ends it starts again after a longer wait, from the last record it handed over',
      JSON.stringify({ helpers: helpers.map((h) => h.args), polled, waits: timers.map((x) => x.ms) }),
    );

    const files: string[] = [];
    let later: (() => void) | undefined;
    const lines = new AuditLines({
      write: async (text) => void files.push(text),
      warn: () => undefined,
      later: (work) => (later = work),
    });
    await lines.add([]);
    t.check(later === undefined, 'no events: no timer');
    const burst = Array.from({ length: LINES_PER_FILE + 500 }, (_, i) => 'line ' + i);
    await lines.add(burst);
    later!();
    await lines.flush();
    t.check(
      files.length === 2 && files.join('') === burst.join('\n') + '\n',
      'a burst: a full file at once, the rest at the interval, every line in order',
    );
  },
};
