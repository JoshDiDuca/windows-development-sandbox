// The host <-> sandbox channel messages, defined once with zod. Both sides parse what they read: the guest only acts on
// these request kinds, and the host treats everything the guest writes as untrusted (shapes checked, sizes capped).
import { z } from 'zod';
import { HarnessSchema, ToolchainsSchema } from '../../core/schema/index.js';

export const IdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'invalid id');
const Text = (max = 4096) => z.string().max(max);
const TimeSchema = Text(64);

export const AttachEndpointSchema = z.strictObject({
  addresses: z.array(Text(64)).max(16),
  port: z.number().int().min(1024).max(65535),
  token: Text(256),
});

/**
 * run\recorder.json: how the PC asks the sandbox's flight recorder for its record (SandboxTools, Outside.cs), or why
 * it cannot. launchId names a launch folder on the PC, so its shape is exact.
 */
export const RecorderEndpointSchema = z.object({
  launchId: z.string().regex(/^\d{1,20}-[0-9a-f]{1,16}$/),
  port: z.number().int().min(1024).max(65535).optional(),
  token: z
    .string()
    .regex(/^[A-Za-z0-9_-]{16,64}$/)
    .optional(),
  addresses: z.array(Text(64)).max(8).optional(),
  off: Text(200).optional(),
});
export type RecorderEndpoint = z.output<typeof RecorderEndpointSchema>;

/** The boot's progress in a shape the host can show: step n of m, what is being set up now, how many are done. */
export const BootProgressSchema = z.strictObject({
  step: z.number().int().min(1).max(32),
  steps: z.number().int().min(1).max(32),
  title: Text(120),
  /** Being set up now; percent while it downloads (when the size is known). */
  active: z.array(z.strictObject({ name: Text(64), percent: z.number().int().min(0).max(100).optional() })).max(8),
  done: z.number().int().min(0).max(1000),
  total: z.number().int().min(0).max(1000),
});

/** Work that goes on after the agent has started (Visual Studio installing): its name and how it is going. */
export const BackgroundWorkSchema = z.strictObject({
  name: Text(64),
  state: z.enum(['running', 'done', 'failed']),
});

/** C:\AgentData\run\sandbox.json: boot progress of the sandbox as a whole. */
export const SandboxStatusSchema = z.object({
  launchId: Text(64),
  phase: z.enum(['booting', 'provisioning', 'ready', 'failed']),
  message: Text(),
  updatedAt: TimeSchema,
  workspaceHost: Text(),
  guestWorkspace: Text(),
  headless: z.boolean(),
  /** The sandbox's IPv4 addresses (for network.forwardPorts; the host only uses ones on its Hyper-V network). */
  addresses: z.array(z.string().max(45)).max(8).optional(),
  /** A malformed progress is dropped, never the status (the phase still counts). */
  progress: BootProgressSchema.optional().catch(undefined),
  /** Installs that continue after the boot is ready; a malformed list is dropped, never the status. */
  background: z.array(BackgroundWorkSchema).max(16).optional().catch(undefined),
});

const VersionSchema = z.strictObject({ spec: Text(128), source: Text(256) });
const DatabasePlanSchema = z.strictObject({
  database: z.enum(['postgres', 'mysql', 'sqlserver', 'mongodb', 'redis', 'dynamodb']),
  reasons: z.array(Text(1024)).max(32),
  version: Text(64),
  port: z.number().int().min(1024).max(65535),
  adminPort: z.number().int().min(1024).max(65535).optional(),
});

/**
 * A project the host registered after boot (sandbox claude from another folder): everything the guest needs to
 * provision it and run its sessions with its own environment, resolved on the host exactly like a fresh launch (its
 * approved .sandbox-config.json, version files, toolchain detection, database plan). Host -> guest only.
 */
