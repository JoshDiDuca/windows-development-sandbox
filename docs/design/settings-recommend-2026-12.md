# "auto" everywhere, recommended settings and reset to defaults (plan, 2026-12-21)

Status: **plan**. Branch `feat/settings-recommend`, worktree `.worktrees/settings-recommend` (from master 1.38.1).
Release: minor (1.39.0, or the next free minor when this merges).

The owner asked: "Can you ensure that i can enter auto in the cli menu, i couldnt before. Can you also maybe have an
apply recommended settings or defaults with your suggestions?"

Three parts, all in the shared core (`src/app/features/settings`), drawn by the CLI, the menu and the web:

1. `auto` can be typed for every number setting, on every surface.
2. **Recommended settings**: looks at this PC, lists what to change and why, applies what you tick, with a backup.
3. **Reset to defaults** for one setting, a group or a category, or everything, with a confirm and a backup.

Nothing here changes how a sandbox runs unless the owner picks it. No schema changes: `config.json` keeps only values
that 1.38.x already reads.

---

## 1. Why "auto" was refused

### Cause (file:line on master 1b02f6b4)

| Where | What happens |
| --- | --- |
| `src/cli/menu/settings/value-editor.ts:137` | The menu's number editor passes `accept: /[0-9]/` (or `/[-0-9]/`, `/[-0-9.]/`) to the text screen. `src/cli/tui/dialogs/text-screen.ts:126-129` drops every typed character the regex does not match, so typing `auto` puts nothing in the box. Nothing is shown, so it looks as if the menu refuses `auto`. |
| `src/cli/menu/settings/value-editor.ts:16-18` | `numberProblem` answers anything that is not a number with "Enter a number.", even if a letter got through (pasted). |
| `src/cli/menu/settings/value-editor.ts:48`, `:86-105` | `sandbox.memoryMb`, `pageFileMb` and `agentMemoryHeadroomMb` are a union (`"auto"` or a number), so the menu shows a list with `auto` and "Custom number…". `auto` can be picked there, but after "Custom number…" the same number editor (line 104 → 130) takes digits only. |
| `src/app/features/settings/settings.run.ts:112-117` | `config set sandbox.maxMemoryMb auto` (and the menu/web, which go through the same operation) fails: "auto only works for sandbox.memoryMb" (the 1.38.1 wording fix, `docs/design/fix-vgpu-memory-cap-2026-12.md` point 5). `maxMemoryMb` is `z.number()` only (`src/core/schema/sandbox.ts:48-52`). |
| `web/src/render/InlineField.tsx:257-273` (and `FieldInput.tsx:296-306`) | The web draws a number as Mantine `NumberInput`, which takes no letters. |

So on this PC: `sandbox.maxMemoryMb` (set to 43008 as the 1.38.0 workaround) could not be given `auto` anywhere, and
in the menu the letters were dropped without a word.

### Which settings take "auto" in their schema today

| Setting | Schema | Default | `auto` means |
| --- | --- | --- | --- |
| `sandbox.memoryMb` | `"auto"` or int >= 2048 | `"auto"` | sized from this PC (`decideMemory`, `src/host/launch/wsb-file.ts:75`; with vGPU `vgpuCappedMb`, `src/host/launch/start-retry.ts:30`) |
| `sandbox.pageFileMb` | `"auto"` or int 0-262144 | `"auto"` | fixed file up to the sandbox's RAM, within C: free space |
| `sandbox.agentMemoryHeadroomMb` | `"auto"`, `"none"` or int >= 0 | `"auto"` | larger of 1536 MB and 3 % of the commit limit |
| `toolchains.rust.linkJobs` | `"auto"` or int 1-32 | `"auto"` | see schema |
| many booleans (`toolchains.*.enabled`, databases, pcInstalls) | `true`, `false` or `"auto"` | | already a pick list; works |

Number settings **without** `auto`: `sandbox.maxMemoryMb`, `maxMemoryPercent`, `reserveHostMb`, `sandbox.cpuLimit`
(`"none"` or a number), ports, timeouts, every other `z.number()` leaf.

### The rule (one place, the kernel)

Typing `auto` for a setting means:

- **"value"**: the schema accepts the text `"auto"` → store `"auto"` (as today).
- **"default"**: the schema rejects `"auto"`, and the setting is a number or a choice with an open number (Field kind
  `number`, or kind `enum` whose `open.kind` is `number`) → **reset the setting**: remove it from the file (your file:
  back to the built-in default; a project file: not set, so your own setting applies). Nothing new is written, so
  1.38.x and older read the file unchanged.
