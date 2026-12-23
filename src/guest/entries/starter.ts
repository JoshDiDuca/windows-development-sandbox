// The daemon's program starter: a worker thread that runs the programs the daemon asks for (shared/download/program).
import { parentPort } from 'node:worker_threads';
import { servePrograms } from '../../shared/download/program.js';

if (parentPort) servePrograms(parentPort);
