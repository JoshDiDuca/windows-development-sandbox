// storage.buildDisk: build outputs on a disk image the sandbox mounts as a local drive. Yours only: a project's
// .sandbox-config.json cannot set it (LocalOverridesSchema has no storage). The PC never opens the image.
import { z } from 'zod';

/** Folders of a project that can never be kept on the build disk (checked in the schema and again in the sandbox). */
export const BUILD_DISK_FORBIDDEN_FOLDERS = ['.git', 'Source', 'Content', 'Config'] as const;

const FOLDER_PATTERN = /^[A-Za-z0-9._-]+(\\[A-Za-z0-9._-]+){0,3}$/;

/** Why a relative folder name cannot go on the build disk (null: it can). Short, plain English. */
export function buildDiskFolderProblem(rel: string): string | null {
  if (!FOLDER_PATTERN.test(rel))
    return 'use up to four names of letters, numbers, . _ - separated by \\ (no drive, no spaces)';
  const parts = rel.split('\\');
  if (parts.some((p) => p === '.' || p === '..' || /\.$/.test(p))) return 'no "." or ".." parts and no trailing dots';
  const lower = parts.map((p) => p.toLowerCase());
  if (lower.includes('.git')) return 'a .git folder can never be kept on the build disk';
  if (BUILD_DISK_FORBIDDEN_FOLDERS.some((f) => f.toLowerCase() === lower[0]))
    return parts[0] + ' holds your own files and can never be kept on the build disk';
  return null;
}

export const BuildDiskFolderSchema = z.string().superRefine((rel, ctx) => {
  const problem = buildDiskFolderProblem(rel);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

export const BuildDiskSchema = z.strictObject({
  enabled: z
    .boolean()
    .describe(
      'Keep build outputs (Unreal Intermediate and Binaries, Rust targets) on a disk image the sandbox mounts as a local drive, instead of writing them through the shared project folder. Faster, and it survives the sandbox. The outputs are then not in the project folder on this PC (see copyBinaries). Yours only: a project file (.sandbox-config.json) cannot set it.',
    ),
  maxGb: z
    .number()
    .int()
    .min(16)
    .max(2048)
    .describe(
      'Size of the build disk in GB. The file on this PC grows up to this as it fills. A new size needs the build disk to be reset first.',
    ),
  minFreeGb: z
    .number()
    .int()
    .min(5)
    .max(500)
    .describe("The build disk is not made or used when this PC's drive has less free space than this many GB."),
  folders: z
    .array(BuildDiskFolderSchema)
    .max(64)
    .describe(
      'Extra folder names (relative, in the project root) to keep on the build disk, for example "node_modules" or "obj". Each is used in every project where it exists.',
    ),
  copyBinaries: z
    .boolean()
    .describe(
      'After a build in the sandbox, copy the Unreal Binaries folder back into the project folder so the editor on this PC finds them. Only used when the build disk is on.',
    ),
});
export type BuildDiskConfig = z.output<typeof BuildDiskSchema>;
