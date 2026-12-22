// The run folder (<data>\run on the host, C:\AgentData\run in the sandbox) is the host <-> sandbox channel. No
// network needed: boot status, requests (host -> guest) and responses/status (guest -> host) are small JSON files,
// written atomically and parsed with the channel schemas on read. Anything that does not parse is ignored.
import fs from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import {
  GuestRequestSchema,
  GuestResponseSchema,
  HeartbeatSchema,
  IdSchema,
  RecorderEndpointSchema,
  PressureStatusSchema,
  ProjectStatusSchema,
  BuildDiskStatusSchema,
  SandboxStatusSchema,
  SessionStatusSchema,
  VpnStatusSchema,
} from './schema.js';
import type {
  BuildDiskStatus,
  GuestRequest,
  GuestResponse,
  Heartbeat,
  PressureStatus,
  ProjectStatus,
  RecorderEndpoint,
  SandboxStatus,
  SessionStatus,
  VpnStatus,
} from './schema.js';
import { readGuestValid, readGuestValidAsync } from '../io/index.js';

/** Most message files one scan looks at: the sandbox can fill a folder, the host reads a bounded number. */
const MAX_SCAN_FILES = 512;

/** Ids become file names, so only a strict alphabet is allowed (no separators, no dots). */
export function safeId(id: string): string {
  return IdSchema.parse(id);
}

export function now(): string {
  return new Date().toISOString();
}

/** Message files in a folder (strict names only), validated; invalid ones are reported separately for deletion. */
const scan = <S extends z.ZodType>(schema: S, dir: string): { valid: z.output<S>[]; invalid: string[] } => {
  if (!fs.existsSync(dir)) return { valid: [], invalid: [] };
  const valid: z.output<S>[] = [];
  const invalid: string[] = [];
  for (const name of fs.readdirSync(dir).slice(0, MAX_SCAN_FILES)) {
    if (name.endsWith('.tmp')) continue;
    const message = /^[A-Za-z0-9_-]{1,64}\.json$/.test(name) ? readGuestValid(schema, path.join(dir, name)) : null;
    if (message) valid.push(message);
    else invalid.push(path.join(dir, name));
  }
  return { valid, invalid };
};

/** `scan` without blocking: the same files and the same split. */
const scanAsync = async <S extends z.ZodType>(
  schema: S,
  dir: string,
): Promise<{ valid: z.output<S>[]; invalid: string[] }> => {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return { valid: [], invalid: [] };
  }
  const valid: z.output<S>[] = [];
  const invalid: string[] = [];
  for (const name of names.slice(0, MAX_SCAN_FILES)) {
    if (name.endsWith('.tmp')) continue;
    const message = /^[A-Za-z0-9_-]{1,64}\.json$/.test(name)
      ? await readGuestValidAsync(schema, path.join(dir, name))
      : null;
    if (message) valid.push(message);
    else invalid.push(path.join(dir, name));
  }
  return { valid, invalid };
};

/** The run folder of one data folder: where each message lives, and reading them validated. */
export class RunDir {
  readonly root: string;
  readonly sandboxFile: string;
  readonly vpnFile: string;
  /** How the build disk is doing (build-disk.json). */
  readonly buildDiskFile: string;
  /** What the memory governor in the sandbox is doing (pressure.json). */
  readonly pressureFile: string;
  /** The line the memory governor wants shown in the agents' terminals (ptyhost prints it when the file changes). */
  readonly noticeFile: string;
  /** The daemon's heartbeat every 10 seconds (heartbeat.json): what the sandbox did last. */
  readonly heartbeatFile: string;
  /** What the sandbox's programs may really use (budget.json): processors, memory, build jobs, link slots. */
  readonly budgetFile: string;
  /** When the boot last checked each agent for updates (agent-checked.json): the first session does not check again. */
  readonly agentCheckedFile: string;
  readonly requestsDir: string;
  readonly responsesDir: string;
  readonly sessionsDir: string;
  readonly projectsDir: string;
  /** audit.processes: programs the sandbox started, in small .jsonl files the host takes in and deletes. */
  readonly auditDir: string;
  /**
   * Each running session's process tree, recorded by its ptyhost (guest only: the daemon ends what a ptyhost that was
   * itself ended left running).
   */
  readonly treesDir: string;
  /** The flight recorder's port and token (RecorderEndpointSchema). */
  readonly recorderFile: string;
  /** One-shot secrets the host hands over (see secrets.ts). Next to run, not in it: shared-use users can change run. */
  readonly secretsDir: string;
  /**
   * The text clipboard bridge (sandbox.clipboard "text"): next to run, not in it, so other users of a shared sandbox
   * cannot read or plant copies.
   */
  readonly clipboardDir: string;
  /** Guest writes, host reads and deletes. */
  readonly clipboardToPcFile: string;
  /** Host writes, guest reads and deletes. */
  readonly clipboardToSandboxFile: string;
  /** Live folders (live.ts): signed host requests, and the daemon's replies. */
  readonly liveDir: string;
  readonly liveRepliesDir: string;

