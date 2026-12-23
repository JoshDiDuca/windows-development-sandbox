// The parts of the status page that answer "is all well?": what needs the owner (one list, each with its next step),
// how full the sandbox is, and its sessions with a way into each. Pure; sandbox.def.ts puts the page together.
import { action, ago, link, plural, type Fact, type Item, type Section } from '../../kernel/index.js';
import { CRASH, FREEZE } from '../logs/logs.def.js';
import { cleanUpSandbox, vmDumps } from './recovery.def.js';
import type { SandboxStatus } from './sandbox.def.js';

/** From this share of its memory in use, the sandbox is nearly full. */
const MEMORY_FULL_PERCENT = 90;

/** True when the sandbox went away without anybody closing it. */
export function crashed(o: SandboxStatus): boolean {
  return !o.sandbox.running && o.lastEnd !== undefined && o.lastEnd.crashed !== false;
}

function item(id: string, label: string, extra: Partial<Item> = {}): Item {
  return { id: 'attention:' + id, label, tone: 'warn', ...extra };
}

/** What needs the owner, the most urgent first. */
export function attentionItems(o: SandboxStatus): Item[] {
  const items: Item[] = [];
  if (crashed(o) && o.lastEnd)
    items.push(
      item('crash', 'The last sandbox ended unexpectedly', {
        tone: 'danger',
        hint: o.lastEnd.text,
        primary: link({ kind: 'view', view: 'logs', params: { name: CRASH } }, 'Show crash report', { verb: 'show' }),
        actions: [action(vmDumps, { action: 'on' }, { key: 'd', verb: 'keep a VM crash dump', importance: 3 })],
      }),
    );
  if (o.frozen)
    items.push(
      item('freeze', 'A sandbox froze ' + ago(o.frozen.at), {
        hint: 'Which programs had just started is in the freeze report.',
        primary: link({ kind: 'view', view: 'logs', params: { name: FREEZE } }, 'Show freeze report', { verb: 'show' }),
      }),
    );
  if (o.leftover)
    items.push(
      item('leftover', 'Windows Sandbox programs are left over', {
        tone: 'danger',
        hint: o.leftover.text,
        primary: action(cleanUpSandbox, {}, { key: 'c', verb: 'clean up', importance: 1 }),
      }),
    );
  for (const p of o.problems ?? [])
    items.push(
      item('problem:' + p.id, p.what + ' keeps failing', {
        hint: p.why + ' (since ' + ago(p.since) + ')',
        primary: link({ kind: 'view', view: 'logs' }, 'Show logs', { verb: 'show' }),
      }),
    );
  if (o.load && o.load.memoryPercent >= MEMORY_FULL_PERCENT)
    items.push(
      item('full', 'The sandbox is nearly out of memory', {
        hint: o.load.memoryPercent + ' % in use. Close a session or stop a build.',
      }),
    );
  if (o.memoryProtection)
    items.push(
      item('protection', 'Memory protection is off', {
        hint: o.memoryProtection.text,
        primary: link({ kind: 'setting', key: 'sandbox.pressureResponse' }, 'Show the setting', { verb: 'show' }),
      }),
    );
  if (o.buildDisk?.warn)
    items.push(
      item('buildDisk', 'The build disk needs a look', {
        hint: o.buildDisk.text,
        primary: link({ kind: 'view', view: 'buildDisk' }, 'Open', { verb: 'open' }),
      }),
    );
  if (o.health?.needsYou)
    items.push(
      item(
        'health',
        plural(o.health.needsYou, 'health problem') + ' need' + (o.health.needsYou === 1 ? 's' : '') + ' you',
        {
          hint: 'Found by the check ' + ago(o.health.at) + '.',
          primary: link({ kind: 'view', view: 'health' }, 'Show', { verb: 'show' }),
        },
      ),
    );
  if (o.newVersion)
    items.push(
      item('update', 'Version ' + o.newVersion + ' is available', {
        tone: 'accent',
        primary: link({ kind: 'view', view: 'updates' }, 'Show', { verb: 'show' }),
      }),
    );
  return items;
}

/** The list, or nothing when all is well. */
export function attentionSection(o: SandboxStatus): Section | null {
  const items = attentionItems(o);
  return items.length ? { id: 'attention', title: 'Needs attention', items } : null;
}

/** How full the running sandbox is, from its last heartbeat. */
export function loadFacts(load: SandboxStatus['load']): Fact[] {
  if (!load) return [];
  const percent = (id: string, label: string, value: number): Fact => ({
    id,
    label,
    value: value + ' % in use',
    meter: { value, max: 100 },
    ...(value >= MEMORY_FULL_PERCENT && id === 'memory' ? { tone: 'warn' as const } : {}),
  });
  return [
    percent('memory', 'Memory', load.memoryPercent),
    ...(load.cpuPercent === null ? [] : [percent('processor', 'Processors', load.cpuPercent)]),
  ];
}

/** The running sessions of every project, each with a way into its terminal. */
export function sessionsSection(o: SandboxStatus): Section | null {
  const terminal = (session: string): Item['primary'] =>
    link({ kind: 'terminal', session }, 'Open', { verb: 'attach' });
  const items: Item[] = [
    ...o.projects.flatMap((p) =>
      p.sessions.map((s) => ({
        id: 'session:' + s.id,
        label: s.harness + '  ' + p.name,
        webHint: 'started ' + ago(s.started) + ' · ' + s.viewers,
        hint: 'started ' + ago(s.started) + ', ' + s.viewers,
        icon: s.harness,
        primary: terminal(s.id),
      })),
    ),
    ...o.otherSessions.map((s) => ({
      id: 'session:' + s.id,
      label: s.harness + '  ' + s.id,
      hint: s.cwd,
      icon: s.harness,
      primary: terminal(s.id),
    })),
  ];
  return items.length ? { id: 'sessions', title: 'Sessions', items } : null;
}
