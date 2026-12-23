// The architecture rules, checked on the compiled output (dist/**/*.js): which areas may import which, the guest's
// portable core, the pure guest files the host and tests may load without the guest runtime's side effects, and no
// import cycles. The bundled dist/runtime is left out (it has no imports); the bundled commands (dist/bin) must import
// only their own chunks.
import fs from 'node:fs';
import path from 'node:path';
import { AUTO_TOOLCHAINS, type AutoToolchain } from '../core/detect/toolchains.js';
import { RUNTIME_FILES } from '../host/launch/index.js';
import { GUEST_ENTRIES } from '../shared/guest-entries.js';
import type { Suite } from './support/suite.js';

/** A quoted bare file name of a script, a C# source or a JavaScript file (no folder: those are other packages'). */
const SHIPPED_NAME = /(['"`])([A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:ps1|cs|js))\1/g;
/** Not ours to ship: downloaded at boot, or part of an installed npm package. */
const NOT_SHIPPED = new Set([
  'dotnet-install.ps1',
  'dotnet-install-vs.ps1',
  'npm-cli.js',
  'corepack.js',
  'dynamodb-admin.js',
]);

interface Module {
  /** Relative imports resolved to dist-relative paths (a/b.js), static and dynamic ones apart. */
  readonly statics: string[];
  readonly dynamics: string[];
  /** Bare specifiers (node:fs, zod, ...). */
  readonly bare: string[];
}

const STATIC = /^\s*(?:import|export)\b[^;]*?\bfrom\s*(['"])([^'"\n]+)\1;?\s*$|^\s*import\s*(['"])([^'"\n]+)\3;?\s*$/gm;
const DYNAMIC = /\bimport\(\s*(['"])([^'"\n]+)\1\s*\)/g;

const PORTABLE_CORE = [
  /^core\/types\.js$/,
  /^core\/schema\//,
  /^core\/detect\/(toolchains|versions)\.js$/,
  /^core\/util\/errors\.js$/,
];
const PURE_GUEST = [
  'guest/git/decision.js',
  'guest/daemon/exec-program.js',
  'guest/hygiene/worktrees.js',
  'guest/builddisk/local-bind-roots.js',
  'guest/hygiene/worktree-runner.js',
  'guest/setup/git-rules.js',
  'guest/toolchains/stray-wrappers.js',
  'guest/setup/attribution.js',
  'guest/setup/plugin-persist.js',
  'guest/setup/save-schedule.js',
  'guest/setup/claude-keybindings.js',
  'guest/agents/checked-marker.js',
  'guest/agents/claude-view.js',
  'guest/agents/claude-logins.js',
  'guest/agents/claude-owner.js',
  'guest/agents/pending-update.js',
  'guest/boot/guide-lines.js',
  'guest/boot/project-env.js',
  'guest/boot/runner.js',
  'guest/boot/graph.js',
  'guest/boot/progress-view.js',
  'guest/boot/stalls.js',
  'guest/audit/event-feed.js',
  'guest/audit/audit-lines.js',
  'guest/builddisk/plan.js',
  'guest/builddisk/recover.js',
  'guest/builddisk/copy-back.js',
  'guest/builddisk/git-tracked.js',
  'guest/builddisk/build-running.js',
  'guest/runtime/log-line.js',
  'guest/runtime/problem-tracker.js',
  'guest/daemon/git-gc.js',
  'guest/runtime/heavy-slot.js',
  'guest/toolchains/split.js',
  'guest/toolchains/languages/pnpm-rc.js',
  'guest/toolchains/step-scheduler.js',
  'guest/audit/parse.js',
  'guest/sessions/cmdline.js',
  'guest/agents/agent-files.js',
  'guest/agents/agent-accounts.js',
  'guest/setup/path-plan.js',
  'guest/toolchains/catalogue.js',
  'guest/toolchains/tools/vscode-profile.js',
  'guest/toolchains/tools/git-local.js',
  'guest/governor/decide.js',
  'guest/governor/core.js',
  'guest/daemon/live-folders.js',
  'guest/daemon/clipboard-bridge.js',
  'guest/toolchains/native/link-shim-install.js',
  'guest/toolchains/tools/bash-launcher.js',
  'guest/toolchains/tools/git-runtime.js',
  'guest/toolchains/native/vs-request.js',
  'guest/toolchains/native/vs-persist.js',
  'guest/toolchains/native/vs-dotnet.js',
  'guest/toolchains/native/cargo-config.js',
  'guest/daemon/build-trim-rules.js',
];
const SIDE_EFFECTS = ['guest/runtime/session.js', 'guest/runtime/log.js'];

/** The step of guest/toolchains/plan.ts that installs each "auto" toolchain (no stub: every toolchain has one). */
const STEP_OF: Readonly<Record<AutoToolchain, string>> = {
  python: 'Python',
  rust: 'Rust',
  msvc: 'MSVC',
  unreal: 'Unreal',
  unity: 'Unity',
  godot: 'Godot',
  steam: 'Steam',
  fivem: 'FiveM server',
  dart: 'Dart',
  cpp: 'C/C++',
  go: 'Go',
  java: 'Java',
  ruby: 'Ruby',
  php: 'PHP',
  dotnet: '.NET',
  deno: 'Deno',
  pwsh: 'PowerShell 7',
  bun: 'Bun',
  uv: 'uv',
  vscode: 'VS Code',
};

/** Words that say a feature is not written yet; none may be in code that runs (comments are left out). */
const STUB_WORDS = /notAvailableYet|not available yet|in a later version/i;

/** The TypeScript files under a folder (recursively), as paths relative to it. */
const sourceFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
    .map((f) => f.split(path.sep).join('/'));

const readModules = (dist: string): Map<string, Module> => {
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
};

/** Every file reached from `start` through static imports (start included). */
const closure = (modules: Map<string, Module>, start: string): Set<string> => {
  const seen = new Set<string>();
  const visit = (f: string): void => {
    if (seen.has(f)) return;
    seen.add(f);
    for (const d of modules.get(f)?.statics ?? []) visit(d);
  };
  visit(start);
  return seen;
};

const findCycle = (modules: Map<string, Module>): string[] | null => {
  const state = new Map<string, 'open' | 'done'>();
  const stack: string[] = [];
  const visit = (f: string): string[] | null => {
    state.set(f, 'open');
    stack.push(f);
    for (const d of modules.get(f)?.statics ?? []) {
      if (state.get(d) === 'open') return [...stack.slice(stack.indexOf(d)), d];
      if (!state.has(d)) {
        const found = visit(d);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(f, 'done');
    return null;
  };
  for (const f of modules.keys()) {
    if (state.has(f)) continue;
    const found = visit(f);
    if (found) return found;
  }
  return null;
};

const area = (file: string): string => file.split('/')[0];
const list = (items: string[]): string => items.slice(0, 10).join('\n') + (items.length > 10 ? '\n...' : '');

export const layoutSuite: Suite = {
  name: 'layout',
  title: 'architecture rules on the compiled code (areas, portable core, pure guest files, cycles)',
  run: (t) => {
    const modules = readModules(path.join(t.packageRoot, 'dist'));
    const files = [...modules.keys()];
    t.check(files.length > 100 && modules.has('guest/entries/main.js'), 'the compiled code is there to check');

    t.section('areas');
    const guestFiles = files.filter((f) => area(f) === 'guest');
    const guestReach = new Set(guestFiles.flatMap((f) => [...closure(modules, f)]));
    const guestBad = [...guestReach].filter(
      (f) =>
        ['host', 'cli', 'sync', 'selftest'].includes(area(f)) ||
        (area(f) === 'core' && !PORTABLE_CORE.some((p) => p.test(f))),
    );
    t.check(
      !guestBad.length,
      'guest code reaches no host, cli, sync or selftest file, and only the portable core',
      list(guestBad),
    );
    const hostSide = files.filter((f) => ['host', 'cli', 'core', 'sync', 'shared'].includes(area(f)));
    const intoGuest = hostSide.flatMap((f) =>
      [...modules.get(f)!.statics, ...modules.get(f)!.dynamics]
        .filter((d) => area(d) === 'guest')
        .map((d) => f + ' -> ' + d),
    );
    t.check(!intoGuest.length, 'host, cli, core, sync and shared import no guest file', list(intoGuest));

    // The self-test runs outside a sandbox too (GitHub Actions): no test may load the guest runtime, which reads
    // C:\AgentLaunch\session.json and creates the log folder on import.
    const testsIntoRuntime = files
      .filter((f) => area(f) === 'selftest')
      .flatMap((f) => [...closure(modules, f)].filter((d) => SIDE_EFFECTS.includes(d)).map((d) => f + ' -> ' + d));
    t.check(
      !testsIntoRuntime.length,
      'no test loads the guest runtime (session.json, log folder), so the self-test runs outside a sandbox',
      list(testsIntoRuntime),
    );

    t.section('pure guest files');
    for (const pure of PURE_GUEST) {
      t.check(modules.has(pure), pure + ' exists');
      const reached = [...closure(modules, pure)].filter((f) => SIDE_EFFECTS.includes(f));
      t.check(!reached.length, pure + ' never loads the guest runtime (session.json, log folder)', list(reached));
    }
    const guard = 'guest/entries/gitguard.js';
    const guardReach = [...closure(modules, guard)].filter((f) => f !== guard && f !== 'guest/git/decision.js');
    const guardBare = [...closure(modules, guard)]
      .flatMap((f) => modules.get(f)?.bare ?? [])
      .filter((b) => !b.startsWith('node:'));
    t.check(
      !guardReach.length && !guardBare.length,
      'the git guard loads only git/decision.js and Node built-ins',
      list([...guardReach, ...guardBare]),
    );

    t.section('what the sandbox gets');
    t.equal(
      fs.readdirSync(path.join(t.packageRoot, 'src', 'guest', 'entries')).sort(),
      GUEST_ENTRIES.map((n) => n + '.ts').sort(),
      'every entry point is in GUEST_ENTRIES (what is built and copied into the launch folder)',
    );
    const staged = new Set([
      ...RUNTIME_FILES,
      ...fs
        .readdirSync(path.join(t.packageRoot, 'sandbox'), { recursive: true, encoding: 'utf8' })
        .map((f) => path.basename(f)),
    ]);
    const unstaged = [...guestReach].flatMap((f) => {
      const code = fs
        .readFileSync(path.join(t.packageRoot, 'dist', f), 'utf8')
        .replace(STATIC, '')
        .replace(DYNAMIC, '')
        .replace(/^\s*(\/\/|\/?\*).*$/gm, '');
      return [...code.matchAll(SHIPPED_NAME)]
        .map((m) => m[2]!)
        .filter((n) => !staged.has(n) && !NOT_SHIPPED.has(n))
        .map((n) => f + ' -> ' + n);
    });
    t.check(!unstaged.length, 'every script and runtime file guest code names is staged', list(unstaged));

    // PowerShell 5.1 refuses `-File` on any name not ending in .ps1; psFile (shared/scripts) checks that when it runs.
    t.section('PowerShell scripts');
    const sources = path.join(t.packageRoot, 'src');
    const unchecked = ['guest', 'shared'].flatMap((area) =>
      (fs.readdirSync(path.join(sources, area), { recursive: true }) as string[])
        .filter((f) => f.endsWith('.ts'))
        .flatMap((f) => {
          const text = fs.readFileSync(path.join(sources, area, f), 'utf8');
          const bare = /'-File',(?!\s*(?:'"' \+ )?psFile\()/.test(text) && !text.includes('export function psFile');
          // A name PowerShell refuses (x.ps1-vs); the one line that deletes the old file may still say it.
          const badName = text.split('\n').some((l) => /\.ps1[-_.]\w+['"]/.test(l) && !l.includes('rmSync'));
          return bare || badName ? [area + '/' + f] : [];
        }),
    );
    t.check(!unchecked.length, 'every script run with -File goes through psFile', unchecked.join(', '));

    // A shipped file named in code must be there: the pnpm settings were looked for one folder too high.
    const named = /path\.join\(sandboxScriptsDir\(\), ((?:'[^'\n]+'(?:, )?)+)/g;
    const missing = ['guest', 'host', 'shared'].flatMap((area) =>
      (fs.readdirSync(path.join(sources, area), { recursive: true }) as string[])
        .filter((f) => f.endsWith('.ts'))
        .flatMap((f) => [...fs.readFileSync(path.join(sources, area, f), 'utf8').matchAll(named)])
        .map((m) => [...(m[1] ?? '').matchAll(/'([^']+)'/g)].map((part) => part[1] ?? '').join('/'))
        // Optional: the guide names it only when a version ships it.
        .filter((rel) => rel !== 'templates/unreal/import_mixamo.py')
        .filter((rel) => !fs.existsSync(path.join(t.packageRoot, 'sandbox', rel))),
    );
    t.check(!missing.length, 'every sandbox file named in code is shipped', missing.join(', '));

    t.section('imports');
    const cycle = findCycle(modules);
    t.check(!cycle, 'no static import cycles', cycle?.join(' -> '));
    const intoEntries = files.flatMap((f) =>
      [...modules.get(f)!.statics, ...modules.get(f)!.dynamics]
        .filter((d) => d.startsWith('guest/entries/'))
        .map((d) => f + ' -> ' + d),
    );
    t.check(!intoEntries.length, 'nothing imports an entry point (guest/entries)', list(intoEntries));

    t.section('the shared core');
    const pure = (f: string): boolean =>
      f.startsWith('app/kernel/') || /^app\/features\/(.+\/)?[^/]+\.def\.js$/.test(f) || f === 'app/features/defs.js';
    const pureReach = new Set(files.filter(pure).flatMap((f) => [...closure(modules, f)]));
    const strays = [...pureReach].filter((f) => !pure(f) && f !== 'core/util/errors.js');
    const packages = [...pureReach].flatMap((f) => modules.get(f)?.bare ?? []).filter((b) => b !== 'zod');
    t.check(
      files.some((f) => f === 'app/features/defs.js') && !strays.length && !packages.length,
      'the kernel and the *.def files (what the web bundle imports) reach only each other, core/util/errors and zod',
      list([...strays, ...packages]),
    );
    const intoApp = files
      .filter((f) => !['app', 'cli', 'selftest', 'bin'].includes(area(f)) && f !== 'api.js')
      .flatMap((f) =>
        [...modules.get(f)!.statics, ...modules.get(f)!.dynamics]
          .filter((d) => area(d) === 'app' && !(area(f) === 'host' && d.startsWith('app/kernel/')))
          .map((d) => f + ' -> ' + d),
      );
    t.check(!intoApp.length, 'below the CLI only host code uses the shared core, and only its kernel', list(intoApp));

    t.section('no stub features');
    const src = path.join(t.packageRoot, 'src');
    const stubs = sourceFiles(src)
      .filter((f) => !f.startsWith('selftest/'))
      .flatMap((f) =>
        fs
          .readFileSync(path.join(src, f), 'utf8')
          .split(/\r?\n/)
          .map((line, i) => ({ f, i, text: line.trim() }))
          .filter(({ text }) => !text.startsWith('//') && !text.startsWith('*') && !text.startsWith('/*'))
          .filter(({ text }) => STUB_WORDS.test(text))
          .map(({ f: file, i }) => file + ':' + String(i + 1)),
      );
    t.check(!stubs.length, 'no code says a feature is "not available yet" or "in a later version"', list(stubs));
    const plan = fs.readFileSync(path.join(src, 'guest', 'toolchains', 'plan.ts'), 'utf8');
    const stepNames = new Set([...plan.matchAll(/\bname: '([^']+)'/g)].map((m) => m[1]));
    const withoutStep = AUTO_TOOLCHAINS.filter((name) => !stepNames.has(STEP_OF[name]));
    t.check(
      !withoutStep.length && Object.keys(STEP_OF).length === AUTO_TOOLCHAINS.length,
      'every "auto" toolchain has a step in the toolchain plan',
      withoutStep.join(', '),
    );

    t.section('the commands');
    // Loading the CLI as hundreds of modules took most of a second before anything was shown (scripts/bundle.mjs).
    const bins = files.filter((f) => area(f) === 'bin');
    const unbundled = bins.flatMap((f) =>
      modules
        .get(f)!
        .statics.filter((d) => area(d) !== 'bin')
        .map((d) => f + ' -> ' + d),
    );
    t.check(
      bins.includes('bin/sandbox.js') && bins.some((f) => f.startsWith('bin/chunk-')) && !unbundled.length,
      'the commands (dist/bin) are bundled: they load no compiled module one by one',
      list(unbundled),
    );
  },
};
