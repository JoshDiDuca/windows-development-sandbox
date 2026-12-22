# Contributing

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Set up

You need Windows 10/11 Pro, Enterprise or Education, and Node.js 22 or newer (CI also tests 22.0.0).

```powershell
git clone https://github.com/JoshDiDuca/windows-development-sandbox
cd windows-development-sandbox
npm ci            # installs and builds
npm test          # must end with ALL TESTS PASSED
npm test -- --affected   # only what your change can reach (a quick check; pull requests need the full npm test)
```

`npm run build` works anywhere, but `npm test` runs only inside a Windows Sandbox or on GitHub Actions: start one with
`sandbox start` and run it there. Running one suite, and the test helpers: [docs/development.md](docs/development.md#tests).

Developing this tool with an agent inside its own sandbox? Install a copy (`npm run install:global`), never a link
([why](docs/development.md#working-on-it-with-an-agent)).

## Where things are

[CLAUDE.md](CLAUDE.md) has the rules and the traps we already fell into; the code layout, the coding standard and the
recipes are in [docs/development.md](docs/development.md#code-layout). Read both first. In short:

- **New setting:** the schema in `src/core/schema/`, the default in `DEFAULTS` (`src/core/config/defaults.ts`), then
  `config.example.json` and the docs.
- **New feature or command:** define it once in `src/app/features/<area>` (an operation, query or view with a CLI
  hint), and the command line, the menu and the web UI draw it
  ([shared-core.md](docs/design/shared-core.md#how-to-add-a-feature-walkthrough)). Commands not moved yet live in
  `src/cli/manifest.ts`. Then update [docs/commands.md](docs/commands.md).
- **A change to critical or tricky logic gets a test** in `src/selftest/`. Critical: security, hostile guest input,
  secrets, data loss, layout boundaries. Tricky: parsers, state machines, concurrency, path and permission rules. One
  check per rule. Do not test wording or help text, plain wiring (a flag reaching a function), constants, what
  TypeScript, zod or ESLint already enforce, the same rule again in another suite, or that a `.ps1` parses
  (ps-variables parses every script). A check that starts a process (PowerShell, csc, node) costs 1-2 s: start them
  through `support/spawn.ts` (`inParallel`), never `spawnSync` in a loop, and never a fixed sleep. New C# or `.ps1`
  that a suite runs as a process: add it to that suite's `covers`.

## Pull requests

1. Keep each pull request to one change.
2. The full `npm test` prints `ALL TESTS PASSED`, and `npm run lint` and `npm run format:check` pass.
3. The docs and `config.example.json` match the code.
4. Describe what changed and why. Do not bump the version: maintainers do that when releasing.

`npm test -- --affected` is a quick check while you work. It is not enough for a pull request.

Maintainers and the agents that work on this repo follow a shorter loop instead (see [CLAUDE.md](CLAUDE.md)): run
`npm test -- --affected` for each change, run the full `npm test` once per integration or release, and bump the version
(and the changelog) when a finished change is committed.

Security problems: do not open a public issue. See [SECURITY.md](SECURITY.md).
