import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const BOUNDARY = 'Crosses an architecture boundary (CLAUDE.md).';
const forbid = (...a) => ['error', { patterns: [{ regex: `(^|/)(${a.join('|')})/`, message: BOUNDARY }] }];
const BLOCKING =
  'Blocks the event loop: every boot task and the daemon stall. Use the async variant (docs/design/boot-speed.md).';
const BLOCKING_IMPORTS = [
  { regex: '^node:child_process$', importNames: ['spawnSync', 'execSync', 'execFileSync'], message: BLOCKING },
  { regex: '^node:fs$', importNames: ['cpSync'], message: BLOCKING },
  {
    regex: String.raw`(^|/)runtime/process(\.js)?$`,
    importNames: ['exec', 'execOutput', 'runScript', 'runScriptWithJson', 'scriptOutput', 'robocopy', 'copyNode'],
    message: BLOCKING,
  },
  { regex: String.raw`(^|/)runtime/csc(\.js)?$`, importNames: ['ensureCompiled'], message: BLOCKING },
  { regex: String.raw`(^|/)(signature|installers)(\.js)?$`, importNames: ['signedBy', 'signatureOf'], message: BLOCKING },
  { regex: String.raw`(^|/)tool-env(\.js)?$`, importNames: ['versionOf'], message: BLOCKING },
  {
    regex: String.raw`(^|/)setup/environment(\.js)?$|^\./environment(\.js)?$`,
    importNames: ['addMachineEnvironment', 'withRegistryPath'],
    message: BLOCKING,
  },
  {
    regex: String.raw`(^|/)profile-links(\.js)?$`,
    importNames: ['linkProfileDirs', 'linkHarnessProfile'],
    message: BLOCKING,
  },
];
/** Synchronous by design: they define the sync variants or are command entry points that nothing else waits on. */
const BLOCKING_ALLOWED = [
  'src/guest/runtime/process.ts', // defines the sync variants for command entry points
  'src/guest/runtime/csc.ts', // defines ensureCompiled for command entry points
  'src/guest/entries/gitguard.ts', // the git shim proxies one git call and its exit code
  'src/guest/agents/claude-user.ts', // the interactive claude-user command
  'src/guest/setup/hooks.ts', // hooks inherit the terminal; the runner runs them exclusive
  'src/guest/daemon/idle-shutdown.ts', // shuts the sandbox down
  'src/guest/devtools/**/*.ts', // sbx-* commands run by tool.js, not boot tasks
];
/** Today's violations (the comment is the import line). Each later package deletes its own entries; nobody adds to it. */
const BLOCKING_DEBT = [
  'src/guest/agents/local-state.ts', // :9
  'src/guest/agents/profile-links.ts', // :5
  'src/guest/apps/shortcuts.ts', // :3
  'src/guest/daemon/clipboard.ts', // :6
  'src/guest/daemon/exec.ts', // :6
  'src/guest/daemon/live.ts', // :5, :7
  'src/guest/daemon/project-provisioner.ts', // :21
  'src/guest/daemon/sessions.ts', // :34
  'src/guest/databases/database-server.ts', // :2
  'src/guest/databases/sbx-db.ts', // :7
  'src/guest/network/firewall.ts', // :5
  'src/guest/sessions/pty-host.ts', // :5
  'src/guest/setup/environment.ts', // :7
  'src/guest/setup/github-token.ts', // :5, :8
  'src/guest/toolchains/fivem/fivem.ts', // :16
  'src/guest/toolchains/installers.ts', // :9
  'src/guest/toolchains/languages/go.ts', // :11
  'src/guest/toolchains/languages/node.ts', // :9
  'src/guest/toolchains/languages/php.ts', // :7
  'src/guest/toolchains/languages/ruby.ts', // :12
  'src/guest/toolchains/managers.ts', // :14
  'src/guest/toolchains/native/cpp.ts', // :7
  'src/guest/toolchains/native/debuggers.ts', // :8
  'src/guest/toolchains/native/dotnet.ts', // :12, :128
  'src/guest/toolchains/native/mesa.ts', // :7
  'src/guest/toolchains/native/msvc/environment.ts', // :7
  'src/guest/toolchains/native/msvc/packages.ts', // :103
  'src/guest/toolchains/native/rust-extras.ts', // :7, :8
  'src/guest/toolchains/native/rust.ts', // :8
  'src/guest/toolchains/native/visual-studio.ts', // :14
  'src/guest/toolchains/runtimes.ts', // :6
  'src/guest/toolchains/signature.ts', // :4
  'src/guest/toolchains/steam/client.ts', // :13
  'src/guest/toolchains/steam/steamcmd.ts', // :6
  'src/guest/toolchains/tool-env.ts', // :4
  'src/guest/toolchains/tools/cli.ts', // :15
  'src/guest/toolchains/tools/git.ts', // :9, :13
  'src/guest/toolchains/tools/vscode.ts', // :14
  'src/guest/vpn/openvpn.ts', // :13
];
/**
 * Not caught (out of scope): copyTreeTolerant (src/shared/io/copy-tree) in saveClaudeMem (daemon tick), recursive
 * fs.rmSync/safeRemove of big trees, folderSize in toolchains/persisted.ts (fresh installs only).
 */
