// `--affected`: which suites a change can reach. selectSuites is pure (tested in test-runner.test.ts); loadReach reads
// the build output and the suite sources; changedFiles asks git.
import fs from 'node:fs';
import path from 'node:path';
import { findOnPath } from '../../core/util/index.js';
import { closure, distOfSrc, readModules, srcOfDist, DYNAMIC, STATIC } from '../support/import-graph.js';
import { runProcess } from '../support/spawn.js';
import type { Suite } from '../support/suite.js';

/** What one suite reaches: the source files of its import closure (and of the bundles it runs), and its own text. */
export interface SuiteReach {
  readonly files: ReadonlySet<string>;
  readonly source: string;
}

export interface Selection {
  readonly suites: string[];
  readonly reasons: Map<string, string>;
  readonly everything: string | null;
}

/** A change to any of these can change every suite. */
const EVERYTHING = [
  'package.json',
  'package-lock.json',
  'tsconfig*.json',
  'web/tsconfig.json',
  'scripts/bundle*.mjs',
  'scripts/schemas.mjs',
  'src/selftest/index.ts',
  'src/selftest/runner/**',
];
/** Always run: they take under 2.5 s and guard the rules a wrong map must never skip. */
export const ALWAYS = ['layout', 'test-guard', 'hostile-input', 'secrets', 'test-runner'];
/** Changes no test can see. */
const NO_TESTS = [
  '*.md',
  '**/*.md',
  'docs/**',
  '.github/**',
  'eslint.config.mjs',
  '.prettierrc*',
  '.prettierignore',
  '.gitignore',
  '.gitattributes',
  'LICENSE',
];

const globCache = new Map<string, RegExp>();
/** A plain path is a prefix (a folder or the file itself); `*` stays inside a folder, `**` crosses folders. */
export function matchesPattern(file: string, pattern: string): boolean {
  if (!/[*]/.test(pattern)) return file === pattern || file.startsWith(pattern.endsWith('/') ? pattern : pattern + '/');
  let re = globCache.get(pattern);
  if (!re) {
    const body = pattern
      .split('**/')
      .map((part) =>
        part
          .split('**')
          .map((p) =>
            p
              .split('*')
              .map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
              .join('[^/]*'),
          )
          .join('.*'),
      )
      .join('(?:.*/)?');
    re = new RegExp('^' + body + '$', 'i');
    globCache.set(pattern, re);
  }
  return re.test(file);
}

const matchesAny = (file: string, patterns: readonly string[]): boolean =>
  patterns.some((p) => matchesPattern(file, p));

/** Which suites run for these changed files (paths relative to the repo root, forward slashes). */
export function selectSuites(
  changed: readonly string[],
  suites: readonly Suite[],
  reach: ReadonlyMap<string, SuiteReach>,
): Selection {
  const reasons = new Map<string, string>();
  const add = (name: string, why: string): void => {
    if (!reasons.has(name) || reasons.get(name) === 'always') reasons.set(name, why);
  };
  const names = suites.map((s) => s.name);
  const finish = (everything: string | null): Selection => ({
    suites: names.filter((n) => reasons.has(n)),
    reasons,
    everything,
  });
  const files = changed.map((f) => f.replace(/\\/g, '/'));
  const trigger = files.find((f) => matchesAny(f, EVERYTHING));
  if (trigger) {
    for (const n of names) add(n, trigger);
    return finish(trigger + ' changed');
  }
  for (const n of ALWAYS) if (names.includes(n)) add(n, 'always');
  for (const file of files) {
    if (matchesAny(file, NO_TESTS)) continue;
    let mapped = false;
    for (const s of suites) {
      if (s.covers && matchesAny(file, s.covers)) {
        add(s.name, file);
        mapped = true;
      }
      if (file.endsWith('.ts') && reach.get(s.name)?.files.has(file)) {
        add(s.name, file);
        mapped = true;
      }
    }
    if (!file.endsWith('.ts')) {
      const base = path.posix.basename(file).replace(/\.[^.]*$/, '');
      if (base.length >= 5)
        for (const s of suites)
          if (reach.get(s.name)?.source.includes(base)) {
            add(s.name, file);
            mapped = true;
          }
    }
    if (!mapped) {
      for (const n of names) add(n, file);
      return finish(file + " is not mapped to a suite (add it to a suite's covers)");
    }
  }
  return finish(null);
}