- **"none"**: anything else (text, paths, lists, booleans): unchanged behaviour (the value is checked as typed).

No schema changes. `"auto"` is never written for a key whose schema rejects it.

### Code

**`src/app/kernel/fields.ts`** (pure, the web bundle imports it)

```ts
/** What typing "auto" does for a setting: store it, put the default back, or nothing special. */
export type AutoMeaning = 'value' | 'default' | 'none';

export function autoMeaning(node: SchemaNode): AutoMeaning {
  if (node.check('auto') === true) return 'value';
  const editor = node.editor;
  if (editor === 'number') return 'default';
  if (editor === 'union' && node.openOption?.type === 'number') return 'default';
  return 'none';
}

/** Is this text the word auto (any case, spaces around)? */
export function isAutoWord(text: unknown): boolean {
  return typeof text === 'string' && text.trim().toLowerCase() === 'auto';
}
```

- `Field` and `FieldSchema` get one optional property: `autoResets?: boolean` ("typing auto puts the default back").
  `fieldOf` sets it in the `'number'` case and the `'union'` case when `autoMeaning(node) === 'default'`.
- Export both from `src/app/kernel/index.ts`.

**`src/app/features/settings/settings.run.ts`** — `setSettingRun`

- Delete lines 113-117 (the `auto only works` fail).
- Before `valueFor(...)`: `if (isAutoWord(input.value) && autoMeaning(node) === 'default') return resetTo(ctx, input.scope, input.key, true);`
- Move the body of `resetSettingRun` into `function resetTo(ctx, scope, key, typedAuto: boolean)`; `resetSettingRun`
  calls it with `false`. The message when `typedAuto`:
  - your file: `sandbox.maxMemoryMb is auto: its default, 128 GB (131072).`
  - a project file: `sandbox.maxMemoryMb is auto: not set in <file> any more, so your own setting applies.`
- `allowedText` (`fields.ts:260`): when `autoMeaning(node) === 'default'` add `or auto for the default` to the list.

**`src/app/features/settings/auto-values.ts`** (new, Node side, no programs started: `menu-perf` forbids that)

```ts
/** This PC's memory, read once per list (os.totalmem / os.freemem: no program is started). */
export interface MemoryNow { readonly totalMb: number; readonly freeMb: number }
export function memoryNow(): MemoryNow;

/** "128 GB", "1.5 GB", "512 MB" for a value in MB (keys ending in Mb); other numbers as they are. */
export function sizeText(key: readonly string[], value: number): string;

/**
 * How a setting's value reads when auto is involved, or undefined to show the value as usual:
 * - not set, autoResets:            "auto (default: 128 GB)"
 * - sandbox.memoryMb "auto":        "auto (about 42 GB on this PC now)"   decideMemory(...).mb, then vgpuCappedMb with vGPU
 * - any other "auto" value:         undefined (shown as "auto")
 */
export function autoText(s: Setting, value: unknown, set: boolean, config: Config, mem: MemoryNow): string | undefined;
```

`decideMemory(config.sandbox, freeMb, totalMb, null, null)` and `vgpuCappedMb` are pure; import them from
`src/host/launch/index.ts` (add the exports to the barrel if missing). Commit limit is left out on purpose (it needs
HostTools); the word "about" says so.

**`src/app/features/settings/settings.def.ts`**

- `SettingRowSchema` gets `auto: z.string().optional().describe('How the value reads with auto, e.g. "auto (default: 128 GB)"')`.
- `settingItem`: `const shown = row.auto ?? (existing expression)`. `details()` / `webDetails()`: the "Default" line
  shows `sizeText`-style text through the same row field (`Default  128 GB (131072)`); keep it pure by having
  `settingRow` fill a `defaultText?: string` as well. (Both fields optional; old rows still parse.)

**`src/app/features/settings/settings-rows.ts`** — `settingRow(...)` takes one more optional parameter
`mem: MemoryNow = memoryNow()`; `settingRows` reads it once and passes it. Fill `auto` with `autoText(...)` (for the
project scope only when `row.set` is false the row already says "all projects: ..."; use `autoText` for the `yours`
value there).

**Menu, `src/cli/menu/settings/value-editor.ts`**

