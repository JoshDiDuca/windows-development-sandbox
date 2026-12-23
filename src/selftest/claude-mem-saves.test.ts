// The guest's claude-mem saves, restore and snapshots, run in a process of their own on temp folders (the driver): what
// a crash, a failed restore or a fresh database may never do to the stored copy. A process is started only where the
// guest's code runs, once for each start of the sandbox a scenario needs; the databases it finds are made here, and
// what it left is read here.
import fs from 'node:fs';
import path from 'node:path';
import type * as Sqlite from 'node:sqlite';
import type { Suite } from './support/suite.js';
import type { Harness } from './support/harness.js';
import { runNode } from './support/fixtures.js';

type Result = Record<string, unknown> | string | number | null;

/** The rows of a database, or -1 when it cannot be read. */
function rowsOf(sqlite: typeof Sqlite, file: string): number {
  try {
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      return Number(db.prepare('SELECT count(*) AS n FROM t').get()?.n);
    } finally {
      db.close();
    }
  } catch {
    return -1; // missing or damaged: the check that asked fails on it
  }
}

/** The statements that make a database with this many rows. */
const tableOf = (rows: number, bytes = 200): string =>
  'PRAGMA journal_mode=WAL; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); ' +
  'WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<' +
  rows +
  ') INSERT INTO t(v) SELECT hex(randomblob(' +
  bytes +
  ')) FROM c;';

function make(sqlite: typeof Sqlite, file: string, sql: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new sqlite.DatabaseSync(file);
  db.exec(sql);
  db.close();
}