  constructor(dataDir: string) {
    this.root = path.join(dataDir, 'run');
    this.sandboxFile = path.join(this.root, 'sandbox.json');
    this.vpnFile = path.join(this.root, 'vpn.json');
    this.buildDiskFile = path.join(this.root, 'build-disk.json');
    this.pressureFile = path.join(this.root, 'pressure.json');
    this.noticeFile = path.join(this.root, 'terminal-notice.txt');
    this.heartbeatFile = path.join(this.root, 'heartbeat.json');
    this.budgetFile = path.join(this.root, 'budget.json');
    this.agentCheckedFile = path.join(this.root, 'agent-checked.json');
    this.requestsDir = path.join(this.root, 'requests');
    this.responsesDir = path.join(this.root, 'responses');
    this.sessionsDir = path.join(this.root, 'sessions');
    this.projectsDir = path.join(this.root, 'projects');
    this.auditDir = path.join(this.root, 'audit');
    this.treesDir = path.join(this.root, 'trees');
    this.recorderFile = path.join(this.root, 'recorder.json');
    this.secretsDir = path.join(dataDir, 'secrets');
    this.clipboardDir = path.join(dataDir, 'clipboard');
    this.clipboardToPcFile = path.join(this.clipboardDir, 'to-pc.json');
    this.clipboardToSandboxFile = path.join(this.clipboardDir, 'to-sandbox.json');
    this.liveDir = path.join(this.root, 'live');
    this.liveRepliesDir = path.join(this.root, 'live-replies');
  }

  liveFile(id: string): string {
    return path.join(this.liveDir, safeId(id) + '.json');
  }
  liveReplyFile(id: string): string {
    return path.join(this.liveRepliesDir, safeId(id) + '.json');
  }

  requestFile(id: string): string {
    return path.join(this.requestsDir, safeId(id) + '.json');
  }
  responseFile(id: string): string {
    return path.join(this.responsesDir, safeId(id) + '.json');
  }
  sessionFile(id: string): string {
    return path.join(this.sessionsDir, safeId(id) + '.json');
  }
  treeFile(id: string): string {
    return path.join(this.treesDir, safeId(id) + '.json');
  }
  projectFile(name: string): string {
    return path.join(this.projectsDir, safeId(name) + '.json');
  }

  secretFile(id: string): string {
    return path.join(this.secretsDir, safeId(id) + '.json');
  }

  readSandboxStatus(): SandboxStatus | null {
    return readGuestValid(SandboxStatusSchema, this.sandboxFile);
  }
  readSandboxStatusAsync(): Promise<SandboxStatus | null> {
    return readGuestValidAsync(SandboxStatusSchema, this.sandboxFile);
  }
  readVpnStatus(): VpnStatus | null {
    return readGuestValid(VpnStatusSchema, this.vpnFile);
  }
  readBuildDiskStatus(): BuildDiskStatus | null {
    return readGuestValid(BuildDiskStatusSchema, this.buildDiskFile);
  }
  readPressure(): PressureStatus | null {
    return readGuestValid(PressureStatusSchema, this.pressureFile);
  }
  readRecorder(): RecorderEndpoint | null {
    return readGuestValid(RecorderEndpointSchema, this.recorderFile);
  }
  readHeartbeat(): Heartbeat | null {
    return readGuestValid(HeartbeatSchema, this.heartbeatFile);
  }
  readSession(id: string): SessionStatus | null {
    return readGuestValid(SessionStatusSchema, this.sessionFile(id));
  }
  readSessionAsync(id: string): Promise<SessionStatus | null> {
    return readGuestValidAsync(SessionStatusSchema, this.sessionFile(id));
  }
  readResponse(id: string): GuestResponse | null {
    return readGuestValid(GuestResponseSchema, this.responseFile(id));
  }
  listSessions(): SessionStatus[] {
    return scan(SessionStatusSchema, this.sessionsDir).valid.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }
  readProjectStatus(name: string): ProjectStatus | null {
    return readGuestValid(ProjectStatusSchema, this.projectFile(name));
  }
  listProjectStatus(): ProjectStatus[] {
    return scan(ProjectStatusSchema, this.projectsDir).valid.slice(0, 64);
  }
  scanRequests(): { valid: GuestRequest[]; invalid: string[] } {
    return scan(GuestRequestSchema, this.requestsDir);
  }
  scanRequestsAsync(): Promise<{ valid: GuestRequest[]; invalid: string[] }> {
    return scanAsync(GuestRequestSchema, this.requestsDir);
  }
}
