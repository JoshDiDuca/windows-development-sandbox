// The places the agent hooks (sandbox\csharp\AgentNotice.cs) know about: where free space is told per folder, and the
// roots Claude's Write/Edit tools may write in. Written at boot, before the managed settings, to
// <ProgramData>\AgentSandboxDaemon\hygiene\locations.json; AgentNotice only reads it. Design:
// docs/design/agent-hygiene-2026-12.md (H3).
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
    ...hostForms,
    'C:\\Workspace',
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
export function currentLocations(): Locations {
  return buildLocations({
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
export function writeLocations(): string {
  const file = path.join(hygieneDir(hygieneStateDir()), 'locations.json');
  writeFileAtomic(file, JSON.stringify(currentLocations(), null, 2) + '\n');
  return file;
}
