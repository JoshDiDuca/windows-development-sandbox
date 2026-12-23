// The daemon's problem list (problem-tracker.ts), published where the PC reads it.
import { now } from '../../shared/channel/run-dir.js';
import { CoalescingWriter } from '../../shared/io/coalescing-writer.js';
import { errMsg } from '../../core/util/errors.js';
import { ProblemTracker } from './problem-tracker.js';
import { run } from './paths.js';
import { warn } from './log.js';

const writer = new CoalescingWriter((_file, e) => warn('open problems: ' + errMsg(e)));

export const problems = new ProblemTracker({
  publish: (list) => void writer.writeJson(run.problemsFile, list),
  say: warn,
  now,
});
