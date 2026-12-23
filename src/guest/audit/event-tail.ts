// The guest's own crash evidence. The sandbox's event log and crash folders vanish when it closes, so every minute the
// daemon copies new records of the System and Application logs that matter (blue screens, unexpected stops, memory
// exhaustion, disk errors, application crashes and hangs) to C:\AgentData\logs\events-<boot>.log, which survives the
// wipe, and counts new Unreal crash reports of the active projects. Best effort: it never stops anything.
import fs from 'node:fs';
import path from 'node:path';
import { execResultAsync } from '../runtime/process.js';
import { fitToCap, parseEventTail, tailLine } from './parse.js';
import { isWin, dryRun, logsDir, run } from '../runtime/paths.js';
import { log, warn } from '../runtime/log.js';
import { workspace } from '../runtime/session.js';
import { errMsg } from '../../core/util/errors.js';
import type { Subscription } from './event-feed.js';

const PASS_MS = 60 * 1000;
export const EVENT_LOG_CAP_BYTES = 2 * 1024 * 1024;
const MAX_PROJECTS = 16;
/** What parseEventTail takes at once. */
const EVENTS_PER_PARSE = 100;

const wevtutil = (): string => path.join(process.env.WINDIR ?? 'C:\\Windows', 'System32', 'wevtutil.exe');

/** System: bug check, power loss, memory, disk errors, dirty shutdown. Application: crashes and hangs. */
const LOGS = [
  { name: 'System', ids: [1001, 41, 2004, 153, 129, 55, 6008] },
  { name: 'Application', ids: [1000, 1001, 1002] },
] as const;

const predicateFor = (ids: readonly number[]): string => '(' + ids.map((i) => 'EventID=' + i).join(' or ') + ')';

const two = (n: number): string => String(n).padStart(2, '0');

/**
 * Starts the tail for the daemon's life: Unreal crash folders are counted each minute, and the event logs' new records
 * come through the subscriptions returned. `projects` gives the folders of the active projects.
 */
export function startEventTail(projects: () => Promise<readonly string[]> = activeProjects): Subscription[] {
  if (!isWin || dryRun) return [];
  const d = new Date();
  const boot =
    '' +
    d.getFullYear() +
    two(d.getMonth() + 1) +
    two(d.getDate()) +
    '-' +
    two(d.getHours()) +
    two(d.getMinutes()) +
    two(d.getSeconds());
  const file = path.join(logsDir, 'events-' + boot + '.log');
  const crashCounts = new Map<string, number>();
  let full = false;

  const append = async (lines: readonly string[]): Promise<void> => {
    if (!lines.length || full) return;
    await fs.promises.mkdir(logsDir, { recursive: true });
    const size = await fs.promises.stat(file).then(
      (s) => s.size,
      () => 0,
    );
    const fit = fitToCap(size, lines, EVENT_LOG_CAP_BYTES);
    if (fit.length) await fs.promises.appendFile(file, fit.join('\n') + '\n');
    if (fit.length < lines.length) {
      full = true;
      warn('events: ' + path.basename(file) + ' reached its size cap; no more events are kept this boot');
    }
  };

  let counting = false;
  const countCrashes = async (): Promise<void> => {
    if (counting) return;
    counting = true;
    try {
      await append(await unrealCrashLines(await projects(), crashCounts));
    } catch (e) {
      warn('events: ' + errMsg(e));
    } finally {
      counting = false;
    }
  };
  log('Events: new crash and error events go to ' + file + ' (kept after the sandbox closes).');
  void countCrashes();
  setInterval(() => void countCrashes(), PASS_MS).unref?.();

  return LOGS.map((l): Subscription => {
    const take = async (xml: string, lost: number): Promise<number> => {
      if (lost) warn('events: ' + lost + ' ' + l.name + ' log records were overwritten before they could be read');
      const events = xml.split('</Event>');
      let newest = 0;
      for (let i = 0; i < events.length; i += EVENTS_PER_PARSE) {
        const part = events.slice(i, i + EVENTS_PER_PARSE).join('</Event>') + '</Event>';
        const parsed = parseEventTail(part, l.name, 0);
        newest = Math.max(newest, parsed.newest);
        await append(parsed.records.map(tailLine));
      }
      return newest;
    };
    return {
      name: l.name,
      log: l.name,
      predicate: predicateFor(l.ids),
      start: 'recent',
      pollMs: PASS_MS,
      take: async (xml, lost) => void (await take(xml, lost)),
      async poll(after) {
        const more = after ? ' and EventRecordID>' + after : '';
        const r = await execResultAsync(
          wevtutil(),
          ['qe', l.name, '/q:*[System[' + predicateFor(l.ids) + more + ']]', '/rd:true', '/c:20', '/f:xml'],
          { maxBytes: 8 * 1024 * 1024 },
        );
        if (r.status !== 0) return after;
        return (await take(r.stdout, 0)) || after;
      },
    };
  });
}

/** The project folders the sandbox works in: the launch folder and the projects registered since. */
async function activeProjects(): Promise<readonly string[]> {
  const found = new Set<string>([workspace]);
  try {
    for (const p of await run.listProjectStatusAsync()) found.add(p.workspace);
  } catch {
    // No project status files yet: only the launch folder.
  }
  return [...found].slice(0, MAX_PROJECTS);
}

/** "Unreal: N new crash reports in <project>\Saved\Crashes" for each project whose folder grew (first level). */
async function unrealCrashLines(projects: readonly string[], seen: Map<string, number>): Promise<string[]> {
  const lines: string[] = [];
  for (const project of projects.slice(0, MAX_PROJECTS)) {
    const dir = path.join(project, 'Saved', 'Crashes');
    let count: number;
    try {
      count = (await fs.promises.readdir(dir)).length;
    } catch {
      continue; // not an Unreal project, or no crashes yet
    }
    const before = seen.get(dir);
    seen.set(dir, count);
    if (before === undefined ? count > 0 : count > before)
      lines.push(new Date().toISOString() + ' Unreal: ' + (count - (before ?? 0)) + ' new crash reports in ' + dir);
  }
  return lines;
}