const guestImports = (blocking = true) => [
  'error',
  {
    patterns: [
      { regex: '(^|/)(host|cli|sync|selftest|app)/', message: BOUNDARY },
      ...(blocking ? BLOCKING_IMPORTS : []),
    ],
  },
];
/** Host code may use the shared core's kernel (types, schemas), never its features or registry. */
const forbidWithKernel = (...a) => [
  'error',
  {
    patterns: [
      { regex: `(^|/)(${a.join('|')})/`, message: BOUNDARY },
      { regex: '(^|/)app/(?!kernel/)', message: 'Host code may import only the kernel of src/app (CLAUDE.md).' },
    ],
  },
];
/** The pure part of the shared core: what the web bundle imports. Only zod, the kernel and other *.def.ts files. */
const PURE = 'The kernel and *.def.ts are pure: zod, the kernel and *.def.ts only (docs/design/shared-core.md).';
const pureImports = (extra = []) => [
  'error',
  {
    patterns: [
      { regex: '^node:', message: PURE },
      { regex: '^(?!zod$)[^./]', message: PURE },
      { regex: '(^|/)(host|cli|sync|guest|selftest|shared)/', message: PURE },
      { regex: String.raw`(^|/)core/(?!util/errors(\.js)?$)`, message: PURE },
      { regex: String.raw`(^|/)(registry|context)(\.js)?$|\.run(\.js)?$`, message: PURE },
      ...extra,
    ],
  },
];
/** The Node globals the build and release scripts use (TypeScript files get theirs from @types/node). */
const NODE_GLOBALS = Object.fromEntries(
  ['console', 'process', 'Buffer', 'URL', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'fetch'].map(
    (name) => [name, 'readonly'],
  ),
);

export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'schemas/**', 'hooks/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { files: ['scripts/**/*.mjs', '*.mjs'], languageOptions: { globals: NODE_GLOBALS } },
  {
    files: ['src/**/*.ts'],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      eqeqeq: 'error',
      'no-control-regex': 'off',
      'max-len': [
        'error',
        {
          code: 120,
          ignoreStrings: true,
          ignoreTemplateLiterals: true,
          ignoreRegExpLiterals: true,
          ignoreUrls: true,
        },
      ],
      'no-restricted-syntax': [
        'error',
        { selector: 'TSEnumDeclaration', message: 'Use a string union.' },
        { selector: 'TSModuleDeclaration', message: 'No namespaces.' },
      ],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    // The browser app: its own tsconfig (DOM types), and it may import only the shared protocol types from src/.
    files: ['web/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: { projectService: false, project: './web/tsconfig.json', tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      eqeqeq: 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '(^|/)src/(?!shared/web/|app/kernel/|app/features/defs$)',
              message: 'The app may import only src/shared/web, src/app/kernel and src/app/features/defs (CLAUDE.md).',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/guest/**/*.ts'],
    rules: {
      'no-restricted-imports': guestImports(),
      'no-restricted-properties': ['error', { object: 'fs', property: 'cpSync', message: BLOCKING }],
    },
  },
  {
    files: [...BLOCKING_ALLOWED, ...BLOCKING_DEBT],
    rules: { 'no-restricted-imports': guestImports(false), 'no-restricted-properties': 'off' },
  },
  {
    files: ['src/shared/**/*.ts', 'src/core/**/*.ts'],
    rules: { 'no-restricted-imports': forbid('host', 'cli', 'sync', 'guest', 'selftest', 'app') },
  },
  {
    files: ['src/host/**/*.ts', 'src/sync/**/*.ts'],
    rules: { 'no-restricted-imports': forbidWithKernel('cli', 'guest', 'selftest') },
  },
  // The shared core. Its kernel and *.def.ts files are pure (the web bundle imports them); a def imports only other
  // *.def.ts files of its folder; the Node side (*.run.ts, the registry) never draws: no terminal UI, no React.
  { files: ['src/app/kernel/**/*.ts'], rules: { 'no-restricted-imports': pureImports() } },
  {
    files: ['src/app/features/**/*.def.ts', 'src/app/features/defs.ts'],
    rules: {
      'no-restricted-imports': pureImports([
        {
          regex: String.raw`^(?!.*(/kernel/|/core/util/errors))\.\.?/(.*/)?(?![^/]*\.def(\.js)?$)[^/]+$`,
          message: 'A *.def.ts imports only the kernel and *.def.ts files.',
        },
      ]),
    },
  },
  {
    files: ['src/app/**/*.ts'],
    ignores: ['src/app/kernel/**', 'src/app/features/**/*.def.ts', 'src/app/features/defs.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { regex: '(^|/)cli/(tui|menu|output)/', message: 'Features talk through io and never draw (CLAUDE.md).' },
            { regex: '^(react|@mantine|@inquirer)', message: 'Features talk through io and never draw (CLAUDE.md).' },
            { regex: '(^|/)(guest|selftest)/', message: BOUNDARY },
          ],
        },
      ],
    },
  },
  { files: ['src/cli/**/*.ts', 'src/api.ts', 'src/bin/**/*.ts'], rules: { 'no-restricted-imports': forbid('guest') } },
);
