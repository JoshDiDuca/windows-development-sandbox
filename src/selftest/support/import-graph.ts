// The import graph of the build output (dist/**/*.js): who imports what, static and dynamic. Used by the layout
// rules and by `--affected` (runner/affected.ts).
import fs from 'node:fs';
import path from 'node:path';

export interface Module {
  /** Relative imports resolved to dist-relative paths (a/b.js), static and dynamic ones apart. */
  readonly statics: string[];
  readonly dynamics: string[];
  /** Bare specifiers (node:fs, zod, ...). */
  readonly bare: string[];
}

export const STATIC =
  /^\s*(?:import|export)\b[^;]*?\bfrom\s*(['"])([^'"\n]+)\1;?\s*$|^\s*import\s*(['"])([^'"\n]+)\3;?\s*$/gm;
export const DYNAMIC = /\bimport\(\s*(['"])([^'"\n]+)\1\s*\)/g;

/** Reads every .js file under `dist` (the bundled runtime/ folder is left out: it has no imports). */
export function readModules(dist: string): Map<string, Module> {
  const files = fs
    .readdirSync(dist, { recursive: true, encoding: 'utf8' })
    .map((f) => f.split(path.sep).join('/'))
    .filter((f) => f.endsWith('.js') && !f.startsWith('runtime/'));
  const modules = new Map<string, Module>();
  for (const file of files) {
    const text = fs.readFileSync(path.join(dist, file), 'utf8');
    const resolve = (spec: string): string => path.posix.normalize(path.posix.join(path.posix.dirname(file), spec));
    const statics: string[] = [];
    const bare: string[] = [];
    for (const m of text.matchAll(STATIC)) {
      const spec = m[2] ?? m[4];
      if (spec.startsWith('.')) statics.push(resolve(spec));
      else bare.push(spec);
    }
    const dynamics = [...text.matchAll(DYNAMIC)]
      .map((m) => m[2])
      .filter((s) => s.startsWith('.'))
      .map(resolve);
    modules.set(file, { statics, dynamics, bare });
  }
  return modules;
}

/** Every file reached from `start` through static imports, and with `dynamic` also dynamic ones (start included). */
export function closure(
  modules: ReadonlyMap<string, Module>,
  start: string,
  options: { readonly dynamic: boolean; readonly skip?: (file: string) => boolean } = { dynamic: false },
): Set<string> {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const f = stack.pop() as string;
    if (seen.has(f) || (f !== start && options.skip?.(f))) continue;
    seen.add(f);
    const m = modules.get(f);
    if (!m) continue;
    stack.push(...m.statics);
    if (options.dynamic) stack.push(...m.dynamics);
  }
  return seen;
}

/** dist/x/y.js -> src/x/y.ts */
export function srcOfDist(file: string): string {
  return 'src/' + file.replace(/\.js$/, '.ts');
}

/** src/x/y.ts -> x/y.js (relative to dist) */
export function distOfSrc(file: string): string {
  return file.replace(/^src\//, '').replace(/\.ts$/, '.js');
}
