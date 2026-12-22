// Runs the lanes: each lane is one child process (`self-test --serial a,b,c`) that prints markers around its suites.
// The parent cuts the output back into suites, prints one line per finished suite, and the full output of failed ones.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { SYSTEM } from '../../shared/system.js';
import type { Suite } from '../support/suite.js';
import { LaneJobs, type Command } from './lane-job.js';
import { planLanes, type Lane, type LanePlan } from './lanes.js';
import { parseLaneJobLine, parseMarkers } from './markers.js';

export interface Outcome {
  readonly name: string;
  readonly checks: number;
  readonly failed: number;
  readonly seconds: number;
  readonly note: string | null;
  /** Everything the suite printed. */
  readonly output: readonly string[];
  /** Failed once in its lane and passed alone. */
  readonly flaky?: boolean;
  /** What a flaky suite printed when it failed; `output` is the passing re-run. */
  readonly firstAttempt?: readonly string[];
}

export interface LaneTime {
  readonly label: string;
  readonly seconds: number;
}

export interface SummaryRow {
  readonly name: string;
  readonly checks: number;
  readonly failed: number;
  readonly seconds: number;
  readonly note?: string | null;
}

const GRACE_MS = 60000;
const LAST_LINES = 40;
/** The lane helper's exit code when it could not start the program. */
const HELPER_FAILED = 125;

/** The `-- summary` block, as it has always looked. */
export function printSummaryRows(rows: readonly SummaryRow[]): void {
  const width = Math.max(...rows.map((r) => r.name.length));
  console.log('\n\x1b[36m-- summary\x1b[0m');
  for (const r of rows) {
    const state = r.note ?? (r.failed ? r.failed + ' FAILED' : 'ok');
    console.log(
      '  ' +
        r.name.padEnd(width) +
        '  ' +
        String(r.checks).padStart(4) +
        ' checks  ' +
        r.seconds.toFixed(1).padStart(6) +
        ' s  ' +
        state,
    );
  }
  const total = rows.reduce((sum, r) => sum + r.checks, 0);
  console.log(
    '  ' +
      'total'.padEnd(width) +
      '  ' +
      String(total).padStart(4) +
      ' checks  ' +
      rows
        .reduce((sum, r) => sum + r.seconds, 0)
        .toFixed(1)
        .padStart(6) +
      ' s',
  );
}

const failedOutcome = (name: string, why: string, output: readonly string[], seconds = 0): Outcome => ({
  name,
  checks: 0,
  failed: 1,
  seconds,
  note: null,
  output: [...output, '\x1b[31mFAIL\x1b[0m  ' + why],
});

/**
 * One lane: starts the child, reads its markers, and returns an outcome for every suite it was given. A child that
 * exits non-zero after all its suites passed (a crash or stray timer after the last marker) adds one failed outcome
 * named after the lane, so the run cannot print ALL TESTS PASSED.
 *
 * With `jobs` the child runs inside the lane helper. A helper that could not start it ran nothing, so the lane is then
 * started once more, directly.
 */
