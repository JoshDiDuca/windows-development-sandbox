// The sandbox's open problems (run\problems.json), for the status page and doctor. The guest wrote it, so it is read
// through the schema, never through a link, and printed through safeText.
import { assertNoLinks, safeText } from '../../core/util/index.js';
import { RunDir, type Problem } from '../../shared/channel/index.js';
import { hostDataRoot } from '../storage/index.js';

export function readOpenProblems(dataPath: string): Problem[] {
  try {
    const root = hostDataRoot(dataPath);
    const run = new RunDir(root);
    assertNoLinks(root, run.problemsFile);
    return run.readProblems().map((p) => ({
      id: safeText(p.id),
      what: safeText(p.what),
      why: safeText(p.why),
      since: p.since,
    }));
  } catch {
    // A link or an unreadable folder: nothing to show, never a failed status.
    return [];
  }
}
