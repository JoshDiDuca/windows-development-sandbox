// The running sandbox as a whole: what it is doing (a live query), its window, and stopping it. Pure: schemas, labels
// and the view; sandbox.run.ts does the work.
import { z } from 'zod';
import {
  action,
  ago,
  defineOperation,
  defineQuery,
  defineView,
  link,
  plural,
  type Fact,
  type Item,
  type Page,
  type Section,
} from '../../kernel/index.js';
import { CRASH } from '../logs/logs.def.js';

const ProjectSchema = z.object({
  name: z.string().describe('The project'),
  host: z.string().describe('Its folder on this PC'),
  guest: z.string().describe('Its folder in the sandbox'),
  mechanism: z.string().describe('How it got into the sandbox (launch, root, boot, wsb or hcs)'),
  here: z.boolean().describe('The project of the current folder'),
  setup: z.object({ phase: z.string(), message: z.string() }).describe('How far its setup is'),
  databases: z.array(z.object({ database: z.string(), port: z.number(), state: z.string() })),
  sessions: z.array(z.object({ id: z.string(), harness: z.string(), viewers: z.string(), started: z.string() })),
  repoGuard: z.array(z.string()).describe('Repo guard findings in its folder'),
});

const StateSchema = z.object({
  running: z.boolean().describe('A Windows Sandbox is running'),
  phase: z.string().describe('What it is doing (ready, provisioning ...)'),
  message: z.string().optional().describe('Its last message'),
  headless: z.boolean().optional().describe('Its window is hidden'),
  startedAt: z.number().nullable().describe('When it started (ms), if known'),
  daemon: z.string().describe("The sandbox helper's answer"),
  account: z.string().nullable().describe('The Claude login it uses'),
  syncWatcher: z.boolean().describe('The background history sync runs'),
  sync: z
    .enum(['serving', 'off', 'silent', 'unknown'])
    .describe("This sandbox's background sync: off = it stopped while the sandbox runs, silent = it hangs"),
});

export const SandboxStatusSchema = z.object({
  /** Present when the running sandbox is another user's. */
  shared: z
    .object({
      line: z.string().describe('"Running, started by alice (shared with you)"'),
      limited: z.boolean().describe('Not shared with you: nothing more is shown'),
      startedBy: z.string().nullable().describe('Whose it is'),
    })
    .optional(),
  sandbox: StateSchema,
  here: z.object({ folder: z.string(), project: z.string().nullable(), guest: z.string().nullable() }),
  roots: z.array(z.object({ host: z.string(), guest: z.string() })),
  projects: z.array(ProjectSchema),
  otherSessions: z.array(z.object({ id: z.string(), harness: z.string(), cwd: z.string() })),
  repoGuard: z.object({ guarded: z.number(), findings: z.array(z.string()) }),
  /** Memory protection (the governor and the gate) does not run: sandbox.pressureResponse is off. */
  memoryProtection: z
    .object({ text: z.string().describe('Memory protection is off (sandbox.pressureResponse)') })
    .optional()
    .describe('Memory protection is off'),
  /** The build disk (storage.buildDisk) when it is on or a file of it is left: one line for the status. */
  buildDisk: z
    .object({ text: z.string().describe('Its state in a line'), warn: z.boolean().describe('It needs a look') })
    .optional()
    .describe('The build disk'),
  /** How the last sandbox ended and why (it is not running now). */
  lastEnd: z
    .object({
      text: z.string().describe('What happened'),
      at: z.string().describe('When (ISO time)'),
      crashed: z.boolean().optional().describe('False when it was closed or this PC restarted: nothing went wrong'),
    })
    .optional()
    .describe('How the last sandbox ended'),
  /** Windows Sandbox programs left behind by a sandbox that is gone (Windows then refuses to start a new one). */
  leftover: z
    .object({ text: z.string().describe('What was found') })
    .optional()
    .describe('Windows Sandbox programs are left over from a sandbox that is gone'),
});
export type SandboxStatus = z.output<typeof SandboxStatusSchema>;

const MessageSchema = z.object({ message: z.string().describe('What happened') });