/** The relative imports (static and dynamic) of a source file, as dist-relative paths. */
const importsOfSource = (root: string, srcFile: string): string[] => {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, srcFile), 'utf8');
  } catch {
    return []; // the entry is gone: it then reaches nothing
  }
  const dir = path.posix.dirname(distOfSrc(srcFile));
  const specs = [...text.matchAll(STATIC)].map((m) => m[2] ?? m[4]);
  specs.push(...[...text.matchAll(DYNAMIC)].map((m) => m[2]));
  return specs.filter((s) => s.startsWith('.')).map((s) => path.posix.normalize(path.posix.join(dir, s)));
};

/** The test file of each suite, found by the `name: '<suite>'` that follows its `Suite = {`. */
export function suiteSources(root: string): Map<string, { file: string; text: string }> {
  const dir = path.join(root, 'src', 'selftest');
  const found = new Map<string, { file: string; text: string }>();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.test.ts'))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const m = /Suite\s*=\s*\{\s*name:\s*'([^']+)'/.exec(text);
    if (m) found.set(m[1], { file: 'src/selftest/' + f, text });
  }
  return found;
}

/**
 * What every suite reaches, from dist/**: its own file and everything it imports (static and dynamic), plus, for each
 * bundle it runs (`runsEntries`), everything that entry imports. The self-test itself is not followed through an
 * entry (the CLI loads it on demand), or every suite that runs the CLI would reach every other suite.
 */
export function loadReach(root: string, suites: readonly Suite[]): Map<string, SuiteReach> {
  const modules = readModules(path.join(root, 'dist'));
  const sources = suiteSources(root);
  const reach = new Map<string, SuiteReach>();
  const toSrc = (set: Iterable<string>): string[] => [...set].map(srcOfDist);
  for (const s of suites) {
    const own = sources.get(s.name);
    const files = new Set<string>();
    if (own) {
      for (const f of toSrc(closure(modules, distOfSrc(own.file), { dynamic: true }))) files.add(f);
    }
    for (const entry of s.runsEntries ?? []) {
      files.add(entry);
      for (const start of importsOfSource(root, entry))
        for (const f of toSrc(closure(modules, start, { dynamic: true, skip: (x) => x.startsWith('selftest/') })))
          files.add(f);
    }
    reach.set(s.name, { files, source: own?.text ?? '' });
  }
  return reach;
}

export interface Changed {
  readonly files: string[];
  /** Short hash the changes are measured against. */
  readonly base: string;
}

/** Files changed since the merge-base, plus uncommitted and new ones; a string says why git could not tell. */
export async function changedFiles(root: string, base?: string): Promise<Changed | string> {
  const git = findOnPath(['git.exe']);
  if (!git) return 'git was not found';
  const run = (args: string[]): ReturnType<typeof runProcess> =>
    runProcess(git, ['-c', 'core.quotepath=false', ...args], { cwd: root, timeoutMs: 30000 });
  let ref = base;
  if (!ref) {
    for (const branch of ['master', 'origin/master']) {
      const r = await run(['merge-base', 'HEAD', branch]);
      if (r.status === 0 && r.out.trim()) {
        ref = r.out.trim();
        break;
      }
    }
  }
  if (!ref) return 'no merge-base with master was found';
  const resolved = await run(['rev-parse', '--short', ref]);
  if (resolved.status !== 0) return 'git does not know "' + ref + '"';
  const files = new Set<string>();
  for (const args of [
    ['diff', '--name-only', ref + '...HEAD'],
    ['diff', '--name-only', 'HEAD'],
    ['ls-files', '--others', '--exclude-standard'],
  ]) {
    const r = await run(args);
    if (r.status !== 0) return 'git ' + args[0] + ' failed: ' + r.err.trim().slice(0, 200);
    for (const line of r.out.split('\n')) if (line.trim()) files.add(line.trim());
  }
  return { files: [...files], base: resolved.out.trim() };
}

/** The line printed before running: what was chosen and why. */
export function describeSelection(
  sel: Selection,
  total: number,
  base: string,
  changed: readonly string[] = [],
): string {
  if (sel.everything) return 'everything: ' + sel.everything + ' (' + total + ' suites)';
  const only = sel.suites.filter((n) => sel.reasons.get(n) !== 'always');
  if (only.length === 0) {
    const docsOnly = changed.length > 0 && changed.every((f) => NO_TESTS.some((p) => matchesPattern(f, p)));
    const lead = docsOnly ? 'only docs and tooling files changed since ' : 'nothing changed since ';
    return lead + base + ': layout and the always-run suites only (' + sel.suites.length + ' suites)';
  }
  const list = sel.suites.map((n) => n + (sel.reasons.get(n) === 'always' ? '' : ' (' + sel.reasons.get(n) + ')'));
  return 'affected (base ' + base + '): ' + sel.suites.length + ' suites \u2014 ' + list.join(', ');
}
