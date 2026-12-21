// The places the agent hooks (sandbox\csharp\AgentNotice.cs) know about: where free space is told per folder, and the
// roots Claude's Write/Edit tools may write in. Written at boot, before the managed settings, to
// <ProgramData>\AgentSandboxDaemon\hygiene\locations.json; AgentNotice only reads it. Design:
// docs/design/agent-hygiene-2026-12.md (H3).
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { hygieneDir } from '../../shared/hygiene/status.js';
import { writeFileAtomic } from '../../shared/io/json.js';
import { sandboxFolder } from '../../shared/paths/index.js';
import { hygieneStateDir } from './service.js';
import { dataDir, localDir } from '../runtime/paths.js';
import { session, workspace } from '../runtime/session.js';

/** What the file holds (AgentNotice parses it by hand: keep the names). */
export const LocationsSchema = z.object({
  locations: z.array(z.object({ guest: z.string(), label: z.string() })),
  allowed: z.array(z.string()),
  denied: z.array(z.string()),
  subst: z.array(z.object({ letter: z.string(), target: z.string() })),
  workspace: z.string(),
  project: z.string(),
});

export type Locations = z.infer<typeof LocationsSchema>;

/** What the file is built from (the session and the paths of this sandbox). */
export interface LocationInputs {
  readonly workspace: string;
  readonly workspaceHost: string;
  readonly project: string;
  /** Every project root and project mapped at boot (`root` marks a root: every folder in it is a project). */
  readonly mapped: readonly { host: string; guest: string; root?: boolean }[];
  readonly subst: readonly { letter: string; target: string }[];
  readonly dataDir: string;
  readonly localDir: string;
  /** Projects registered after boot (their guest folders): the file is rewritten when they come. */
  readonly live?: readonly string[];
}

/** "PC F:" for a host path that starts with a drive letter; '' when the PC drive is unknown. */
export function pcDriveLabel(host: string | undefined): string {
  const m = /^([A-Za-z]):[\\/]/.exec(host ?? '');
  return m ? 'PC ' + m[1].toUpperCase() + ':' : '';
}

const dedupe = (items: readonly string[]): string[] =>
  items.filter((x, i) => x && items.findIndex((y) => y.toLowerCase() === x.toLowerCase()) === i);

/** Pure: the file's content. */
export function buildLocations(i: LocationInputs): Locations {
  const letters = new Set(i.subst.map((s) => s.letter.toUpperCase()));
  const roots = i.mapped.filter((m) => m.root);
  const places = [
    { guest: 'C:\\', label: "this sandbox's own disk, wiped on close" },
    ...(roots.length ? roots : i.mapped.slice(0, 1)).map((m) => ({ guest: m.guest, label: pcDriveLabel(m.host) })),
    { guest: i.dataDir, label: '' },
  ].filter((p, n, all) => all.findIndex((q) => q.guest.toLowerCase() === p.guest.toLowerCase()) === n);
  // A host path on a subst letter is the same folder as its target (C:\Mirror\F\...): both forms are allowed.
  const hostForms = [i.workspaceHost, ...i.mapped.map((m) => m.host)].filter((h) =>
    letters.has(h.slice(0, 1).toUpperCase()),
  );
  const allowed = dedupe([
    i.workspace,
    sandboxFolder(i.workspace),
    ...i.mapped.map((m) => m.guest),
    ...(i.live ?? []),
    ...hostForms,
    'C:\\Workspace',
    // The build disk's mount (a separate disk bound into project folders): a compiler error path may point into it.
    'C:\\BuildDisk',
    i.dataDir,
    path.win32.join(i.localDir, 'work'),
    path.win32.join(i.localDir, 'cargo-target'),
    path.win32.join(i.localDir, 'msbuild'),
  ]);
  return {
    locations: places,
    allowed,
    denied: [path.win32.join(i.dataDir, 'secrets')],
    subst: i.subst.map((s) => ({ letter: s.letter.toUpperCase(), target: s.target })),
    workspace: i.workspace,
    project: i.project,
  };
}

/** The locations of this sandbox's session. */
export function currentLocations(live: readonly string[] = []): Locations {
  return buildLocations({
    live,
    workspace,
    workspaceHost: session.workspaceHost,
    project: session.project || path.basename(workspace),
    mapped: session.mappedProjects ?? [],
    subst: session.substDrives ?? [],
    dataDir,
    localDir,
  });
}

/** Writes the file for this sandbox's session; the path of the file. */
export function writeLocations(live: readonly string[] = []): string {
  const file = locationsFile();
  writeFileAtomic(file, JSON.stringify(currentLocations(live), null, 2) + '\n');
  return file;
}

/** The flag the watch keeps while an agent has something to be told (the post-tool hook command checks it). */
export function noticeDueFile(): string {
  return path.join(hygieneDir(hygieneStateDir()), 'notice.due');
}

function locationsFile(): string {
  return path.join(hygieneDir(hygieneStateDir()), 'locations.json');
}

/**
 * A project registered while the sandbox runs: adds its folder to the places the file fence allows. Only when the boot
 * wrote the file (it did not on a test or without the hooks), so nothing is created here. AgentNotice reads the file
 * on every call, so the change counts at once.
 */
export function refreshLocations(live: readonly string[]): void {
  if (fs.existsSync(locationsFile())) writeLocations(live);
}