- `number(path, key, node, current, autoNode = node)`: when `autoMeaning(autoNode) !== 'none'`:
  - `accept`: the digit regex **or** the letters of auto: `/[0-9autoAUTO]/` (with `-`/`.` as today).
  - `hint`: `A whole number: at least 1, or auto for the default (128 GB).` / for a `"value"` union:
    `A whole number: at least 2048, or auto.`
  - `validate`: `isAutoWord(v) ? true : numberProblem(node, v)`.
  - result: `isAutoWord(typed)` → `autoMeaning(autoNode) === 'value' ? { value: 'auto' } : { value: undefined }`.
  `{ value: undefined }` is staged by `SettingsPage.stage` as a reset (`settings-page.ts:281-291`), the same as `r`.
- `custom()` line 104: pass the union node as `autoNode` when it recurses into the open number.
- `initial`: when the row is not set and `autoResets`, start empty (not the default number), so typing `auto` or a
  number is one step.
- Menu row text: `settings-page.ts` `item()` uses `row.auto` like `settingItem` does (`shown(row, …)` → prefer
  `row.auto`).

**Web, `web/src/render/InlineField.tsx` and `FieldInput.tsx`**

- When `field.autoResets` (or the field is an enum that lists `auto`, already fine): next to the `NumberInput` a small
  `Button variant="subtle" size="xs"` labelled `Auto` that calls `onSave('auto')` (InlineField) /
  `onChange('auto')` (FieldInput). The server resets the setting. No text input change.
- The value cell already shows `item.hint`, which now carries `row.auto`.

### Rendered

```
$ sandbox config set sandbox.maxMemoryMb auto
sandbox.maxMemoryMb is auto: its default, 128 GB (131072).

$ sandbox config set sandbox.memoryMb auto
sandbox.memoryMb is "auto".

$ sandbox config set sandbox.vGpu auto
"auto" does not work for sandbox.vGpu: Invalid input: expected boolean, received string
Use true or false.
```

Menu, Settings > Sandbox machine:

```
  Memory                     auto (about 42 GB on this PC now)
  Max memory                 auto (default: 128 GB)
  Max memory percent         auto (default: 90)
  Page file                  auto
```

Editing "Max memory": `A whole number: more than 0, or auto for the default (128 GB).` Typing `auto` and Enter stages
the reset (`*`), Ctrl+S saves.

---

## 2. Recommended settings

### Shape

| Piece | File | What |
| --- | --- | --- |
| Facts about this PC | `src/app/features/settings/recommend-facts.ts` (Node) | `readPcFacts(ctx): PcFacts` |
| The rules | `src/app/features/settings/recommend-rules.ts` (**pure**, no imports from host/cli/fs) | `RULES`, `recommend(config, facts)` |
| Definitions, page | `src/app/features/settings/recommend.def.ts` (pure) | query, operations, `recommendLines` |
| Work | `src/app/features/settings/recommend.run.ts` (Node) | implementations |
| Backup + write | `src/app/features/settings/settings-file.ts` | `ConfigFile.setMany(changes, { backup: true })` |

Register the defs and runs where the other settings ones are (`src/app/features/settings/index.ts`,
`src/app/features/defs.ts`, `src/app/registry.ts`), and add the operations to `settingsView.operations`.

### Facts (`recommend-facts.ts`)

```ts
export interface PcFacts {
  readonly totalMb: number;               // os.totalmem()
  readonly freeMb: number;                // os.freemem()
  readonly commitLimitMb: number | null;  // readHostMemory(ctx.storageRoot)?.commitLimitMb (src/host/life/host-memory.ts:48)
  readonly cores: number;                 // os.cpus().length
  readonly adapters: readonly string[] | null; // readGraphicsAdapters() names (src/host/life/crash-evidence.ts:142); null = could not read
  readonly drives: readonly { drive: string; freeGb: number; totalGb: number }[]; // diskUsage(ctx.storageRoot) (src/core/disk.ts:70), fixed drives only
  readonly dataDrive: string;             // drive of ctx.storageRoot, "C:\\"
  readonly osBuild: string;               // os.release() → "10.0.22631" → "22631"
  readonly engines: { readonly unreal: number; readonly unity: number } | null; // counts from discoverPcInstalls (src/host/pc-installs/discover.ts:77); null on error
}
```

- `readHostMemory` and `readGraphicsAdapters` start a program (~1-2 s each): call them only inside the operation, after
  `io.progress('Looking at this PC…')`, never while a list draws. Both return null/[] in the self-test; tests pass
  `PcFacts` fixtures straight to `recommend`.
- `engines` is only shown in the header line; no rule reads it.

### The rules (`recommend-rules.ts`)