async function run(t: Harness): Promise<void> {
  t.section('claude-mem saves in the guest');
  if (process.platform !== 'win32') {
    t.skip('the guest saves need Windows (robocopy)');
    return;
  }
  const launch = t.dir('gm-launch');
  t.write(
    path.join(launch, 'session.json'),
    JSON.stringify({ claudeProfile: { syncClaudeMem: true }, persistAgentState: true }),
  );
  const driver = path.join(t.packageRoot, 'dist', 'selftest', 'support', 'claude-mem-driver.js');
  let n = 0;
  /** A fresh set of folders per scenario. */
  const scenario = (): { store: string; local: string; run: (steps: object[]) => Promise<Result[]> } => {
    const base = t.dir('gm-' + ++n);
    const store = path.join(base, 'store');
    const local = t.dir('gm-' + n, 'local');
    return {
      store,
      local,
      run: async (steps) => {
        const r = await runNode([driver, JSON.stringify([{ op: 'paths', store, local }, ...steps])], {
          env: {
            ...process.env,
            AGENT_LAUNCH_DIR: launch,
            AGENT_DATA_DIR: path.join(base, 'data'),
            AGENT_LOCAL_DIR: path.join(base, 'nvm'),
          },
          timeoutMs: 90000,
        });
        const line = r.out.trim().split('\n').pop() ?? '';
        try {
          return (JSON.parse(line) as Result[]).slice(1);
        } catch {
          t.check(false, 'the claude-mem driver ran', r.out);
          return [];
        }
      },
    };
  };
  const sqlite = await import('node:sqlite').catch(() => null);
  if (typeof sqlite?.backup !== 'function') {
    t.skip('this Node has no SQLite online backup');
    return;
  }
  const db = (dir: string): string => path.join(dir, 'claude-mem.db');
  const rows = (dir: string): number => rowsOf(sqlite, db(dir));
  /** A database that is there before the guest runs. */
  const given = (file: string, count: number): void => make(sqlite, file, tableOf(count));
  /** A step of the guest's run that makes one: the worker's own, after the restore. */
  const worker = (dir: string, count: number): object => ({ op: 'sql', file: db(dir), sql: tableOf(count) });

  // B1: the end of a session saves at once.
  let s = scenario();
  await s.run([{ op: 'restore' }, worker(s.local, 3), { op: 'save' }, { op: 'flush' }]);
  t.check(rows(s.store) === 3, 'a session end (forced flush) puts a just-changed database into the store');

  // I1: a failed restore blocks saving over the store; a far smaller database never replaces it.
  s = scenario();
  given(db(s.store), 400);
  const before = fs.statSync(db(s.store)).size;
  const blocked = path.join(s.local, 'file');
  fs.writeFileSync(blocked, 'x');
  await s.run([
    { op: 'paths', store: s.store, local: path.join(blocked, 'sub') },
    { op: 'restore' },
    { op: 'paths', store: s.store, local: s.local },
    worker(s.local, 1),
    { op: 'flush' },
  ]);
  t.check(
    fs.statSync(db(s.store)).size === before && rows(s.store) === 400,
    'a restore that failed: a fresh local database is not saved over the stored one',
  );
  // S2: no finished restore, no save (a restore that never ran leaves no flag).
  s = scenario();
  given(db(s.store), 400);
  given(db(s.local), 1);
  await s.run([{ op: 'flush' }]);
  t.check(rows(s.store) === 400, 'a boot whose restore never ran does not save over the stored database');
  // S1: a database the worker made from scratch is refused when far smaller; the restored one may shrink on purpose.
  s = scenario();
  given(db(s.store), 400);
  await s.run([{ op: 'restore' }]);
  fs.rmSync(db(s.local), { force: true });
  fs.rmSync(db(s.local) + '-wal', { force: true });
  fs.rmSync(db(s.local) + '-shm', { force: true });
  given(db(s.local), 1);
  await s.run([{ op: 'flush' }]);
  t.check(
    rows(s.store) === 400,
    'a new local database more than 4 times smaller than the stored one is not saved over it',
  );
  s = scenario();
  given(db(s.store), 400);
  await s.run([{ op: 'restore' }]);
  const kept = db(s.local);
  await s.run([
    { op: 'sql', file: kept, sql: 'DELETE FROM t WHERE id > 5; PRAGMA wal_checkpoint(TRUNCATE); VACUUM;' },
    { op: 'flush' },
  ]);
  t.check(rows(s.store) === 5, 'the restored database shrunk in place (claude-mem cleaning up and vacuuming) is saved');

  // I2: a backup finishes while another connection writes, and a stuck one gives up.
  s = scenario();
  const big = path.join(s.local, 'big.db');
  make(sqlite, big, tableOf(60000, 250));
  const [steady, stuck, after, sameTarget] = (await s.run([
    { op: 'snapshot', source: big, target: path.join(s.local, 'a.db'), writes: true },
    { op: 'snapshot', source: big, target: path.join(s.local, 'b.db'), limitMs: 1 },
    { op: 'snapshot', source: big, target: path.join(s.local, 'c.db') },
    { op: 'snapshot', source: big, target: path.join(s.local, 'b.db') },
  ])) as { ms?: number; error?: string }[];
  t.check(
    !!steady && !steady.error && (steady.ms ?? 1e9) < 20000,
    'a backup finishes while another connection writes every ms',
    JSON.stringify(steady),
  );
  t.check(
    !!stuck?.error?.includes('did not finish'),
    'a backup past its time limit gives up with an error',
    JSON.stringify(stuck),
  );
  t.check(!!after && !after.error, 'a later backup works after one that gave up', JSON.stringify(after));
  t.check(
    !!sameTarget && !sameTarget.error && fs.existsSync(path.join(s.local, 'b.db')),
    'a backup to the same target works right after one that gave up on it',
    JSON.stringify(sameTarget),
  );

  // I3: a save cut off during the copy or between the renames loses nothing.
  s = scenario();
  given(db(s.store), 2);
  given(db(s.local), 9);
  const newer = fs.readFileSync(db(s.local));
  fs.writeFileSync(db(s.store) + '-wal', 'stale wal');
  fs.writeFileSync(db(s.store) + '.incoming', newer.subarray(0, 100));
  await s.run([{ op: 'restore' }]);
  t.check(
    rows(s.store) === 2 && !fs.existsSync(db(s.store) + '.incoming'),
    'a half copy (no size marker) is dropped and the stored database is kept',
  );
  fs.writeFileSync(db(s.store) + '-wal', 'stale wal');
  fs.writeFileSync(db(s.store) + '.incoming', newer);
  fs.writeFileSync(db(s.store) + '.incoming.size', String(newer.length));
  await s.run([{ op: 'restore' }]);
  const leftovers = ['-wal', '.incoming', '.incoming.size'].some((x) => fs.existsSync(db(s.store) + x));
  t.check(
    !leftovers && rows(s.store) === 9,
    'a finished copy that was not renamed in yet goes in at the next boot, and the stale -wal goes',
  );
  fs.renameSync(db(s.store), db(s.store) + '.previous');
  fs.writeFileSync(db(s.store) + '.incoming', newer);
  fs.writeFileSync(db(s.store) + '.incoming.size', String(newer.length));
  await s.run([{ op: 'restore' }]);
  t.check(
    rows(s.store) === 9 && !fs.existsSync(db(s.store) + '.previous'),
    'a save cut off between its two renames: the database is back',
  );
  s = scenario();
  await s.run([{ op: 'restore' }, worker(s.local, 4), { op: 'flush' }]);
  t.check(
    rows(s.store) === 4 && fs.readdirSync(s.store).every((f) => !/incoming|previous/.test(f)),
    'a finished save leaves no .incoming, size marker or .previous in the store',
  );

  // I5: a restore from a backup keeps the rest of the store, and old damaged copies are pruned.
  s = scenario();
  const backup = path.join(s.store + '.backups', String(Date.now() - 1000));
  given(db(backup), 5);
  fs.mkdirSync(path.join(s.store, 'chroma'), { recursive: true });
  fs.writeFileSync(path.join(s.store, 'chroma', 'x.bin'), 'vectors');
  fs.writeFileSync(db(s.store), Buffer.alloc(8192));
  for (const stamp of [1, 2, 3]) fs.writeFileSync(db(s.store) + '.damaged-' + stamp, 'old');
  await s.run([{ op: 'restore' }]);
  const damaged = fs.readdirSync(s.store).filter((f) => f.includes('.damaged-'));
  t.check(
    rows(s.store) === 5 &&
      fs.readFileSync(path.join(s.store, 'chroma', 'x.bin'), 'utf8') === 'vectors' &&
      damaged.length === 2 &&
      damaged.some((f) => !/damaged-\d{10,}$/.test(f)),
    'restoring a backup keeps the vector store, sets the damaged database aside and keeps only 2 damaged copies',
    damaged.join(', '),
  );
}

export const claudeMemSavesSuite: Suite = {
  name: 'claude-mem-saves',
  title: 'the guest saves and restores claude-mem without losing the stored copy',
  runsEntries: ['src/guest/setup/claude-mem.ts', 'src/guest/setup/sqlite-snapshot.ts'],
  run,
};