export const ProjectSpecSchema = z.strictObject({
  name: IdSchema,
  /** Inside the sandbox: C:\Projects\<name>. */
  workspace: Text(1024),
  workspaceHost: Text(1024),
  toolchains: ToolchainsSchema,
  versions: z.strictObject({ node: VersionSchema, nodeExtra: z.array(Text(128)).max(16), python: VersionSchema }),
  databases: z.array(DatabasePlanSchema).max(8),
  /** Agents this project may start that the sandbox did not boot with (its .sandbox-config.json "harness"). */
  harnesses: z.record(Text(64), HarnessSchema).refine((h) => Object.keys(h).length <= 8, 'at most 8 agents'),
  /** Its hooks were staged in C:\AgentLaunch\projects\<name>\hooks. */
  hooks: z.boolean(),
});

/** The plain shells a session can run instead of an agent; auto: PowerShell 7 when the sandbox has it, else 5.1. */
export const ShellChoiceSchema = z.enum(['auto', 'pwsh', 'powershell', 'cmd']);
export type ShellChoice = z.output<typeof ShellChoiceSchema>;

/** C:\AgentData\run\requests\<id>.json: the ONLY things the host can ask the sandbox to do. */
export const GuestRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('session'),
    id: IdSchema,
    harness: Text(64),
    args: z.array(Text()).max(256),
    cwd: Text(),
    project: ProjectSpecSchema.optional(),
    harnessSpec: HarnessSchema.optional(),
    /** A plain shell instead of an agent (harness is then "shell" and args are ignored). */
    shell: ShellChoiceSchema.optional(),
    createdAt: TimeSchema,
  }),
  /** End a running session (an agent or a shell) and everything it started. */
  z.strictObject({ kind: z.literal('close'), id: IdSchema, session: IdSchema, createdAt: TimeSchema }),
  /** Provision a registered project without starting an agent (sandbox start / exec / db from its folder). */
  z.strictObject({ kind: z.literal('project'), id: IdSchema, project: ProjectSpecSchema, createdAt: TimeSchema }),
  z.strictObject({
    kind: z.literal('exec'),
    id: IdSchema,
    command: z.array(Text()).min(1).max(256),
    cwd: Text(),
    timeoutSeconds: z.number().positive().max(86400),
    createdAt: TimeSchema,
  }),
  /** cwd: only the sessions in this folder or below (one project's); omitted = every session. */
  z.strictObject({
    kind: z.literal('restart'),
    id: IdSchema,
    harness: Text(64).nullable(),
    cwd: Text().optional(),
    createdAt: TimeSchema,
  }),
  z.strictObject({ kind: z.literal('ping'), id: IdSchema, createdAt: TimeSchema }),
  /**
   * The saved Claude logins changed: they are in this request's secrets file. Always answered: `ok: true` only when all
   * of it is in place. `active: null` in it releases the main folder: after `ok: true` no claude-<name> tab uses it.
   */
  z.strictObject({ kind: z.literal('claude-logins'), id: IdSchema, createdAt: TimeSchema }),
  /** `sandbox stop`: run git gc in the projects' repos (up to budgetMs) before the shutdown; answered when done. */
  z.strictObject({
    kind: z.literal('tidy'),
    id: IdSchema,
    budgetMs: z.number().int().min(1000).max(60000),
    createdAt: TimeSchema,
  }),
  /**
   * The PC's own memory or CPU is running low (the host watchdog): the sandbox slows its heaviest builds down for
   * `seconds` (it never stops them) so Windows does not have to close it. Repeated while the PC stays low.
   */
  z.strictObject({
    kind: z.literal('pressure'),
    id: IdSchema,
    reason: Text(300),
    seconds: z.number().int().min(10).max(300),
    /** "severe": the PC is nearly out of memory; builds go to the governor's last step at once. */
    level: z.enum(['slow', 'severe']).optional(),
    /** The disk queue the PC reported (shown in the heartbeat). */
    diskQueue: z.number().min(0).max(100000).optional(),
    createdAt: TimeSchema,
  }),
]);

