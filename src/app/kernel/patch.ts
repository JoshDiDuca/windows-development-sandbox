// A one-hunk patch for `git apply --cached [--reverse]`, built from a parsed diff. Pure.
import type { DiffFile, DiffHunk } from './code.js';

/** The hunk as a patch that applies to the index (recounted by git, so the numbers need only be close). */
export function patchForHunk(file: DiffFile, hunk: DiffHunk): string {
  const oldPath = file.oldPath ?? file.path;
  const out: string[] = ['diff --git a/' + oldPath + ' b/' + file.path];
  if (file.status === 'added') out.push('new file mode 100644');
  if (file.status === 'deleted') out.push('deleted file mode 100644');
  out.push(file.status === 'added' ? '--- /dev/null' : '--- a/' + oldPath);
  out.push(file.status === 'deleted' ? '+++ /dev/null' : '+++ b/' + file.path);
  out.push('@@ -' + hunk.oldStart + ',' + hunk.oldLines + ' +' + hunk.newStart + ',' + hunk.newLines + ' @@');
  for (const line of hunk.lines) {
    out.push((line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ') + line.text);
    if (line.noEol) out.push('\\ No newline at end of file');
  }
  return out.join('\n') + '\n';
}
