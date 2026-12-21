// Bundles the web UI (web/) into dist/web: an entry script and stylesheet (hashed) that index.html names, and chunks
// under chunks/ that are loaded only when a page needs them (the terminal and its xterm). No inline scripts, no CDN:
// the server's CSP allows only files from itself. Run after tsc (npm run build does it).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const english = createRequire(import.meta.url).resolve('zod/v4/locales/en.js');

const OUT = 'dist/web';
fs.rmSync(OUT, { recursive: true, force: true });

/**
 * The web app validates with English messages only. zod's locales index pulls in ~40 languages (about 300 KB), so this
 * replaces it with a module that exports `en` alone.
 */
const zodLocales = {
  name: 'zod-english-only',
  setup(b) {
    b.onResolve({ filter: /locales\/index\.js$/ }, (args) => {
      if (!args.importer.includes('zod')) return undefined;
      return { path: 'zod-locales-en', namespace: 'zod-en' };
    });
    b.onLoad({ filter: /.*/, namespace: 'zod-en' }, () => ({
      contents: 'export { default as en } from ' + JSON.stringify(english) + ';',
      resolveDir: path.dirname(english),
      loader: 'js',
    }));
  },
};

/**
 * The pages never build a schema from JSON Schema or compile one to fast-path code; zod's classic
 * entry pulls those modules in anyway (about 40 KB). They are replaced by modules with the same exports that throw.
 */
const UNUSED_ZOD =
  /zod[\\/]v4[\\/]core[\\/](compile|from-json-schema|to-json-schema)\.js$|zod[\\/]v4[\\/]classic[\\/]from-json-schema\.js$/;
const zodUnused = {
  name: 'zod-unused-modules',
  setup(b) {
    b.onLoad({ filter: UNUSED_ZOD }, (args) => {
      const source = fs.readFileSync(args.path, 'utf8');
      const names = new Set(
        [...source.matchAll(/^export (?:const|function|class|async function) (\w+)/gm)].map((m) => m[1]),
      );
      for (const m of source.matchAll(/^export \{([^}]*)\}/gm))
        for (const n of m[1].split(','))
          if (n.trim())
            names.add(
              n
                .trim()
                .split(/\s+as\s+/)
                .pop(),
            );
      const stub = [...names]
        .map((n) =>
          n === 'INVALID'
            ? 'export const INVALID = Symbol.for("zod.compile.invalid");'
            : /^[A-Z]\w*Error$/.test(n)
              ? 'export class ' + n + ' extends Error {}'
              : 'export function ' + n + '() { throw new Error("' + n + ' is not in the web build"); }',
        )
        .join('\n');
      return { contents: stub, loader: 'js' };
    });
  },
};

/**
 * @mantine/core's index lists about 130 components and the bundler keeps the ones it lists even when only a page that
 * loads later uses them (NumberInput with react-number-format, TagsInput, Checkbox ...: about 60 KB in the first load),
 * and the ones nothing uses (each imports its stylesheet, which counts as a side effect). So the index is rewritten
 * without the components that nothing imports and without those only the lazy files import; those files get a module
 * of their own that names the components by path, and it loads with them.
 */
const LAZY_FILES = [
  'render/ActionForm',
  'render/FieldInput',
  'render/InlineField',
  'render/QuestionModal',
  'render/FolderPicker',
  'render/CategoryPage',
  'shell/CommandPalette',
  'pages/SignIn',
  'pages/TerminalPage',
  'terminal/TerminalView',
].map((f) => path.resolve('web/src', f));
const mantineDir = path.dirname(path.dirname(createRequire(import.meta.url).resolve('@mantine/core')));

/** Names imported from @mantine/core by these files (or by every file under these folders). */
function mantineNames(roots, only) {
  const names = new Set();
  const visit = (file) => {
    if (!/\.(mjs|tsx?)$/.test(file)) return;
    if (only && !only(file)) return;
    for (const m of fs
      .readFileSync(file, 'utf8')
      .matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]@mantine\/core['"]/g))
      for (const n of m[1].split(','))
        if (n.trim())
          names.add(
            n
              .trim()
              .split(/\s+as\s+/)[0]
              .replace(/^type\s+/, ''),
          );
  };
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else visit(p);
    }
  };
  for (const r of roots) walk(r);
  return names;
}
const isLazy = (file) => LAZY_FILES.includes(file.replace(/\.tsx?$/, ''));
const otherPackages = ['spotlight', 'modals', 'notifications', 'hooks']
  .map((p) => path.join(mantineDir, '..', p, 'esm'))
  .filter((d) => fs.existsSync(d));