/** C:\AgentData\run\pressure.json: what the memory governor in the sandbox is doing (guest-written, capped). */
export const PressureStatusSchema = z.object({
  level: z.enum(['ok', 'throttled', 'suspending']),
  /** The governor's dial, 0 (nothing wrong) to 4 (one compiler at a time). */
  step: z.number().int().min(0).max(4).optional(),
  /** Old guest versions wrote the load profile; nothing reads it. */
  profile: z.enum(['normal', 'gentle']).optional(),
  /** Share of the sandbox's RAM still free and of its commit limit in use (percent). */
  ramFreePercent: z.number().int().min(0).max(100),
  commitPercent: z.number().int().min(0).max(100),
  /** Programs running at lower priority because of it. */
  lowered: z.number().int().min(0).max(1024),
  /** Compilers waiting their turn right now (name, process id, seconds until they may go on). */
  paused: z.array(z.object({ name: Text(64), pid: z.number().int(), seconds: z.number().int().min(0).max(60) })).max(8),
  /** Build programs the memory gate holds right now (let go one at a time). */
  held: z.number().int().min(0).max(1024).optional(),
  /** The CPU share the compilers get together (percent; 100 = no cap). */
  cpuPercent: z.number().int().min(0).max(100).optional(),
  /** The PC itself asked for slowing down (its memory or CPU is low). */
  pcLow: z.boolean(),
  lastAction: Text(300),
  updatedAt: TimeSchema,
});
export type PressureStatus = z.output<typeof PressureStatusSchema>;

/**
 * C:\AgentData\run\heartbeat.json: written by the daemon every 10 seconds, so that when the whole sandbox vanishes the
 * host can say what it was doing in its last seconds (guest-written, every list and string capped).
 */
export const HeartbeatSchema = z.object({
  at: TimeSchema,
  /** Seconds since the sandbox booted. */
  uptimeS: z.number().int().min(0).max(1e9),
  ramFreePct: z.number().min(0).max(100),
  commitPct: z.number().min(0).max(100),
  /** How busy the sandbox's processors were since the last beat (absent: the first beat). */
  cpuPct: z.number().min(0).max(100).optional(),
  /** The governor's dial now, and the step this PC asked for. */
  step: z.number().int().min(0).max(4),
  hostStep: z.number().int().min(0).max(4),
  /** The biggest programs in the agents' job. */
  topProcesses: z.array(z.object({ name: Text(64), privateMb: z.number().int().min(0).max(1e7) })).max(5),
  /** The disk queue this PC last reported while asking the sandbox to slow down. */
  diskQueueReported: z.number().min(0).max(100000).optional(),
  /** Build programs the memory gate holds right now (let go one at a time). */
  held: z.number().int().min(0).max(1024).optional(),
  /** "ending": the sandbox is shutting down in order (idle shutdown, sandbox stop, Windows shutting down). */
  phase: z.enum(['ready', 'working', 'ending']),
});
export type Heartbeat = z.output<typeof HeartbeatSchema>;

/** Background work of the sandbox that keeps failing (guest-written, capped). */
export const ProblemSchema = z.object({
  /** One per kind of work ("claude-mem"), so a repeat updates the same problem. */
  id: Text(64),
  what: Text(120),
  /** The last attempt's error. */
  why: Text(400),
  since: TimeSchema,
});
export type Problem = z.output<typeof ProblemSchema>;

/** C:\AgentData\run\problems.json: what is open now (empty: all is well). */
export const ProblemsSchema = z.array(ProblemSchema).max(16);

/** C:\AgentData\run\responses\<id>.json: the guest's reply. */
export const GuestResponseSchema = z.object({
  id: IdSchema,
  ok: z.boolean(),
  message: Text(65536),
  exitCode: z.number().int().optional(),
  stdout: Text(4 * 1024 * 1024).optional(),
  stderr: Text(4 * 1024 * 1024).optional(),
  finishedAt: TimeSchema,
});

