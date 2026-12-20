// Runs the guest's claude-mem save and restore (and the SQLite snapshot) in its own process against temp folders, for
// sync.test.ts. The guest modules read session.json and the environment (AGENT_*) on import, so a test cannot import
// them. argv[2] is a JSON list of steps; the last output line is a JSON list of results.
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

interface Step {
  readonly op: string;
  readonly [key: string]: unknown;
}

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const load = (file: string): Promise<any> => import(pathToFileURL(path.join(here, '..', '..', 'guest', file)).href); // eslint-disable-line @typescript-eslint/no-explicit-any

async function main(): Promise<void> {
  const sqlite = await import('node:sqlite').catch(() => null);
  const steps = JSON.parse(process.argv[2] ?? '[]') as Step[];
  const results: unknown[] = [];
  if (!sqlite || typeof sqlite.backup !== 'function') {
    console.log(JSON.stringify([null, { unavailable: true }]));
    return;
  }
  const mem = await load('setup/claude-mem.js');
  const snapshot = await load('setup/sqlite-snapshot.js');
  for (const step of steps) {
    try {
      if (step.op === 'paths') {
        mem.claudeMemPaths.store = step.store;
        mem.claudeMemPaths.local = step.local;
        results.push(null);
      } else if (step.op === 'sql') {
        fs.mkdirSync(path.dirname(String(step.file)), { recursive: true });
        const db = new sqlite.DatabaseSync(String(step.file));
        db.exec(String(step.sql));
        db.close();
        results.push(null);
      } else if (step.op === 'count') {
        const db = new sqlite.DatabaseSync(String(step.file), { readOnly: true });
        const row = db.prepare('SELECT count(*) AS n FROM t').get() as { n: number };
        db.close();
        results.push(row.n);
      } else if (step.op === 'restore') {
        await mem.restoreClaudeMem();
        results.push('ok');
      } else if (step.op === 'flush') {
        await mem.flushClaudeMem();
        results.push('ok');
      } else if (step.op === 'save') {
        mem.saveClaudeMem();
        results.push('ok');
      } else if (step.op === 'snapshot') {
        const started = Date.now();
        let writes = 0;
        let writer: NodeJS.Timeout | undefined;
        if (step.writes) {
          const db = new sqlite.DatabaseSync(String(step.source));
          writer = setInterval(() => {
            db.exec("INSERT INTO t(v) VALUES ('w')");
            writes++;
          }, 1);
        }
        try {
          await snapshot.snapshotDatabase(String(step.source), String(step.target), step.limitMs);
          results.push({ ms: Date.now() - started, writes });
        } catch (e) {
          results.push({ error: e instanceof Error ? e.message : String(e), ms: Date.now() - started });
        } finally {
          if (writer) clearInterval(writer);
        }
      }
    } catch (e) {
      results.push({ error: e instanceof Error ? e.message : String(e) });
    }
  }
  console.log(JSON.stringify(results));
  process.exit(0);
}

void main();