/** "pong (2 session(s) running)": the helper in the sandbox gave a sign of life lately. In plain words. */
export function helperText(answer: string): string {
  const sessions = /^pong \((\d+) session/.exec(answer);
  if (!sessions) return answer;
  return 'responding, ' + plural(Number(sessions[1]), 'session') + ' running';
}

/** The running sandbox has no working background sync: what every surface says about it. Null when all is well. */
export function syncProblem(
  s: Pick<SandboxStatus['sandbox'], 'running' | 'sync'>,
): { readonly short: string; readonly text: string } | null {
  if (!s.running || (s.sync !== 'off' && s.sync !== 'silent')) return null;
  const what = s.sync === 'off' ? 'has stopped' : 'does not respond';
  return {
    short: 'background sync ' + (s.sync === 'off' ? 'stopped' : 'not responding'),
    text:
      'The background sync ' +
      what +
      ' while the sandbox runs: no clipboard, history copy, audit or git-hook guard. Run sandbox start to start it again.',
  };
}

/** How long it has been up ("3 h"), or null. */
function uptime(s: SandboxStatus['sandbox']): string | null {
  return s.running && s.startedAt ? ago(s.startedAt).replace(' ago', '') : null;
}

export const sandboxStatus = defineQuery({
  id: 'sandbox.status',
  title: 'Sandbox status',
  summary: 'show what the sandbox is doing',
  input: z.object({}),
  output: SandboxStatusSchema,
  access: 'view',
  live: { everyMs: 2500 },
  cli: {
    name: 'status',
    group: 'Sessions',
    json: true,
    // The --json shape `sandbox status` has always printed.
    shapeJson: (o) => {
      if (o.shared?.limited) return { sandbox: { running: true, shared: false, startedBy: o.shared.startedBy } };
      const s = o.sandbox;
      const borrowed = o.shared?.startedBy ? { startedBy: o.shared.startedBy, shared: true } : {};
      return {
        sandbox: {
          ...borrowed,
          running: s.running,
          phase: s.phase,
          message: s.message,
          headless: s.headless,
          uptime: uptime(s),
          daemon: s.daemon,
          account: s.account,
          syncWatcher: s.syncWatcher,
          sync: s.sync,
        },
        here: o.here,
        roots: o.roots,
        projects: o.projects,
        otherSessions: o.otherSessions,
        repoGuard: o.repoGuard,
        ...(o.buildDisk ? { buildDisk: o.buildDisk } : {}),
        ...(o.lastEnd ? { lastEnd: o.lastEnd } : {}),
        ...(o.leftover ? { leftover: o.leftover } : {}),
      };
    },
  },
});

export const showWindow = defineOperation({
  id: 'sandbox.showWindow',
  access: 'control',
  title: 'Show the window',
  summary: 'show the sandbox window',
  input: z.object({}),
  output: MessageSchema,
  text: (o) => o.message,
  cli: { name: 'show', group: 'Sessions' },
});

export const hideWindow = defineOperation({
  id: 'sandbox.hideWindow',
  access: 'control',
  title: 'Hide the window',
  summary: 'hide the sandbox window (it keeps running)',
  input: z.object({}),
  output: MessageSchema,
  text: (o) => o.message,
  cli: { name: 'hide', group: 'Sessions' },
});

export const cleanUpSandbox = defineOperation({
  id: 'sandbox.cleanUp',
  title: 'Clean up Windows Sandbox…',
  summary: 'close the Windows Sandbox programs a dead sandbox left behind, so a new one can start',
  input: z.object({
    service: z
      .boolean()
      .optional()
      .describe('Also restart the Windows Sandbox service (Windows asks for administrator permission)'),
  }),
  output: z.object({
    outcome: z.enum(['nothing', 'alive', 'declined', 'cleaned', 'service-restarted', 'failed']),
    message: z.string(),
  }),
  text: (o) => o.message,
  cli: {
    name: 'cleanup',
    group: 'Sessions',
    flags: { service: { flag: '--service' } },
    yes: 'do not ask before closing them',
  },
});

export const vmDumps = defineOperation({
  id: 'sandbox.vmDumps',
  title: "Keep a crash dump of the sandbox's VM…",
  summary:
    "keep a crash dump of the program that runs the sandbox's VM (vmwp.exe), so the next crash says which part of Windows failed (Windows asks for administrator permission)",
  input: z.object({
    action: z.enum(['on', 'off', 'status']).default('status').describe('on, off, or status (the default)'),
  }),
  output: z.object({
    on: z.boolean().describe('Crash dumps of vmwp.exe are kept'),
    folder: z.string().describe('Where the dumps go'),
    message: z.string(),
  }),
  text: (o) => o.message,
  cli: { name: 'vm-dumps', group: 'Sessions', positional: ['action'], json: true },
});

export const stopSandbox = defineOperation({
  id: 'sandbox.stop',
  access: 'control',
  title: 'Stop the sandbox…',
  summary: "shut the sandbox down (every project's sessions end)",
  input: z.object({}),
  output: z.object({ stopped: z.boolean().describe('It was asked to shut down'), message: z.string() }),
  danger: true,
  text: (o) => o.message,
  cli: { name: 'stop', group: 'Agents', yes: "do not ask when other projects' sessions would end" },
});

const MECHANISM_TEXT: Readonly<Record<string, string>> = {
  launch: 'started from here',
  root: 'in a project root',
  boot: 'mapped at start',
  wsb: 'wsb share',
  hcs: 'live folder through HCS, alpha',
};

function projectItem(p: SandboxStatus['projects'][number]): Item {
  return {
    id: 'project:' + p.name,
    label: p.name,
    icon: 'project',
    hint: p.host + '  ->  ' + p.guest + '  (' + (MECHANISM_TEXT[p.mechanism] ?? 'wsb share') + ')',
    webHint: p.host + ' → ' + p.guest + ' (' + (MECHANISM_TEXT[p.mechanism] ?? 'wsb share') + ')',
    marked: p.here,
    details: [
      'Setup: ' + p.setup.phase + (p.setup.phase === 'ready' ? '' : ' - ' + p.setup.message),
      ...(p.databases.length
        ? ['Databases: ' + p.databases.map((d) => d.database + ' :' + d.port + ' ' + d.state).join(', ')]
        : []),
      ...p.sessions.map((s) => 'Session: ' + s.harness + ' ' + s.id + ', ' + s.viewers + ', started ' + ago(s.started)),
      ...p.repoGuard.map((f) => 'Guard: ' + f),
    ],
    webDetails: [
      { label: 'Setup', value: p.setup.phase + (p.setup.phase === 'ready' ? '' : ' - ' + p.setup.message) },
      ...(p.databases.length
        ? [{ label: 'Databases', value: p.databases.map((d) => d.database + ' :' + d.port + ' ' + d.state).join(', ') }]
        : []),
      ...p.sessions.map((s) => ({
        label: 'Session',
        value: s.harness + ' ' + s.id + ', ' + s.viewers + ', started ' + ago(s.started),
      })),
      ...p.repoGuard.map((f) => ({ label: 'Guard', value: f })),
    ],
  };
}

function facts(o: SandboxStatus): Fact[] {
  const s = o.sandbox;
  const sessions = o.projects.reduce((n, p) => n + p.sessions.length, 0) + o.otherSessions.length;
  const fact = (id: string, label: string, value: string, extra: Partial<Fact> = {}): Fact => ({
    id,
    label,
    value,
    ...extra,
  });
  return [
    ...(o.shared?.startedBy ? [fact('owner', 'Started by', o.shared.startedBy)] : []),
    // One line for what it is doing: "Ready", "Installing Rust ...", or "not running".
    fact('state', 'State', s.running ? s.message || s.phase : 'not running', {
      valueKind: 'sentence',
      tone: !s.running ? 'muted' : s.phase === 'ready' ? 'ok' : 'warn',
    }),
    ...(s.running
      ? [
          fact('window', 'Window', s.headless ? 'hidden' : 'shown'),
          fact('uptime', 'Uptime', uptime(s) ?? '-'),
          // The session count is its own fact: the helper only says whether it answers.
          fact(
            'helper',
            'Helper',
            s.daemon === '-' ? '-' : s.daemon.startsWith('pong') ? 'Responding (within the last 30 s)' : s.daemon,
            {
              valueKind: 'sentence',
            },
          ),
          fact('sessions', 'Sessions', String(sessions)),
        ]
      : []),
    ...(o.memoryProtection
      ? [fact('memory', 'Memory', o.memoryProtection.text, { tone: 'warn', valueKind: 'sentence' })]
      : []),
    ...(o.buildDisk
      ? [
          fact('buildDisk', 'Build disk', o.buildDisk.text, {
            valueKind: 'sentence',
            ...(o.buildDisk.warn ? { tone: 'warn' as const } : {}),
          }),
        ]
      : []),
    ...(o.leftover ? [fact('leftover', 'Windows Sandbox', o.leftover.text, { tone: 'warn' })] : []),
    ...(o.lastEnd
      ? [
          fact('lastEnd', 'Last sandbox', o.lastEnd.text, {
            valueKind: 'sentence',
            ...(o.lastEnd.crashed === false ? {} : { tone: 'warn' as const }),
          }),
        ]
      : []),
    fact('account', 'Account', s.account ?? 'none selected', { valueKind: 'sentence' }),
    fact('sync', 'Background sync', syncProblem(s)?.text ?? (s.syncWatcher ? 'on' : 'off'), {
      valueKind: 'sentence',
      ...(syncProblem(s) ? { tone: 'warn' as const } : {}),
    }),
  ];
}

function projectsSection(o: SandboxStatus): Section {
  const roots: Item[] = o.roots.map((r) => ({
    id: 'root:' + r.host,
    label: 'root',
    icon: 'folder',
    hint: r.host + '  ->  ' + r.guest + '  (every project in it opens without a restart)',
    webHint: r.host + ' → ' + r.guest + ' (every project in it opens without a restart)',
  }));
  const here = o.projects.some((p) => p.here);
  return {
    id: 'projects',
    title: 'Projects',
    items: [...o.projects.map(projectItem), ...roots],
    ...(here ? {} : { actions: [link({ kind: 'view', view: 'agents' }, 'Start an agent here…', { verb: 'start' })] }),
    notes: [
      here
        ? { text: '* = the project of this folder', tone: 'muted', legend: true }
        : { text: o.here.folder + ' is not in this sandbox.', tone: 'muted' },
    ],
  };
}

function guardSection(o: SandboxStatus): Section {
  const findings = o.repoGuard.findings;
  return {
    id: 'guard',
    title: 'Repo guard',
    summary:
      'Watching ' +
      plural(o.repoGuard.guarded, 'folder') +
      '. ' +
      (findings.length
        ? plural(findings.length, 'change') + ' from the sandbox were blocked:'
        : 'Nothing from the sandbox needed blocking.'),
    items: findings.slice(-10).map((f, i) => ({ id: 'guard:' + i, label: f, tone: 'warn' as const })),
  };
}

/** The status page: the facts, the window and stop actions, the projects, and the repo guard. */
export function sandboxPage(o: SandboxStatus): Page {
  const problem = syncProblem(o.sandbox);
  const notice = o.shared
    ? {
        text: o.shared.line + (o.shared.limited ? '' : '. Its window is on their desktop; use its agents here.'),
        tone: 'accent' as const,
      }
    : problem
      ? { text: problem.text, tone: 'warn' as const }
      : undefined;
  if (o.shared?.limited) return { title: 'Sandbox', notice, sections: [] };
  const running = o.sandbox.running;
  const status: Section = {
    id: 'status',
    title: 'Status',
    facts: facts(o),
    // Only the window action that changes something: show a hidden window, hide a shown one.
    actions: [
      ...(running && !o.sandbox.account
        ? [link({ kind: 'view', view: 'accounts' }, 'Choose an account…', { verb: 'choose', importance: 4 })]
        : []),
      ...(o.leftover ? [action(cleanUpSandbox, {}, { key: 'c', verb: 'clean up', importance: 1 })] : []),
      ...(running
        ? [
            o.sandbox.headless
              ? action(showWindow, {}, { key: 'w', verb: 'show', importance: 3 })
              : action(hideWindow, {}, { key: 'h', verb: 'hide', importance: 3 }),
            action(stopSandbox, {}, { key: 'x', verb: 'stop', importance: 1 }),
          ]
        : o.lastEnd && o.lastEnd.crashed !== false
          ? [
              link({ kind: 'view', view: 'logs', params: { name: CRASH } }, 'Show crash report', {
                verb: 'show',
                importance: 2,
              }),
              action(vmDumps, { action: 'on' }, { key: 'd', verb: 'keep a VM crash dump', importance: 3 }),
            ]
          : []),
    ],
  };
  const others: Section = {
    id: 'other-sessions',
    title: 'Other sessions',
    items: o.otherSessions.map((s) => ({
      id: 'session:' + s.id,
      label: 'session ' + s.id,
      hint: s.harness + '  ' + s.cwd,
      webHint: s.harness + ' · ' + s.cwd,
    })),
  };
  return {
    title: 'Sandbox',
    notice,
    sections: [
      status,
      ...(running ? [projectsSection(o)] : []),
      ...(others.items?.length ? [others] : []),
      guardSection(o),
    ],
  };
}

export const sandboxView = defineView({
  id: 'sandbox',
  title: 'Sandbox',
  summary: 'Status, projects and controls of the running sandbox.',
  queries: { status: sandboxStatus },
  operations: [showWindow, hideWindow, stopSandbox, cleanUpSandbox, vmDumps],
  build: ({ status }) => sandboxPage(status),
});