```ts
export interface Recommendation {
  readonly rule: string;          // 'memory-auto' ...
  readonly key: string | null;    // null: advice only (nothing in config.json changes)
  readonly current: unknown;
  /** The new value; undefined = put the default back (the key is removed from the file). */
  readonly to: unknown;
  readonly reason: string;        // one plain sentence, may use the facts
}
export interface Rule {
  readonly id: string;
  readonly key: string | null;
  check(config: Config, facts: PcFacts): Recommendation | null;
}
export const RULES: readonly Rule[];
/** Every rule that fires, in RULES order, minus any that would loosen a protection (see Guard). */
export function recommend(config: Config, facts: PcFacts): Recommendation[];
```

Each rule carries a comment `// Evidence: <file>:<line or section> — <one line>`. Rules (all on your own settings;
a project's `.sandbox-config.json` is never read or written):

| id | Fires when | Recommends | Reason shown (example) | Evidence |
| --- | --- | --- | --- | --- |
| `memory-auto` | `sandbox.memoryMb` is a number | `"auto"` | Fixed above what the PC can keep: "You ask for 56 GB; this PC can keep 50 GB in RAM for the sandbox, so every launch lowers it. auto sizes it from this PC." Otherwise: "auto follows this PC's RAM and, with vGPU, the memory free at launch, so the sandbox always starts." | `wsb-file.ts:46-55` (`residentCapMb`, `cappedMemoryMb`), `start-retry.ts:30`, `fix-vgpu-memory-cap-2026-12.md` (45056 MB refused) |
| `max-memory-default` | `sandbox.vGpu` on, `sandbox.maxMemoryMb` below its default, and it is the limit that decides the size: `decideMemory(config.sandbox, freeMb, totalMb, null, commitLimitMb).limitedBy === 'max'` | default (`to: undefined`) | "This was the workaround for 1.38.0, when vGPU sandboxes would not start. Since 1.38.1 the size follows the memory free at launch and a refused start is retried smaller, so the limit only costs you 8 GB." (the GB = `withoutCommitMb` with the default minus with the current value) | `fix-vgpu-memory-cap-2026-12.md` "Workaround in place (revert once fixed)"; CHANGELOG 1.38.1; `start-retry.ts:14-24` |
| `pagefile-auto` | `sandbox.pageFileMb` is a number | `"auto"` | `0`: "Windows' own paging file is about 1 GB, so big builds run out of memory. auto makes a fixed one up to the sandbox's RAM." A number below the sandbox's RAM: "auto sizes it to the sandbox's RAM within C: free space." A number at or above: no recommendation | `schema/sandbox.ts:64-68`, `docs/configuration.md` (`sandbox.pageFileMb` row), `docs/troubleshooting.md` "Paging file that grows" |
| `headroom-auto` | `sandbox.agentMemoryHeadroomMb` is `"none"` | `"auto"` | "With no backstop, a build that takes the last memory makes Windows inside the sandbox fail instead of the build." | `schema/sandbox.ts:75-80`, `docs/design/memory-gate.md` |
| `pressure-on` | `sandbox.pressureResponse` is false | default (true) | "Builds then slow down when memory runs low instead of the sandbox failing. Nothing is stopped." | `docs/troubleshooting.md` protections table ("on"), `schema/sandbox.ts` pressureResponse |
| `reserve-default` | `sandbox.reserveHostMb` < 4096 | default (8192) | "Your PC keeps only 2 GB for itself while a sandbox runs; with less than 4 GB it can freeze under a big build." | `docs/troubleshooting.md` "Memory sizing"; `wsb-file.ts:46` comment (paging the PC's own memory is what freezes it) |
| `vgpu-off-no-gpu` | `sandbox.vGpu` on, `adapters` was read (not null) and every name matches `VIRTUAL_ADAPTER` (`src/shared/native-tools.ts:55`; export it) or the list is empty | `false` (default, `to: undefined`) | "This PC has no graphics card the sandbox can use, so vGPU only widens what the sandbox can reach." | `schema/sandbox.ts` vGpu description (attack surface); `docs/troubleshooting.md` 1. vGPU |
| `rust-target-auto` | `toolchains.rust.targetDir` is `"shared"` or `"separate"` | `"auto"` (default) | "Rust builds then write through the mapped folder, which is slow and has stalled it under load; auto builds on the sandbox's own disk." | `docs/troubleshooting.md` (Rust builds always go to the sandbox's own disk, `C:\nvm\cargo-target`); schema `toolchains.ts:72` |
| `data-drive-room` (advice, `key: null`) | The data drive has < 30 GB free and another fixed drive has >= 100 GB free | nothing is changed; the item's action is the Data folder move | "Your data folder's drive C: has 18 GB free; F: has 1.4 TB. Moving the data folder there keeps tool installs from filling C:." | `src/host/storage/move.ts:125` (a move needs room), `docs/configuration.md` "Moving later"; 30 GB = the build-disk minimum free (`build-disk-2026-12.md`, not merged; only the threshold is borrowed) |

Exact wording is the implementer's within these meanings; keep each reason one sentence, no setting names in it except
when it names a size.

**Never recommended** (write each as a line in the file's header comment, so nobody adds them):

- `sandbox.vGpu` on, even with a GPU (it widens the attack surface; the owner turns it on per project).
- Defender exclusions, Dev Drive, `github.usePcLogin` (the owner declined them; `held-back-2026-12.md` F12j).
- Anything that loosens a protection (see Guard), any `NEVER_LOOSER` key towards looser, network, clipboard, sharing,
  remote access, mappings, pcInstalls, accounts, secrets, `storage.root` (moved only by the storage flow).
- `sandbox.cpuLimit`, `maxMemoryPercent`, toolchain choices (taste, no evidence).
- Future, once `feat/build-disk` is merged: `storage.buildDisk` on when the data drive has room (that design's
  `minFreeGb`). Not in this change.

**Guard.** `recommend()` drops any recommendation that `loosening()` (`src/app/features/settings/settings-share.ts:195`)
flags when fed `{ changes: [{key, value: to ?? default}], lines: diff lines }` against the current config. A test
checks that no fixture produces one (so a dropped rule is a bug, not silence).

### Definitions (`recommend.def.ts`)

```ts
export const RecommendationSchema = z.object({
  rule: z.string(), key: z.string().nullable(),
  currentText: z.string(),   // "43008", "0", "Off"; sizeText for *Mb
  toText: z.string(),        // "auto", "default (128 GB)", "Off"
  reason: z.string(),
});
const RecommendOutput = z.object({ pc: z.array(z.string()), items: z.array(RecommendationSchema) });

export const listRecommendations = defineQuery({
  id: 'settings.recommendations', title: 'Recommended settings',
  summary: 'what to change for this PC, and why', input: z.object({}), output: RecommendOutput,
  surfaces: { except: { menu: 'Recommended settings shows the list before it asks', web: 'the Recommended settings action shows the list' } },
  cli: { name: 'config', action: 'recommendations', json: true },
});

export const applyRecommendations = defineOperation({
  id: 'settings.recommend', title: 'Recommended settings…',
  summary: 'look at this PC, show what to change and why, and apply what you pick (your old file is kept)',
  input: z.object({
    rules: z.array(z.string()).optional().describe('Only these (the ids in the list)'),
    apply: z.boolean().default(false).describe('Apply every recommendation without asking'),
  }),
  output: z.object({ changed: z.number(), backup: z.string().nullable(), message: z.string() }),
  text: (o) => o.message,
  cli: { name: 'config', action: 'recommend', positional: ['rules'], flags: { apply: { flag: '--apply' } } },
});

export const resetToDefaults = defineOperation({
  id: 'settings.defaults', title: 'Reset to defaults…', access: 'owner',
  summary: 'put one setting, a group, a category or every setting back to its default (your old file is kept)',
  input: z.object({
    scope: ScopeSchema.default('user'),
    key: KeySchema.optional().describe('A setting or a group, e.g. sandbox or sandbox.memoryMb; none = everything'),
    category: z.string().max(40).optional().describe('A category id, e.g. machine'),
  }),
  output: z.object({ changed: z.number(), backup: z.string().nullable(), message: z.string() }),
  text: (o) => o.message,
  cli: { name: 'config', action: 'defaults', positional: ['key'],
         flags: { scope: { flag: '--scope', value: 'user|project' }, category: { flag: '--category', value: 'id' } } },
});
```

(`KeySchema` and `ScopeSchema` come from `settings.def.ts`; export `KeySchema`.) Keep the existing `config reset <key>`
as it is (scripts use it, no prompt, no backup).

### Work (`recommend.run.ts`)

`listRecommendationsRun`: `facts = readPcFacts(ctx)`, `items = recommend(freshConfig(ctx), facts)`, render texts.

`applyRecommendationsRun(ctx, input, io)`:

1. `io.progress('Looking at this PC…')`; facts; `recs = recommend(...)`; keep only `input.rules` when given (an unknown
   id fails: `fail('There is no recommendation "x" for this PC.', 'The list shows the ones there are.')`).
2. None: return `{ changed: 0, backup: null, message: 'Your settings already match the recommendations for this PC.' }`.
3. Log the header (`pc` lines) and the list (format below).
4. Changes = recommendations with a `key`. Advice items are only logged.
5. `input.apply` or `input.rules` given → take all of them. Otherwise
   `io.checklist({ title: 'Apply which?', choices: one per change (value = rule id, label = "<key>  <current> → <to>", description = reason), checked: all, noTerminal: { message: 'Nothing was changed: there is no terminal to ask in.', fix: 'Add --apply to apply all of them, or name the ones you want.' } })`.
   Undefined or empty → `cancelled('Nothing was changed.')`.
6. `ConfigFile.user(ctx.loaded.configPath).setMany(changes, { backup: true })`; problems → `fail('Could not apply: …', 'Nothing was written. Your settings are unchanged.')`.
7. Message: `Changed 2 settings. Your old settings are in C:\Users\you\.agent-sandbox\config.json.bak-20261221-142003. New sandboxes use them.`

`resetToDefaultsRun(ctx, input, io)`:

1. Rows of the scope (`settingRows`); pick: `key` → rows whose id equals it or starts with `key + '.'` (no match →
   `findSetting` error); `category` → rows of that category (unknown → fail listing the ids); neither → all rows.
2. Keep only rows that are set (`row.set`). **Never reset** `storage.root` (it says where the data is; the storage
   flow moves it), any secret field (`row.field.kind === 'secret'` or a map of secrets: they would be lost), or
   anything under `accounts`. When the pick had such rows, log `Kept: storage.root (where your data is), 2 secrets.`
3. None set: `Nothing to reset: these are at their defaults already.`
4. Log `This puts N settings back to their defaults:` and the diff lines (`diffText` from `settings-share.ts`).
5. `io.confirm({ title: 'Reset N settings?', yes: 'Reset', danger: !input.key && !input.category })` (everything is
   danger; `--yes` answers it, as for import). No → `cancelled('Nothing was changed.')`.
6. `files[scope].setMany(rows.map(r => ({ key: r.key, value: undefined })), { backup: true })`; message as above
   (`Reset 3 settings. Your old settings are in …`). Project scope: the backup sits next to `.sandbox-config.json`
   as `.sandbox-config.json.bak-<stamp>`; the message says it can be deleted (no ignore rules are added to the repo).
7. `applyAgentCommandsChange(ctx, scope, key ?? 'agentCommands')` when any reset key starts with `agentCommands`.

### Backup and atomic write (`settings-file.ts`)

`setMany(changes, options: { backup?: boolean } = {}): 'unchanged' | 'saved' | { problems } ` plus a getter
`lastBackup: string | null` (set by the call; or return `{ outcome, backup }` from a new `setManyWithBackup` — pick
one; the plan prefers a new method so `set()` callers are untouched):

```ts
setManyWithBackup(changes): { outcome: SettingsOutcome; backup: string | null }
```

Inside the existing `updateTextFile` callback (it already holds `config.json.lock` and validates the whole result
before writing):

1. Build `text` from `original` as today. A problem → return it; nothing is written, no backup.
2. `text === original` → `'unchanged'`, no backup.
3. Otherwise, if `original !== ''`: `backup = this.file + '.bak-' + stamp()` (`stamp` = local `YYYYMMDD-HHMMSS`;
   if that name exists add `-2`, `-3`), `writeFileAtomic(backup, original)`. If that throws, the error goes up and the
   config file is not touched.
4. Return `{ text, result }`; `updateTextFile` writes `config.json` atomically (`writeFileAtomic`).
5. After the write, prune: keep the newest 5 files whose name matches `^<basename>\.bak-\d{8}-\d{6}(-\d+)?$` in that
   folder; never touch other names (`config.json.bak-1.38`, the owner's workaround backup, must stay).

The file is your own settings on this PC (host only, never mapped into the guest), so no `assertNoLinks` is needed
beyond what `ConfigFile` does today; the backup has the same folder and ACL as `config.json`.

### CLI output (`config recommend`)

```
$ sandbox config recommend
This PC   62 GB RAM, 47 GB free · 24 cores · NVIDIA GeForce RTX 4080 SUPER · Windows build 22631
Disks     C: 120 GB free of 930 GB (your data) · F: 1.4 TB free of 3.6 TB

2 recommendations

  sandbox.maxMemoryMb   43008  →  default (128 GB)
    This was the workaround for 1.38.0, when vGPU sandboxes would not start. Since 1.38.1 the size follows
    the memory free at launch and a refused start is retried smaller, so the limit only costs you 8 GB.

  sandbox.pageFileMb    0  →  auto
    Windows' own paging file is about 1 GB, so big builds run out of memory. auto makes a fixed one up to
    the sandbox's RAM.

? Apply which?
 ◉ sandbox.maxMemoryMb  43008 → default (128 GB)
 ◉ sandbox.pageFileMb  0 → auto

Changed 2 settings. Your old settings are in C:\Users\you\.agent-sandbox\config.json.bak-20261221-142003.
New sandboxes use them.
```

- Header: two aligned labels (`This PC`, `Disks`), values joined by ` · `; GPU = `pickAdapter`-style first real adapter
  (`src/shared/native-tools.ts:62` on names), `no graphics card` when none, left out when not read.
- Each item: key padded to the longest key, `current  →  to` (`→` from `Theme.glyph` if there is one), reason wrapped
  at 100 columns with 4 spaces. Advice items: `  Data folder   C: 18 GB free` then the reason.
- `config recommendations --json` prints the output schema; plain `config recommendations` prints the same list
  without the question.
- No "run this command" lines anywhere; the only fix text is the no-terminal one above.

### CLI output (`config defaults`)

```
$ sandbox config defaults sandbox
This puts 3 settings back to their defaults:
  sandbox.maxMemoryMb  43008 → 131072
  sandbox.vGpu         true → false
  sandbox.cpuLimit     50 → "none"
? Reset 3 settings? (y/N) y
Reset 3 settings. Your old settings are in C:\Users\you\.agent-sandbox\config.json.bak-20261221-142310.

$ sandbox config defaults
Kept: storage.root (where your data is), 2 secrets.
This puts 11 settings back to their defaults:
  ...
? Reset 11 settings? (y/N)
```

### Menu flow

Settings > General, after "Import settings…" (`settings-page.ts` `shareSettingsRows`, same pattern as
`EXPORT_SETTINGS`): two rows, constants `RECOMMEND_SETTINGS = '@recommend-settings'`, `RESET_DEFAULTS = '@reset-defaults'`.

```
  Export settings…            .json
  Import settings…            .json
  Recommended settings…       for this PC
  Reset to defaults…          one category or everything
```

- Description of "Recommended settings…": `Looks at this PC (memory, processors, graphics card, disks) and lists the
  settings worth changing, each with the reason. You pick which to apply; your old file is kept.`
- Enter on it: if the Draft has unsaved changes for your file → notice
  `Save or undo your unsaved changes first.` (warn tone) and stay. Otherwise
  `this.operations.perform(action(applyRecommendations, {}), ['Settings', 'Recommended settings'], (t) => this.busy(t))`.
  The progress line shows "Looking at this PC…", the logged list shows above the checklist dialog (io-menu's
  checklist), and the result message is the notice. The list redraws from the files after it.
- Enter on "Reset to defaults…": same unsaved check, then a choose: every category of the current tab
  (`CATEGORIES` labels) plus `Everything`; then `perform(action(resetToDefaults, { scope, category }))`, or
  `{ scope }` for Everything. The confirm dialog shows the diff lines.
- The existing `r` key on one row stays as it is (staged reset, Ctrl+S saves).
- Both rows exist on the "This project" tab too for Reset (scope project); Recommended is your own settings only.
- `src/cli/menu/coverage-exempt.ts` `config` entry: add `recommend`, `defaults` to the place text if it lists actions.

### Web

- `settingsPage()` (`settings.def.ts`) adds two page actions after import, user scope:
  `action(applyRecommendations, {}, { verb: 'recommend', description: <the menu text> })` and
  `action(resetToDefaults, { scope }, { verb: 'reset', description: 'Put a category or every setting back to its default. Your old file is kept.', fields: [category as an enum of the page's categories, optional] })`.
  The project tab gets only the reset one.
- The checklist and confirm arrive through `QuestionModal.tsx` as for import; nothing new in `web/`.
- Add `listRecommendations` to `settingsView.queries`? No: the operation shows the list (exemption above).

### Tests (critical logic only)

New suite `src/selftest/recommend.test.ts` (add to `src/selftest/index.ts` next to `config`), plus two cases in the
`config` suite. Temp folders only; never `~/.agent-sandbox`; pass explicit config paths.

1. **auto per key** (`config` suite, through `setSettingRun` with a temp config file and a fake IO):
   - `sandbox.memoryMb` `auto` → file has `"memoryMb": "auto"` (or no line, it is the default).
   - `sandbox.maxMemoryMb` 43008 in the file, then `auto` → the key is gone from the file, the rest of the file
     (comments included) is unchanged, message says the default.
   - `sandbox.cpuLimit` 50, then `AUTO ` → gone (`none` default).
   - project scope `sandbox.maxMemoryMb` → removed from the temp `.sandbox-config.json`.
   - `sandbox.vGpu auto` → still fails with "Use true or false." (no reset).
   - `autoMeaning` table over the real `ConfigSchema`: memoryMb/pageFileMb/agentMemoryHeadroomMb `value`,
     maxMemoryMb/reserveHostMb/maxMemoryPercent/cpuLimit `default`, vGpu/storage.root `none`.
2. **rule engine on fixture PCs** (`recommend` suite; `recommend(config, facts)` with `mergeConfig(DEFAULTS, …)`):
   - Owner's PC: 63170 MB, 49152 free, commit 71 GB, vGPU on, `maxMemoryMb` 43008, RTX 4080 SUPER, data on F:
     with 1.4 TB free → exactly `max-memory-default`.
   - 16 GB laptop: `memoryMb` 14336, `pageFileMb` 0, Intel UHD → `memory-auto` (with the "every launch lowers it"
     reason), `pagefile-auto`.
   - Defaults on any fixture → `[]`.
   - vGPU on, adapters `['Microsoft Basic Display Adapter']` → `vgpu-off-no-gpu`; adapters `null` → not.
   - vGPU off with an RTX → nothing about vGPU; `github.usePcLogin` false → nothing about it.
   - Data on C: 18 GB free, D: 500 GB free → `data-drive-room` with `key: null`.
   - Every recommendation from every fixture: `loosening()` returns `[]` for it.
3. **backup then write** (`recommend` suite, on a temp `config.json` with a comment):
   - `setManyWithBackup` with two changes → backup file text equals the original byte for byte; config has both
     changes and keeps the comment.
   - A change that makes the file invalid → `{ problems }`, no backup file, config unchanged.
   - No change → `'unchanged'`, no backup.
   - Seven runs → 5 timestamped backups left, and a pre-made `config.json.bak-1.38` is still there.

No tests for wording, the menu rows or the web button.

### Docs

- `docs/configuration.md` "Your settings": a short paragraph on `auto` (stored where a setting takes it, otherwise
  it puts the default back), `sandbox config recommend`, `config recommendations`, `config defaults`, and that the old
  file is kept as `config.json.bak-<time>` (5 kept).
- `docs/troubleshooting.md` "Sandbox does not start with vGPU" row (if there is one): "Recommended settings puts
  `maxMemoryMb` back once 1.38.1 is in."
- CHANGELOG `1.39.0`: three lines (auto everywhere, Recommended settings, Reset to defaults).
- `config.example.json` unchanged (no new setting).

### Acceptance

1. Menu, Settings > Sandbox machine > Max memory: typing `auto` shows the letters, Enter stages the reset, Ctrl+S
   removes `maxMemoryMb` from `config.json`; the row then reads `auto (default: 128 GB)`.
2. Menu, Memory > Custom number…: typing `auto` stores `"auto"`.
3. `sandbox config set sandbox.maxMemoryMb auto` prints the default and removes the line; 1.38.1 still loads the
   file (`git stash` not needed: the file has fewer keys only).
4. Web Settings: the `Auto` button next to Max memory resets it; the value cell shows `auto (default: 128 GB)`.
5. `sandbox config recommend` on a temp config (`--config <temp>`) with `maxMemoryMb` 43008 and vGPU on lists it,
   asks, applies, prints the backup path; the backup holds the old text.
6. `sandbox config defaults sandbox --config <temp>` asks, resets, backs up; `storage.root` and secrets stay.
7. Menu: "Recommended settings…" and "Reset to defaults…" run end to end in a sandbox with a temp config
   (`--config`); with unsaved changes they refuse with the notice.
8. `npm run build` (commit `schemas/*.json` if they change: they should not), `npm test -- --affected` →
   `ALL TESTS PASSED` (includes `app`, `layout`, `menu-coverage`, `menu-perf`, `config`, `recommend`),
   `npm run lint`, `npm run format:check`.
9. Version bump (minor) in `package.json`, `package-lock.json`, the three `native/csharp/*/AssemblyInfo.cs`,
   `CHANGELOG.md`. No `Co-Authored-By`.

Never run `sandbox launch`, `attach`, `exec` or `stop` for this; never touch the real `~/.agent-sandbox`.
