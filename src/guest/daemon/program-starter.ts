// From here on the daemon's programs that run to their end (execResultAsync, spawnAsync) start on a thread of their own.
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { ProgramStarter, useProgramStarter } from '../../shared/download/program-starter.js';
import { launchDir } from '../runtime/paths.js';
import { warn } from '../runtime/log.js';

export function startProgramStarter(): void {
  const entry = path.join(launchDir, 'runtime', 'starter.js');
  useProgramStarter(new ProgramStarter(() => new Worker(entry), warn));
}