export function runChild(
  label: string,
  names: readonly string[],
  suites: ReadonlyMap<string, Suite>,
  onDone: (o: Outcome) => void,
  /** The process to run: the lane child by default (a test passes a fake one). */
  command: Command = {
    file: process.execPath,
    args: [process.argv[1], 'self-test', '--serial', names.join(',')],
  },
  jobs?: LaneJobs,
): Promise<Outcome[]> {
  const run = jobs?.wrap(command) ?? command;
  const wrapped = run !== command;
  const direct = (why: string): Promise<Outcome[]> => {
    jobs?.unavailable(why);
    return runChild(label, names, suites, onDone, command);
  };
  const deadlineMs = names.reduce((sum, n) => sum + (suites.get(n)?.timeoutMs ?? 120000), GRACE_MS);
  return new Promise<Outcome[]>((resolve) => {
    const outcomes: Outcome[] = [];
    const finished = new Set<string>();
    let current: { name: string; lines: string[]; started: number } | null = null;
    const stray: string[] = [];
    const record = (o: Outcome): void => {
      finished.add(o.name);
      outcomes.push(o);
      onDone(o);
    };
    const onLine = (line: string): void => {
      const marker = parseMarkers(line);
      if (marker?.kind === 'suite') {
        current = { name: marker.name, lines: [], started: Date.now() };
      } else if (marker?.kind === 'done') {
        if (current && current.name === marker.name) {
          record({
            name: marker.name,
            checks: marker.checks,
            failed: marker.failed,
            seconds: marker.seconds,
            note: marker.note,
            output: current.lines,
          });
          current = null;
        }
      } else if (current) {
        current.lines.push(line.replace(/\r$/, ''));
      } else {
        stray.push(line.replace(/\r$/, ''));
        if (stray.length > LAST_LINES) stray.shift();
      }
    };
    const pending = { out: '', err: '' };
    let helperFailed: string | null = null;
    /** The helper's own lines are not the lane's output. */
    const take = (which: 'out' | 'err', line: string): void => {
      const own = wrapped && which === 'err' ? parseLaneJobLine(line) : null;
      if (!own) return onLine(line);
      if (own.before) onLine(own.before);
      if (own.kind === 'left') jobs?.left(label, own.image);
      else helperFailed = own.reason;
    };
    const feed = (which: 'out' | 'err', chunk: string): void => {
      const parts = (pending[which] + chunk).split('\n');
      pending[which] = parts.pop() ?? '';
      for (const p of parts) take(which, p);
    };
    const start = () =>
      spawn(run.file, [...run.args], {
        env: { ...process.env, AGENT_SANDBOX_TEST_LANE: '1' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    let child: ReturnType<typeof start>;
    try {
      child = start();
    } catch (e) {
      // Windows refuses some files at once (a damaged or blocked helper) instead of through the 'error' event.
      const why = e instanceof Error ? e.message : String(e);
      if (wrapped) resolve(direct('the job helper could not start: ' + why));
      else {
        for (const n of names) record(failedOutcome(n, 'the lane could not start: ' + why, []));
        resolve(outcomes);
      }
      return;
    }
    let killedBy = '';
    const timer = setTimeout(() => {
      killedBy = 'the lane did not finish within ' + Math.round(deadlineMs / 1000) + ' s and was stopped';
      // Ending the helper closes the lane's job, which ends exactly what the lane started. Without the helper there is
      // only the process tree.
      if (wrapped) child.kill();
      else if (child.pid) spawn(SYSTEM.taskkill(), ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true });
      else child.kill();
    }, deadlineMs);
    child.stdout.setEncoding('utf8').on('data', (d: string) => feed('out', d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => feed('err', d));
    let ended = false;
    const end = (status: number | null, error?: string): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      if (pending.out) take('out', pending.out);
      if (pending.err) take('err', pending.err);
      // Nothing ran: the helper itself did not start, or said it could not start the lane.
      if (wrapped && !killedBy && finished.size === 0 && !current) {
        const why = error ?? (status === HELPER_FAILED ? helperFailed : null);
        if (why !== null) {
          resolve(direct('the job helper failed: ' + why));
          return;
        }
      }
      const why =
        error ?? (killedBy || 'its lane process exited' + (status === null ? '' : ' (exit code ' + status + ')'));
      if (current) {
        const open = current as { name: string; lines: string[]; started: number };
        record(
          failedOutcome(
            open.name,
            why + ' while the suite was running',
            open.lines.slice(-LAST_LINES),
            (Date.now() - open.started) / 1000,
          ),
        );
      }
      for (const n of names)
        if (!finished.has(n)) record(failedOutcome(n, 'its lane stopped before it ran (' + why + ')', stray));
      if (!error && !killedBy && status !== null && status !== 0 && outcomes.every((o) => o.failed === 0))
        record(failedOutcome(label, 'its lane process exited with code ' + status + ' after its suites', stray));
      resolve(outcomes);
    };
    child.on('error', (e) => end(null, 'the lane could not start: ' + e.message));
    child.on('close', (code) => end(code));
  });
}

export interface RunOptions {
  /** Called as each suite finishes, in finishing order. */
  readonly onDone: (o: Outcome) => void;
  /** Runs each lane inside the lane helper. */
  readonly jobs?: LaneJobs;
}

/** Runs the plan; returns every outcome (flaky live and timing suites already re-run once) and the lane times. */
export async function runLanes(
  plan: LanePlan,
  suites: readonly Suite[],
  options: RunOptions,
): Promise<{ outcomes: Outcome[]; lanes: LaneTime[]; wallSeconds: number }> {
  const byName = new Map(suites.map((s) => [s.name, s]));
  const lanes: LaneTime[] = [];
  const started = Date.now();
  const go = async (lane: Lane, label: string): Promise<Outcome[]> => {
    const t0 = Date.now();
    const outs = await runChild(label, lane.suites, byName, options.onDone, undefined, options.jobs);
    lanes.push({ label, seconds: (Date.now() - t0) / 1000 });
    return outs;
  };
  const pool = plan.pool.map((l, i) => () => go(l, 'pool ' + (i + 1)));
  const rest: Array<() => Promise<Outcome[]>> = [];
  if (plan.timing) rest.push(() => go(plan.timing as Lane, 'timing'));
  if (plan.live) rest.push(() => go(plan.live as Lane, 'live'));
  let outcomes: Outcome[];
  if (plan.alongside) {
    outcomes = (await Promise.all([...pool, ...rest].map((f) => f()))).flat();
  } else {
    outcomes = (await Promise.all(pool.map((f) => f()))).flat();
    for (const f of rest) outcomes.push(...(await f()));
  }
  // A live or timing suite that failed gets one more try, alone in a fresh process. Pool suites are not retried.
  const retried: Outcome[] = [];
  for (const o of outcomes) {
    const suite = byName.get(o.name);
    if (o.failed === 0 || !suite || !(suite.live || suite.lane)) {
      retried.push(o);
      continue;
    }
    const label = 're-run of ' + o.name;
    const again = (await runChild(label, [o.name], byName, () => undefined, undefined, options.jobs))[0];
    retried.push(again.failed === 0 ? { ...again, flaky: true, firstAttempt: o.output } : o);
  }
  return { outcomes: retried, lanes, wallSeconds: (Date.now() - started) / 1000 };
}

const TimingsSchema = z.record(z.string(), z.number());

const timingsFile = (): string => path.join(os.tmpdir(), 'agent-sandbox-test-cache', 'timings.json');

/** Seconds of the last runs; {} when there are none or the file is broken. */
export function readTimings(): Record<string, number> {
  try {
    const parsed = TimingsSchema.safeParse(JSON.parse(fs.readFileSync(timingsFile(), 'utf8')));
    return parsed.success ? parsed.data : {};
  } catch {
    return {}; // no file yet, or unreadable: the planner falls back to its built-in weights
  }
}

export function writeTimings(outcomes: readonly Outcome[]): void {
  try {
    const next = readTimings();
    // A suite that failed (a crash at 0 s) would be planned as the lightest one next time.
    for (const o of outcomes) if (!o.note && o.failed === 0) next[o.name] = Math.round(o.seconds * 10) / 10;
    fs.mkdirSync(path.dirname(timingsFile()), { recursive: true });
    fs.writeFileSync(timingsFile(), JSON.stringify(next, null, 1));
  } catch {
    // timings only speed up the next plan; a full disk must not fail a test run
  }
}

const stateText = (o: Outcome): string => (o.failed ? 'FAIL' : o.note ? o.note : 'ok');

/** The log of a run: every suite's output, and for a flaky one what it printed when it failed. */
export function logLines(outcomes: readonly Outcome[]): string[] {
  return outcomes.flatMap((o) => {
    const last = ['==== ' + o.name + ' (' + stateText(o) + ') ====', ...o.output];
    if (!o.firstAttempt) return last;
    return ['==== ' + o.name + ' (FIRST ATTEMPT, FAILED; passed on re-run) ====', ...o.firstAttempt, ...last];
  });
}

/** Writes the whole output of a run (suites in order) to the temp folder, keeps the last 5, returns the path. */
export function writeLog(lines: readonly string[]): string | null {
  try {
    const dir = path.join(os.tmpdir(), 'agent-sandbox-test-logs');
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date();
    const pad = (n: number): string => String(n).padStart(2, '0');
    const stamp =
      String(d.getFullYear()) +
      pad(d.getMonth() + 1) +
      pad(d.getDate()) +
      '-' +
      pad(d.getHours()) +
      pad(d.getMinutes()) +
      pad(d.getSeconds());
    const file = path.join(dir, stamp + '-' + process.pid + '.log');
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const old = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.log'))
      .sort();
    for (const f of old.slice(0, Math.max(0, old.length - 5))) fs.rmSync(path.join(dir, f), { force: true });
    return file;
  } catch {
    return null; // the log is a convenience
  }
}

/** The whole parallel run: plan, run, print, log. Returns the exit code. */
export async function runWithLanes(
  chosen: readonly Suite[],
  options: { readonly workers: number; readonly scope: string | null; readonly verbose: boolean },
): Promise<number> {
  const plan = planLanes(chosen, options.workers, readTimings());
  const describe = (l: Lane | null): string => (l ? l.suites.length + '' : '0');
  console.log(
    'lanes: ' +
      plan.pool.length +
      ' pool (' +
      plan.pool.map((l) => l.suites.length).join('+') +
      ' suites), timing ' +
      describe(plan.timing) +
      ', live ' +
      describe(plan.live) +
      (plan.alongside ? ', live and timing alongside the pool' : ', live and timing after the pool'),
  );
  const width = Math.max(...chosen.map((s) => s.name.length));
  // Built before any lane starts, so every lane uses the same helper.
  const jobs = await LaneJobs.build((line) => console.log(line));
  const { outcomes, lanes, wallSeconds } = await runLanes(plan, chosen, {
    jobs,
    onDone: (o) => {
      const colour = o.failed ? '\x1b[31m' : '\x1b[32m';
      console.log(
        colour +
          '  ' +
          stateText(o).padEnd(4) +
          '\x1b[0m  ' +
          o.name.padEnd(width) +
          '  ' +
          String(o.checks).padStart(4) +
          ' checks  ' +
          o.seconds.toFixed(1).padStart(6) +
          ' s',
      );
    },
  });
  const byName = new Map(outcomes.map((o) => [o.name, o]));
  const ordered = chosen.map((s) => byName.get(s.name)).filter((o): o is Outcome => o !== undefined);
  // A lane that crashed after its suites passed reports under the lane's own name.
  const chosenNames = new Set(chosen.map((s) => s.name));
  for (const o of outcomes) if (!chosenNames.has(o.name)) ordered.push(o);
  for (const o of ordered) {
    if (o.failed || options.verbose) {
      console.log('\n\x1b[36m-- ' + o.name + (o.failed ? ' (FAILED)' : '') + '\x1b[0m');
      for (const line of o.output) console.log(line);
    }
  }
  printSummaryRows(
    ordered.map((o) => ({
      name: o.name,
      checks: o.checks,
      failed: o.failed,
      seconds: o.seconds,
      note: o.flaky ? 'ok (passed on re-run)' : o.note,
    })),
  );
  for (const o of ordered) if (o.flaky) console.log('FLAKY: ' + o.name + ' failed once and passed alone');
  console.log(
    'lanes: ' +
      lanes.map((l) => l.label + ' ' + l.seconds.toFixed(1) + ' s').join(', ') +
      '; wall time ' +
      wallSeconds.toFixed(1) +
      ' s',
  );
  const leftovers = jobs.summary();
  if (leftovers) console.log(leftovers);
  const log = writeLog(logLines(ordered));
  if (log) console.log('full output: ' + log);
  writeTimings(ordered);
  const failures = ordered.reduce((sum, o) => sum + o.failed, 0);
  const flaky = ordered.filter((o) => o.flaky).map((o) => o.name);
  const notes = [options.scope, flaky.length ? flaky.length + ' flaky: ' + flaky.join(', ') : null].filter(Boolean);
  const scope = notes.length ? ' (' + notes.join('; ') + ')' : '';
  console.log(failures === 0 ? '\nALL TESTS PASSED' + scope : '\n' + failures + ' TEST(S) FAILED' + scope);
  return failures === 0 ? 0 : 1;
}