// Names the first load needs: the files that are not lazy, and the other Mantine packages (the palette's own package
// loads with it, but Modal and Notification are needed at once).
const staticNames = mantineNames(['web/src', 'src/app', ...otherPackages], (f) => !isLazy(path.resolve(f)));
const lazyNames = mantineNames(['web/src'], (f) => isLazy(path.resolve(f)));
const lazyOnly = new Set([...lazyNames].filter((n) => !staticNames.has(n)));
const mantineIndexLines = () =>
  fs
    .readFileSync(path.join(mantineDir, 'esm', 'index.mjs'), 'utf8')
    .split('\n')
    .map((line) => ({ line, m: /^export \{([^}]*)\} from '(\.\/components\/[^']*)'/.exec(line) }));
const exported = (m) =>
  m[1].split(',').map((n) =>
    n
      .trim()
      .split(/\s+as\s+/)
      .pop(),
  );

const mantineSlim = {
  name: 'mantine-slim-index',
  setup(b) {
    // The index: only components a first-load file imports (and everything that is not a component).
    b.onLoad({ filter: /@mantine[\\/]core[\\/]esm[\\/]index\.mjs$/ }, (args) => {
      const kept = mantineIndexLines()
        .filter(({ m }) => !m || exported(m).some((n) => staticNames.has(n)))
        .map(({ line }) => line);
      return { contents: kept.join('\n'), loader: 'js', resolveDir: path.dirname(args.path) };
    });
    // The lazy files' view of it: the index, plus the components only they use, by path.
    b.onResolve({ filter: /^@mantine\/core$/ }, (args) => {
      if (!isLazy(args.importer.replace(/\.tsx?$/, ''))) return undefined;
      return { path: 'mantine-lazy', namespace: 'mantine-lazy' };
    });
    b.onLoad({ filter: /.*/, namespace: 'mantine-lazy' }, () => {
      const own = mantineIndexLines()
        .filter(({ m }) => m && exported(m).some((n) => lazyOnly.has(n) && !staticNames.has(n)))
        .map(({ line }) =>
          line.replace("'./components/", "'" + path.join(mantineDir, 'esm', 'components').replace(/\\/g, '/') + '/'),
        );
      return {
        contents:
          "export * from '" + path.join(mantineDir, 'esm', 'index.mjs').replace(/\\/g, '/') + "';\n" + own.join('\n'),
        loader: 'js',
        resolveDir: mantineDir,
      };
    });
  },
};

const result = await build({
  entryPoints: ['web/src/main.tsx'],
  outdir: OUT,
  entryNames: '[name]-[hash]',
  chunkNames: 'chunks/[name]-[hash]',
  assetNames: 'assets/[name]-[hash]',
  bundle: true,
  splitting: true,
  minify: true,
  platform: 'browser',
  format: 'esm',
  target: ['es2022', 'chrome100', 'edge100', 'firefox100', 'safari15'],
  jsx: 'automatic',
  loader: { '.woff': 'file', '.woff2': 'file', '.svg': 'file' },
  define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [zodLocales, zodUnused, mantineSlim],
  metafile: true,
  legalComments: 'none',
  logLevel: 'warning',
});

const outputs = Object.entries(result.metafile.outputs).map(([file, info]) => ({
  rel: path.relative(OUT, path.resolve(file)).replace(/\\/g, '/'),
  entry: info.entryPoint,
  css: info.cssBundle,
}));
const entry = outputs.find((o) => o.entry && o.rel.endsWith('.js'));
if (!entry) throw new Error('The web bundle has no entry script.');
const style = entry.css ? path.relative(OUT, path.resolve(entry.css)).replace(/\\/g, '/') : undefined;
if (!style) throw new Error('The web bundle has no stylesheet.');
// Styles of lazy chunks (xterm's, 4 KB) are linked here too: a lazy chunk does not load its own stylesheet.
const lazyStyles = outputs
  .filter((o) => o.rel.endsWith('.css') && o.rel !== style)
  .map((o) => '<link rel="stylesheet" href="/' + o.rel + '" />\n    ')
  .join('');
const assets =
  '<link rel="stylesheet" href="/' +
  style +
  '" />\n    ' +
  lazyStyles +
  '<script type="module" src="/' +
  entry.rel +
  '"></script>';
// Pre-compressed copies next to each script and stylesheet: the server sends them to browsers that accept them.
for (const { rel } of outputs.filter((o) => /\.(js|css)$/.test(o.rel))) {
  const bytes = fs.readFileSync(path.join(OUT, rel));
  fs.writeFileSync(path.join(OUT, rel + '.gz'), zlib.gzipSync(bytes, { level: 9 }));
  fs.writeFileSync(
    path.join(OUT, rel + '.br'),
    zlib.brotliCompressSync(bytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }),
  );
}
const html = fs.readFileSync('web/index.html', 'utf8').replace('<!--assets-->', assets);
fs.writeFileSync(path.join(OUT, 'index.html'), html);
// WEB_META=<file> writes the esbuild metafile (what is in each chunk) for size work.
if (process.env.WEB_META) fs.writeFileSync(process.env.WEB_META, JSON.stringify(result.metafile));
