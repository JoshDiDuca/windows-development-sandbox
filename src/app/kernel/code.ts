// The shapes of code a surface may draw: a parsed diff and a file's lines (with blame). Pure zod, bounded: every string
// and list has a limit, because everything here came from a repo the sandbox can write.
import { z } from 'zod';

export const MAX_LINE_CHARS = 1000;
export const MAX_DIFF_LINES = 5000;
export const MAX_CODE_LINES = 20000;

export const DiffLineSchema = z.object({
  kind: z.enum(['context', 'add', 'del']),
  text: z.string().max(MAX_LINE_CHARS),
  oldNo: z.number().int().min(0).max(1e9).optional().describe('Line number in the old file'),
  newNo: z.number().int().min(0).max(1e9).optional().describe('Line number in the new file'),
  noEol: z.boolean().optional().describe('The file has no newline at its end here'),
});
export type DiffLine = z.output<typeof DiffLineSchema>;

export const DiffHunkSchema = z.object({
  oldStart: z.number().int().min(0).max(1e9),
  oldLines: z.number().int().min(0).max(1e9),
  newStart: z.number().int().min(0).max(1e9),
  newLines: z.number().int().min(0).max(1e9),
  header: z.string().max(MAX_LINE_CHARS).describe('The "@@ -1,3 +1,4 @@ section" line'),
  lines: z.array(DiffLineSchema).max(MAX_DIFF_LINES),
});
export type DiffHunk = z.output<typeof DiffHunkSchema>;

export const DiffFileSchema = z.object({
  path: z.string().max(1024),
  oldPath: z.string().max(1024).optional().describe('Where it was before (a rename)'),
  status: z.enum(['added', 'modified', 'deleted', 'renamed', 'typechange']),
  binary: z.boolean().describe('Not shown: it is not text'),
  additions: z.number().int().min(0).max(1e9),
  deletions: z.number().int().min(0).max(1e9),
  hunks: z.array(DiffHunkSchema).max(MAX_DIFF_LINES),
  truncated: z.boolean().describe('More lines than are shown'),
});
export type DiffFile = z.output<typeof DiffFileSchema>;

export const BlameLineSchema = z.object({
  oid: z.string().max(64),
  author: z.string().max(200),
  when: z.number().int().min(0).describe('Unix seconds'),
  subject: z.string().max(MAX_LINE_CHARS),
});
export type BlameLine = z.output<typeof BlameLineSchema>;

export const CodeBlockSchema = z.object({
  path: z.string().max(1024),
  at: z.string().max(64).describe('A commit id, HEAD or worktree'),
  binary: z.boolean().describe('Not shown: it is not text'),
  lines: z.array(z.string().max(MAX_LINE_CHARS)).max(MAX_CODE_LINES),
  truncated: z.boolean().describe('More lines than are shown'),
  blame: z.array(BlameLineSchema).max(MAX_CODE_LINES).optional().describe('Who last changed each line'),
});
export type CodeBlock = z.output<typeof CodeBlockSchema>;