/** C:\AgentData\run\sessions\<id>.json: one agent session (its own pseudo console and terminal tab). */
export const SessionStatusSchema = z.object({
  id: IdSchema,
  launchId: Text(64),
  harness: Text(64),
  /** A plain shell (harness is then the shell: pwsh, powershell or cmd); absent: an agent. */
  kind: z.enum(['agent', 'shell']).optional(),
  cwd: Text(),
  /** The project it runs in: its hub name, or the launch folder's for the first project. */
  project: Text(64).optional(),
  phase: z.enum(['starting', 'running', 'exited', 'failed']),
  message: Text(),
  updatedAt: TimeSchema,
  startedAt: TimeSchema,
  /** The agent's own conversation this session is in (Claude: the file name of its .jsonl), once known. */
  conversation: Text(128).optional(),
  exitCode: z.number().int().optional(),
  attach: AttachEndpointSchema.optional(),
});

/**
 * C:\AgentData\run\projects\<name>.json: how far a project's provisioning is (guest-written, so validated and capped).
 */
export const ProjectStatusSchema = z.object({
  name: IdSchema,
  workspace: Text(1024),
  phase: z.enum(['provisioning', 'ready', 'failed']),
  message: Text(),
  updatedAt: TimeSchema,
  databases: z.array(z.object({ database: Text(32), port: z.number().int() })).max(16),
  summary: z.array(Text(512)).max(64),
});

/** The guest writes run/vpn.json: whether the VPN tunnel is up (validated and capped on the host). */
export const VpnStatusSchema = z.object({
  state: z.enum(['off', 'starting', 'up', 'failed']),
  message: Text(2000),
  /** Why it failed, when it did: `auth` (login refused), `unreachable`, `driver`, `timeout` or `other`. */
  code: z.enum(['auth', 'unreachable', 'driver', 'timeout', 'other']).optional(),
  killSwitch: z.boolean(),
  /** A direct connection was tried after the kill switch was applied: false = it still got out. */
  killSwitchHeld: z.boolean().optional(),
  /** The server's name, e.g. uk2201.nordvpn.com. */
  server: Text(128).optional(),
  /** What the sandbox's traffic looks like from outside, once the tunnel is up. */
  publicIp: Text(64).optional(),
  updatedAt: TimeSchema,
});

/** The guest writes run/build-disk.json: how the build disk is doing (validated and capped on the host). */
export const BuildDiskStatusSchema = z.object({
  state: z.enum(['ready', 'preparing', 'off', 'failed']),
  message: Text(200),
  sizeGb: z.number().min(0).max(1e6),
  usedGb: z.number().min(0).max(1e6),
  /** How many folders are redirected onto the disk. */
  bound: z.number().int().min(0).max(100000),
  /** The launch that wrote this: another launch's word is never shown. */
  launchId: Text(64).optional(),
  /** This PC's drive is nearly full: the sandbox stopped growing the disk. */
  paused: z.boolean().optional(),
});

export type BuildDiskStatus = z.output<typeof BuildDiskStatusSchema>;
export type VpnStatus = z.output<typeof VpnStatusSchema>;
export type ProjectSpec = z.output<typeof ProjectSpecSchema>;
export type ProjectStatus = z.output<typeof ProjectStatusSchema>;
export type AttachEndpoint = z.output<typeof AttachEndpointSchema>;
export type SandboxStatus = z.output<typeof SandboxStatusSchema>;
export type BootProgress = z.output<typeof BootProgressSchema>;
export type BackgroundWork = z.output<typeof BackgroundWorkSchema>;
export type GuestRequest = z.output<typeof GuestRequestSchema>;
export type GuestResponse = z.output<typeof GuestResponseSchema>;
export type SessionStatus = z.output<typeof SessionStatusSchema>;
