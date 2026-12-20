# Performance and stability round (plan, 2026-12-20, master 145d75c, v1.35.0)

Four packages for four Sonnet agents working in parallel, one git worktree each. Every item below was checked against
the code at 145d75c; line numbers are from that commit (find the spot by the quoted code if they moved). Read
CLAUDE.md in full before you start: hard rules, layout, coding standard and gotchas all apply. Write exactly what is
specified; where this plan leaves a choice, it says which one to take. If you hit something the plan does not settle,
pick the option that changes the least behaviour and say so in your report.

The theme of this round: **nothing long-lived waits on the shared folders or on a child process.** The sandbox has
crashed from share stalls (bulk I/O on `C:\AgentData` / `C:\Projects`). The session daemon, the memory governor's
reader and the PC-side watcher each run one event loop and still do synchronous file and process work on it, so a
stall in one place freezes memory protection, the heartbeat, the clipboard and port forwards together.

## 1. Already fixed since the audit (do not redo)

| Audit item | Fixed in |
| --- | --- |
| Launch lock per data folder; atomic, locked settings saves | 449afc9 (1.32.0) |
| "Is a sandbox running?" has three answers (unknown when tasklist fails); stale watcher pid | 1.32.0 |
| Memory: live last-resort limit, level rule (10 % / 4 %), "protection is off" shown everywhere | a9d3022 (1.32.0) |
| Auto memory sized from totals, not free RAM; pagefile `auto` | 073d201 (1.31.3) |
| Rust builds on the sandbox disk; paging file leaves C: room; memory log shows share write time | 1.32.0 |
| Web terminal after the first viewer; viewer limits per person; long RPC errors | 1.32.0, 1.33.0 |
| Boot speed packages 0-10 (Claude settings async + incremental, Epic/DirectX in the background, stage 1 async, helpers compiled early, scheduler lock keys and priority, network task and process audit async, daemon answers its first request at once, trust settings, lint rule, toolchain debt) | 1.33.0 - 1.35.0 |
| `putOnPath` per session start is async (`addMachineEnvironmentAsync`) | boot speed 4 |
| Unity Hub address; robocopy that never ran counts as a failure | 3ca2b3c, c1b8828 |
| Migrate self-test wrote the real machine config | 7098d70 |

Still open and NOT in this round (owner decision or outside these folders): see section 3.

## 2. Conventions for every package

- Branch from `master` at 145d75c into your own worktree. Branch names are given per package.
- **Your file list is exclusive.** Edit only the files your package lists (plus new files it names). If you find you
  need another file, do not edit it: write the needed change in your report. Two packages never touch the same file.
- No new suites (`src/selftest/index.ts` is shared): add checks to the suites your package owns.
- No new settings, no `DEFAULTS` / `config.example.json` / schema changes in this round (none of the packages needs
  one). No CHANGELOG, no version bump, no AssemblyInfo: the release agent does those.
- Async conversions keep every exported name and signature that another package's file calls, unless this plan says
  otherwise. Where a sync function becomes fire-and-forget, it returns `void` and never throws or rejects.
- Mapped folders refuse rename-over: to replace a file there, remove (or move aside) first, then rename. Keep the
  existing "aside then rename" patterns.
- Tests use temp folders only (`t.at`, `f.at`). Never the real `C:\AgentData`, `%TEMP%\agent-sandbox`, job objects or
  registry. A live test that starts ptyhost/memgov/jobrun must use a test job name (`Local\AgentSandboxAgentsJobTest-`
  plus something unique).
- **Do not overload the sandbox you run in.** Worktrees live on a mapped share. Never run `npm ci` / `npm install` if
  `node_modules` exists; if it is missing, run it once with `--prefer-offline` and never at the same moment as another
  agent (check `tasklist /FI "IMAGENAME eq npm*"` is empty first). While working run only your suites
  (`npm test -- <suite>[,<suite>]`); run the full `npm test` once at the end.
- Done means: `npm run build`, `npm run lint`, `npm run format:check` pass and `npm test` prints `ALL TESTS PASSED`
  (live suites can flake under load: run a failing live suite once more before calling it real). Commit on your branch
  with a message that says what got faster or steadier; do not push, do not merge.
- Report: files changed, what each change fixes, test names added, anything you could not do, anything needing a real
  PC.

---

## P1. The daemon's loop never waits on the share; memgov never waits on the daemon

Branch `perf/daemon-io`. Size: about 5 hours.

**Goal.** Every timer and request in the session daemon does its file I/O asynchronously, so a stall of `C:\AgentData`
no longer freezes the governor, the heartbeat, requests and the clipboard together; memgov's gate keeps working when
the daemon is slow to read its output. claude-mem is saved incrementally instead of copying the whole store to the
share every 2 minutes.

**Files owned (exclusive):**
- `sandbox/csharp/MemGov.cs`
- `src/shared/io/json.ts`, `src/shared/io/bounded.ts`, `src/shared/io/index.ts`, new `src/shared/io/coalescing-writer.ts`
- `src/shared/channel/run-dir.ts`
- `src/guest/runtime/log.ts`, new `src/guest/runtime/append-file.ts`, `src/guest/runtime/process.ts`
- `src/guest/daemon/daemon.ts`, `src/guest/daemon/state.ts`, `src/guest/daemon/heartbeat.ts`,
  `src/guest/daemon/idle-shutdown.ts`, `src/guest/daemon/clipboard-bridge.ts`
- `src/guest/governor/governor.ts`
- `src/guest/audit/process-audit.ts`
- `src/guest/setup/claude-mem.ts`, new `src/guest/setup/sqlite-snapshot.ts`, new pure `src/guest/setup/save-schedule.ts`
- `src/guest/agents/local-state.ts`
- Tests: `src/selftest/hostile-input.test.ts`, `src/selftest/channel.test.ts`, `src/selftest/clipboard.test.ts`,
  `src/selftest/heavy-load.test.ts`, `src/selftest/layout.test.ts`
- Docs: `CLAUDE.md` (one word added to the list of host-importable guest files, see P1.10), `docs/design/memory-gate.md`
  (status line only)

### P1.1 memgov: output never blocks the gate (`sandbox/csharp/MemGov.cs`)

Today `Emit` (MemGov.cs:386-393) does `lock (OutLock) { Console.Out.WriteLine(json); Console.Out.Flush(); }` on the
calling thread. It is called by the sample loop (:364), and by the gate thread for `hold` (:1207, inside the gate's
handling of a new process), `level` (:1473), `limit` (:1491), `trip` (:1607), `release` (:1703). The Node daemon reads
that pipe on its event loop (governor.ts:60-74). When the daemon's loop is blocked (a synchronous write to a stalled
share), the pipe fills, `WriteLine` blocks while holding `OutLock`, and the gate thread blocks at its next event: the
level rule stops and `ReleaseDue` does not run, so held compilers stay suspended past `MaxHoldMs`.

Write:
- A field `private static readonly BlockingCollection<string> Outbox = new BlockingCollection<string>(OutboxLines);`
  with `private const int OutboxLines = 256;` (`using System.Collections.Concurrent;`).
- `Emit(string json)` becomes: `if (!Outbox.TryAdd(json)) { Interlocked.Increment(ref droppedLines); }` — never
  blocks. A comment: a full outbox means the daemon is not reading; samples and events are dropped, the gate's
  decisions are not.
- A writer thread started in `Main` before the gate thread (`IsBackground = true`), body:
  `foreach (string line in Outbox.GetConsumingEnumerable()) { Console.Out.WriteLine(line); Console.Out.Flush(); }`
  inside `try { ... } catch (Exception) { /* stdout closed: the daemon is gone; Main ends on stdin EOF */ }`.
- `private static int droppedLines;` is only counted (no new event kind: the Node schemas are strict). Remove
  `OutLock` if nothing else uses it.
- At the end of `Main`, after `ResumeAll(); SetCpuRate(100);`, call `Outbox.CompleteAdding();` and give the writer
  `Join(1000)`.

Why: memory protection must not depend on the daemon's event loop. Pitfalls: C# 5 only (no `?.`, no interpolation);
`BlockingCollection` is in .NET 4 (PtyHost.cs already uses it). Test: no automated test can fill a pipe in reasonable
time; the existing memgov live checks in `live-terminal` and `heavy-load` must still pass (they read its output).

### P1.2 Async helpers in shared/io

`src/shared/io/json.ts`: `writeFileAtomic` (:37-55) retries with `pause()` = `Atomics.wait` (:24-26), a synchronous
sleep of up to 1.4 s on the event loop. Add, below the sync ones (keep the sync ones for CLI callers):

```ts
/** writeFileAtomic without blocking: same temp-file + rename, retried with timers instead of a blocking sleep. */
export async function writeFileAtomicAsync(file: string, text: string): Promise<void>
export async function writeJsonAtomicAsync(file: string, value: unknown): Promise<void>
```
Same logic: `assertTestWritable(file)`, `await fs.promises.mkdir(dirname, { recursive: true })`, temp name
`file + '.' + process.pid + '-' + random + '.tmp'` written with `flag: 'wx'`, `fs.promises.rename` retried up to 8 times
on `EPERM`/`EBUSY`/`EACCES` with `await new Promise((r) => setTimeout(r, 50 * attempt))`, temp removed on the final
failure, then rethrow.

`src/shared/io/bounded.ts`: add `readBoundedFileAsync(file, max): Promise<Buffer | null>` and
`readGuestValidAsync(schema, file, max = MAX_MESSAGE_BYTES)` with exactly the semantics of the sync pair (:14-60):
`fs.promises.lstat` not a file -> null; `fs.promises.open(file, 'r')`, `handle.stat()`, refuse `size > max`, read at
most `min(max, size + 4096) + 1` bytes in a loop with `handle.read`, more than the limit -> null, `finally` close.
Omit the `hooks` test seam in the async version.

New `src/shared/io/coalescing-writer.ts`, exported from `src/shared/io/index.ts`:

```ts
/** Writes status files without blocking and in order: one write per file at a time; while one runs, only the newest
 *  waiting text is kept (an older status is never written after a newer one). */
export class CoalescingWriter {
  constructor(private readonly onError: (file: string, error: unknown) => void) {}
  /** Queues `text` for `file`; resolves when this text or a newer one is on disk (never rejects). */
  write(file: string, text: string): Promise<void>
  writeJson(file: string, value: unknown): Promise<void>  // JSON.stringify(value, null, 2) + '\n'
}
```
Implementation: `private readonly files = new Map<string, { running: boolean; next: string | null; waiters: (() =>
void)[] }>()`. `write` sets `next = text`, pushes the resolver, and if not running starts `drain(file)`: loop `while
(entry.next !== null) { const text = entry.next; entry.next = null; const waiters = entry.waiters.splice(0); try { await
writeFileAtomicAsync(file, text) } catch (e) { this.onError(file, e) } waiters.forEach((w) => w()) }`, then delete the
entry. Test (hostile-input): 50 writes of `{n: i}` to one file without awaiting, then await the last: the file holds
`{n: 49}`, no `.tmp` left, and the number of real writes (count via a subclass or a file-change counter) is less than 50.

### P1.3 The run folder read without blocking (`src/shared/channel/run-dir.ts`)

`scan` (:43-54) is `existsSync` + `readdirSync` + a sync read per file; the daemon calls `scanRequests` every 400 ms
(daemon.ts:37) and `readSession` per request (:43). Add (keep the sync methods; the host uses them):
- module function `scanAsync(schema, dir)`: `fs.promises.readdir(dir)` (ENOENT -> empty), same `.tmp` skip, name regex,
  `MAX_SCAN_FILES` cap, `readGuestValidAsync` per file.
- methods `scanRequestsAsync()`, `readSessionAsync(id)`, `readSandboxStatusAsync()`.
Test (channel): a run folder with one valid request, one bad name and one invalid JSON gives the same `valid`/`invalid`
split from `scanRequests()` and `scanRequestsAsync()`; a missing folder gives empty lists from both.

### P1.4 The guest log writes in batches, off the loop (`src/guest/runtime/log.ts`, new `append-file.ts`)

`append` (log.ts:55-62) does `fs.appendFileSync(logFile, ...)` for every line: an open-write-close on the mapped
`C:\AgentData\logs` per line, in the boot and the daemon.

New `src/guest/runtime/append-file.ts`:

```ts
/** A log file appended to in batches without blocking; lines keep their order; whatever is still queued when the
 *  process exits is written synchronously. */
export class AppendFile {
  constructor(private readonly file: string, private readonly maxQueuedBytes = 4 * 1024 * 1024) {}
  append(text: string): void
  /** Writes what is queued now, synchronously (process exit). */
  flushSync(): void
}
```
- `append`: push to `queue: string[]`, add to `queuedBytes`; when over `maxQueuedBytes`, drop the oldest entries until
  under half of it and count them in `dropped`; if not `writing`, start `void this.drain()`.
- `drain`: `writing = true`; loop while the queue is not empty: `chunk = (dropped ? '[' + dropped + ' log lines dropped
  while the log folder did not answer]\n' : '') + queue.splice(0).join('')`, reset counters, `await
  fs.promises.appendFile(this.file, chunk)` in try/catch (a failure drops the chunk: logging never breaks the run, say
  so in the comment); `writing = false`.
- `flushSync`: `if (queue.length) try { fs.appendFileSync(file, queue.splice(0).join('')) } catch { /* exiting */ }`.
  Note in the file header that a batch already handed to the OS may land after this (acceptable at exit).
- Per batch the file is opened and closed (no handle kept open: other processes read and rotate these logs).

`log.ts`: `const out = new AppendFile(logFile); process.on('exit', () => out.flushSync());` and `append` becomes
`const lines = fileLines(...); if (lines.length) out.append(lines.join('\n') + '\n');`. Keep the import-time
`fs.mkdirSync(logsDir)` (log.ts:9). Nothing else in log.ts changes.

### P1.5 The daemon loop (`src/guest/daemon/daemon.ts`)

Today `start()` (:26-34) runs a synchronous `tick()` every 400 ms; `tick` scans run\requests and claims files with
`rmSync`, and every 120 s runs `saveClaudeMem` and `saveLocalState` synchronously (:52-60).

Write:
- `start(): void { void this.loop(); }` and `private async loop(): Promise<void>`: `for (;;) { try { await this.tick() }
  catch (e) { warn('daemon loop: ' + errMsg(e)) } await sleep(POLL_MS) }` (`sleep` = a local
  `(ms) => new Promise<void>((r) => setTimeout(r, ms))`). One tick at a time: a slow scan delays the next, never
  overlaps it.
- `private async tick(): Promise<void>`: `const { valid, invalid } = await run.scanRequestsAsync();` invalid files
  removed with `await fs.promises.rm(file, { recursive: true, force: true })` in try/catch (warn as `safely` does);
  for each valid request: `await fs.promises.rm(run.requestFile(req.id), { force: true })` (try/catch), then
  `if (await run.readSessionAsync(req.id)) continue;` then the unchanged fire-and-forget `this.handle(...)`. The live
  folders and the 120 s block stay as they are (they become non-blocking through P1.8, P1.9 and P2.6).
- **Loop-lag evidence** (so the gains can be measured and the next stall is named): `private watchLag(): void` called
  from `start()`: `setInterval` every 1000 ms (unref) comparing `Date.now()` to the expected time; when the drift is
  over 2000 ms, `record('daemon: the event loop was blocked for ' + seconds.toFixed(1) + ' s')` (`record` from
  runtime/log.ts: file only). Constants `LAG_CHECK_MS = 1000`, `LAG_REPORT_MS = 2000`.

### P1.6 Responses, statuses, heartbeat and governor files through `CoalescingWriter`

- `state.ts` (:31-46): one module-level `const writer = new CoalescingWriter((file, e) => warn('Could not write ' +
  file + ': ' + errMsg(e)));`. `tryWrite(file, value)` becomes `void writer.writeJson(file, value);`. `respond` and
  `saveStatus` keep their `void` signatures; nothing new is exported.
- `heartbeat.ts` (:46-56): `writeBeat(false)` from the interval goes through its own `CoalescingWriter` (a beat waiting
  behind a stalled one is replaced by the newer one). `markEnding()` stays synchronous `writeJsonAtomic` (the process
  exits right after it). `buildHeartbeat` unchanged.
- `governor.ts`:
  - `notify` (:173-179) and `saveStatus` (:180-186) use one `CoalescingWriter` (`writer.write(run.noticeFile, text)`,
    `writer.writeJson(run.pressureFile, status)`), errors reported with the same warn texts.
  - `appendToMemoryLog` (:120-135) does `readdirSync(logs)` and `appendFileSync` per line. Replace with a small class in
    the same file:
    `class MemoryLog { append(line: string): void }` that keeps the newest `memory-YYYYMMDD-HHMMSS.log` name, looked
    up with `fs.promises.readdir` at most once per 60 s (`NAME_REFRESH_MS = 60000`); lines arriving before the first
    lookup finishes wait in an array (at most 100, older dropped); each line is appended with `await
    fs.promises.appendFile(file, stamp + ' | ' + line + '\r\n')` one after another (a promise chain, order kept). No
    handle is kept open: SandboxTools appends to the same file. Errors ignored with the existing comment.

### P1.7 Idle shutdown asks without blocking and sees the boot's background work (`idle-shutdown.ts`)

Today (:20-38) `idle()` is `!this.busy() && run.scanRequests().valid.length === 0` (sync on the share), the boot's
background work (Visual Studio, Unity, Unreal installs; `background` in sandbox.json) is ignored, and the saves before
`shutdown` are the synchronous ones.

Write:
- `private async idle(): Promise<boolean>`: `if (this.busy()) return false; const status = await
  run.readSandboxStatusAsync(); if ((status?.background ?? []).some((w) => w.state === 'running')) return false; return
  (await run.scanRequestsAsync()).valid.length === 0;`
- `check(): void` stays the public signature: `void this.checkNow()`; `private async checkNow()`: same guards, `if
  (!(await this.idle())) return;` then `setTimeout(() => void this.shutDown(), GRACE_MS)`.
- `private async shutDown()`: `if (!(await this.idle())) return;` log the line, `safely('heartbeat', markEnding)`,
  `await Promise.all([flushClaudeMem(), flushLocalState()])` (P1.8, P1.9), then `await flushAccounts(true)` raced
  against a 30 s timer (`FLUSH_LIMIT_MS = 30000`: an adapter that never answers must not keep the sandbox up), then a
  last `if (!(await this.idle())) return;` and `spawnSync(SYSTEM.shutdown(), ['/s', '/t', '5'], ...)` as today (this
  file is in `BLOCKING_ALLOWED`; it ends the machine).
- The `busy` callback comes from sessions.ts (P2 adds running `exec` commands to it); the constructor is unchanged.

### P1.8 claude-mem saved incrementally and consistently (`src/guest/setup/claude-mem.ts`)

Today `saveClaudeMem` (:113-144), called every 120 s by the daemon (daemon.ts:54), at each agent session end
(sessions.ts:519) and at idle shutdown: whenever any `.db`/`-wal` size or mtime moved (always, while claude-mem is in
use), it copies the WHOLE live folder (`~\.claude-mem`: SQLite plus the Chroma vector store, often hundreds of MB)
synchronously with `copyTreeTolerant` into `<stateDir>\claude-mem.incoming` on the mapped share, then swaps folders.
The `.db` and `-wal` are copied one after the other while the writer runs, so the pair can be torn (audit 08, "claude-mem
is saved by copying the whole store every 2 minutes").

New design (exactly this):
1. **When.** New pure file `src/guest/setup/save-schedule.ts` (no imports except types):
   ```ts
   export const MAX_UNSAVED_MS = 10 * 60 * 1000;
   export interface SaveState { readonly saved: string | null; readonly seen: string | null; readonly savedAt: number }
   /** Save when the databases changed and have been quiet since the last look, or when the last save is 10 min old,
    *  or when forced (session end, shutdown); never when nothing changed since the last save. */
   export function shouldSave(s: SaveState, fingerprint: string, now: number, force: boolean): boolean
   ```
   Rule: `fingerprint === s.saved` -> false; `force` -> true; `fingerprint === s.seen` -> true; `now - s.savedAt >=
   MAX_UNSAVED_MS` -> true; else false. After every look the caller sets `seen = fingerprint`; after a save `saved =
   fingerprint, savedAt = now`. Initial state: `{ saved: null, seen: null, savedAt: Date.now() }` (the store was just
   restored at boot).
2. **Snapshot on the sandbox's own disk.** `snap = path.join(localDir, 'claude-mem-snapshot')` (kept between saves).
   `await heavy.run(() => robocopyAsync(local, snap, { mirror: true, exclude: SKIP_FILES, threads: 4 }))` where
   `SKIP_FILES = ['*.db', '*.db-wal', '*.db-shm', '*.sqlite', '*.sqlite-wal', '*.sqlite-shm', '*.sqlite3',
   '*.sqlite3-wal', '*.sqlite3-shm', '*-journal', '*.pid', '*.lock', '*.incoming', '*.previous']` (the last two keep
   step 5's transient files from being purged by the mirror). Then every SQLite database under `local`
   (`/\.(db|sqlite3?)$/i`, found with an async walk) is written into the same relative path under `snap` by
   `snapshotDatabase(source, target)` (P1.10). When it returns `'unavailable'` (no `node:sqlite` backup), copy the
   database and its `-wal` (if any) with `fs.promises.copyFile` (today's behaviour, logged once per process).
3. **Check.** `looksLikeSqlite(path.join(snap, 'claude-mem.db'))` (keep the existing helper, async variant) — if it is
   not SQLite, warn as today and stop (never replace the store with a damaged copy).
4. **Mirror to the share, incrementally.** `await heavy.run(() => robocopyAsync(snap, store, { mirror: true, exclude:
   SKIP_FILES, threads: 4 }))`: only changed non-database files travel; robocopy leaves excluded destination files
   alone (verify with the test in P1.11 — if robocopy purges excluded files on /MIR, use `/E` plus a separate
   async walk that deletes store files not in snap, excluding the database patterns, and say so in the report).
5. **Databases into the store one by one, never torn.** For each database file `rel` in snap (plus `rel-wal` when it is
   there in the fallback): (a) `fs.promises.rm` of `store/rel-wal` and `store/rel-shm` when snap has no `-wal` for it
   (a stale `-wal` beside a new database would be replayed into it); (b) copy `snap/rel` to `store/rel.incoming`;
   (c) remove `store/rel.previous`, rename `store/rel` to `store/rel.previous` if it exists; (d) rename
   `store/rel.incoming` to `store/rel` (on failure rename `.previous` back and rethrow); (e) remove `store/rel.previous`.
6. **Backups.** Before step 5, at most once per 6 hours (`BACKUP_EVERY_MS`, unchanged), copy the store's current
   database files (only them) into `<store>.backups/<Date.now()>/<rel>`; keep the newest 3 (`MAX_BACKUPS`). The
   restore path (`restoreClaudeMem`, :23-48) already copies a backup folder over a damaged store; it keeps working with
   database-only backups (claude-mem rebuilds its vector index from the database).
7. **Restore leftovers.** In `restoreClaudeMem`, before the existing checks: for each `*.previous` file in the store
   whose base name is missing, rename it back; delete `*.incoming` files. Keep the existing folder-level `.previous`
   handling (stores written by older versions).

Exports (the callers in daemon.ts, sessions.ts and idle-shutdown.ts must not change shape):
- `saveClaudeMem(): void` — fire-and-forget: starts `saveNow(false)` unless one runs (then sets `again = true` and the
  running save runs once more when done); never throws; errors are warned with the existing texts.
- `flushClaudeMem(): Promise<void>` — waits for a running save, then `saveNow(true)`; never rejects.
- `restoreClaudeMem(): Promise<void>` unchanged in signature.
The fingerprint walk (:50-68) becomes async (`fs.promises.readdir`/`stat`) and runs on `local` (the sandbox's disk).

### P1.9 Agent databases saved without blocking (`src/guest/agents/local-state.ts`)

Today `saveLocalState` (:285-311) runs `held()` (:212-219: one synchronous `tasklist` per process image, e.g. 3 for
OpenCode) and synchronous copies to the share, every 120 s and at each session end.

Write:
- `held` becomes `async heldBy(images: readonly string[]): Promise<Set<string>>` that runs ONE `execOutputAsync(
  SYSTEM.tasklist(), ['/NH', '/FO', 'CSV'])` per save and returns the lower-case image names present. `saveNow` checks
  each state against that set.
- `copyFiles`, `swapIn`, `fingerprint`, `databaseFiles`, `looksLikeSqlite` used by the save path get async twins
  (`fs.promises`); the boot path (`restoreLocalState`, `adoptLegacy`, `resetMachineBound`, `codexBootConfig`,
  `opencodeBootConfig`) stays synchronous (boot entry points, not on a timer).
- `snapshotWhileRunning` (:240-279) uses `snapshotDatabase` from the new `sqlite-snapshot.ts` instead of its inline
  `import('node:sqlite')` code (same behaviour, one implementation).
- Exports: `saveLocalState(): void` (fire-and-forget, one at a time, `again` flag as in P1.8) and
  `flushLocalState(): Promise<void>`.
- The `BLOCKING_DEBT` entry for this file in `eslint.config.mjs` belongs to P2's file; do not edit it. Before your
  final commit, delete that line locally, run `npm run lint`, confirm no error in `local-state.ts`, then restore the
  line (`git checkout eslint.config.mjs`). Say in your report that the line can go once P1 and P2 are merged.

### P1.10 SQLite snapshots in one place (new `src/guest/setup/sqlite-snapshot.ts`)

```ts
/** A consistent copy of a SQLite database that may be in use, with SQLite's online backup (node:sqlite). 'unavailable'
 *  when this Node has no backup API (the caller then falls back). */
export async function snapshotDatabase(source: string, target: string): Promise<'done' | 'unavailable'>
```
Body: `const sqlite = await import('node:sqlite').catch(() => null); if (!sqlite || typeof sqlite.backup !== 'function')
return 'unavailable';` then `await fs.promises.mkdir(dirname(target))`, remove `target`, open `new
sqlite.DatabaseSync(source, { readOnly: true })`, `await sqlite.backup(db, target)`, `finally db.close()`. Exactly the
calls `local-state.ts:258-264` makes today.

`save-schedule.ts` is pure: add `'guest/setup/save-schedule.js'` to `PURE_GUEST` in `src/selftest/layout.test.ts` and
to the list of host-importable guest files in CLAUDE.md ("Host code and tests may import only these guest files: ...").

### P1.11 Small ones

- `src/guest/runtime/process.ts` `robocopyAsync` (:283-310): add options `exclude?: readonly string[]` (appended as
  `'/XF', ...exclude`) and `threads?: number` (replaces `/MT:16` in the first pass; default 16; the second pass stays
  `/MT:1`). On non-Windows, `exclude` filters with a simple glob-to-regex of the patterns in `fs.promises.cp`'s
  `filter`. Do not change the sync `robocopy`.
- `src/guest/daemon/clipboard-bridge.ts`: `take()` (:52-57) calls `takeClipboardFile` (sync read + delete on the share)
  every 250 ms. First `try { await fs.promises.stat(this.o.run.clipboardToSandboxFile) } catch { return false; }`, so
  the synchronous take only runs when the PC actually sent something. `changed()` (:60-70) writes with the sync
  `writeJsonAtomic`: make it start `void this.send(file)` that awaits `writeJsonAtomicAsync` with the same silent
  catch. `openHelper()` (:85-101): when `this.o.open()` returns null, schedule a retry exactly like the exit path
  (`ends++`, `REOPEN_MS`, `MAX_REOPENS`), with the log line `'Clipboard: the helper did not start (' + this.ends +
  ').'` (audit 08 LOW: "never retries a helper that failed to open"). The file must stay pure (it is in PURE_GUEST).
- `src/guest/audit/process-audit.ts` (:99-104): the `fs.writeFileSync` of each `.jsonl` becomes `await
  fs.promises.mkdir(run.auditDir, { recursive: true })` + `await fs.promises.writeFile(...)` inside the already async
  `pass`.
- `docs/design/memory-gate.md` line 3: `Status: planned.` becomes `Status: built.` and nothing else.

### P1 tests

- `hostile-input`: `writeFileAtomicAsync` writes and replaces a file, leaves no `.tmp`; `readGuestValidAsync` refuses a
  link, an oversize file and invalid JSON like the sync one; the `CoalescingWriter` check from P1.2.
- `channel`: the sync/async scan equality check from P1.3.
- `clipboard`: with the fake helper, `open` returning null the first time schedules a reopen (use the existing fake
  timer pattern of the suite or a short `REOPEN_MS` passed in options — if the class has no seam, add an optional
  `reopenMs` to `GuestBridgeOptions`, default `REOPEN_MS`); a missing to-sandbox file makes `take()` return false
  without calling `takeClipboardFile` (spy by planting nothing and asserting no error).
- `heavy-load`: `shouldSave` table: unchanged -> false; changed once -> false; same changed print twice -> true; changed
  every look for 10 min -> true at 10 min; forced -> true; forced but unchanged since the save -> false.
- `heavy-load` (live, Windows only, skipped elsewhere like the suite's other live checks): `robocopyAsync` with
  `{ mirror: true, exclude: ['*.db'] }` from a temp source to a temp target that holds `extra.db` and `extra.txt`:
  `extra.txt` is removed, `extra.db` is kept. This decides P1.8 step 4.

### P1 acceptance

- Build, lint, format, `npm test` as in section 2.
- `grep -n "Sync(" src/guest/daemon/daemon.ts src/guest/daemon/heartbeat.ts src/guest/daemon/state.ts` shows only
  `markEnding`'s write; `src/guest/setup/claude-mem.ts`'s save path has no `*Sync` call and no `copyTreeTolerant`.
- In a dry-run guest boot (`guest-boot` suite) nothing in the output changes.
- Report the measured `daemon: the event loop was blocked` lines from the `live-daemon` suite's daemon log (there
  should be none).

### P1 pitfalls

- `no-floating-promises` is on: every fire-and-forget is `void ...` with its own catch.
- `log.ts` is imported by every guest file: `append-file.ts` imports only `node:fs`.
- `markEnding` must stay synchronous; `process.exit` follows it.
- The claude-mem snapshot folder lives on `localDir` (`C:\nvm`), never on `stateDir` (mapped).
- `heavy` (`runtime/pools`) must not be acquired while another pool is held: the save is called from the daemon tick
  and session end, which hold none.
- Do not change `copyTreeTolerant` (shared/io/copy-tree.ts); it is no longer used by claude-mem, but other code may use it
  (grep before removing anything: if nothing else imports it, leave it anyway — not your file).

---

## P2. Session starts, `exec` and hooks never block the daemon; `exec` runs under memory protection

Branch `perf/daemon-children`. Size: about 5 hours.

**Goal.** No session start, project provisioning, exec or live-folder request runs a synchronous PowerShell, `reg`,
csc or bind helper on the daemon's loop; `sandbox exec` commands join the agents' job (governor, gate and backstop
apply to them), a timed-out exec is always answered and its tree ended, and idle shutdown waits for running execs.

**Files owned (exclusive):**
- `src/guest/setup/environment.ts`, `src/guest/setup/hooks.ts`
- `src/guest/daemon/sessions.ts`, `src/guest/daemon/exec.ts`, `src/guest/daemon/project-provisioner.ts`,
  `src/guest/daemon/live.ts`, `src/guest/daemon/live-folders.ts`, `src/guest/daemon/clipboard.ts`
- `src/guest/sessions/pty-host.ts`
- `src/guest/runtime/csc.ts`, new `sandbox/csharp/JobRun.cs`
- `eslint.config.mjs`
- Tests: `src/selftest/live-daemon.test.ts`, `src/selftest/live-folders.test.ts`, `src/selftest/support/live.ts`

### P2.1 The registry PATH read asynchronously (`src/guest/setup/environment.ts`)

`withRegistryPath` (:188-206) runs two synchronous `reg query` processes (`registryPath`, :181) for every session start
(sessions.ts:179) and every exec (exec.ts:29).

Write:
- Extract the merge into a module function `mergeRegistryPath(env: NodeJS.ProcessEnv, registry: string):
  NodeJS.ProcessEnv` (the body of the `try` today, from `const runner = ...` to the return).
- `export async function withRegistryPathAsync(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv>`: same guard
  (`!isWin || dryRun || testMode` -> `env`), `const [machine, user] = await Promise.all([registryPathAsync(MACHINE...),
  registryPathAsync(USER...)])` with `registryPathAsync = async (key) => parseRegPath(await
  execOutputAsync(SYSTEM.reg(), ['query', key, '/v', 'Path']))`, then `mergeRegistryPath(env, expandVars(machine + ';'
  + user, env))`; same warn text on failure.
- Delete `withRegistryPath` and `registryPath` (their only callers are sessions.ts and exec.ts, changed below; grep to
  confirm). Do not cache the PATH: the boot process changes the machine PATH while background installs finish.
- The sync `addMachineEnvironment` stays (sbx-db and github-token use it); this file stays in `BLOCKING_DEBT`.

### P2.2 Session starts (`src/guest/daemon/sessions.ts`)

- :179 `...withRegistryPath(env),` -> `...(await withRegistryPathAsync(env)),` (inside the async `launchPtyHost`).
- :518 `else safely('post-agent hooks', () => runHooks('post-agent', process.env));` -> `else void
  runHooksAsync('post-agent', process.env).catch((e: unknown) => warn('post-agent hooks failed: ' + errMsg(e)));` (a
  hanging post-agent hook froze the whole daemon). Remove the `runHooks` import.
- :260 `new IdleShutdown(() => this.live.size > 0 || this.starting > 0)` -> `... || this.starting > 0 ||
  runningExecs() > 0)` (`runningExecs` from exec.ts, P2.3).
- `saveClaudeMem` / `saveLocalState` calls (:519-520) stay exactly as they are (P1 makes them non-blocking and keeps
  their `void` signatures).

`src/guest/setup/hooks.ts`: `runHooksAsync(stage, env, target: HookTarget)` gets the default `target: HookTarget =
BOOT` (same as `runHooks`). Nothing else changes (no timeout: see Proposals).

### P2.3 `exec`: in the agents' job, always answered, counted (`src/guest/daemon/exec.ts`)

Today (:22-59): plain `spawn(SYSTEM.cmd(), ...)` from the daemon (outside the agents' job: no governor, gate or
backstop); the timeout (:44) kills only `cmd.exe`, and the response is written in `close`, which never fires while a
grandchild holds the pipes, so a timed-out exec is never answered and its tree keeps running (audit 08, two HIGH
findings).

New C# helper `sandbox/csharp/JobRun.cs` (C# 5, Allman, `NativeMethods` nested class with `SetLastError = true`,
failures as `Win32Exception`, named constants, handles closed in `finally`), registered in `src/guest/runtime/csc.ts`
`SOURCES` as `jobrun: ['JobRun.cs']`:
- File header: `// JobRun.exe: runs one command line inside the agents' job object (Local\AgentSandboxAgentsJob), so
  memgov's governor, gate and the job's memory limit cover it (the daemon's exec requests).`
- Job name: `PTYHOST_JOB_NAME` from the environment when it starts with `Local\AgentSandboxAgentsJobTest`, else
  `Local\AgentSandboxAgentsJob` (the same rule as PtyHost.cs:1927-1931).
- `jobrun --in-job`: prints `yes` or `no` (is the current process in that job: `OpenJobObjectW(JOB_OBJECT_QUERY)` +
  `IsProcessInJob(GetCurrentProcess(), job, out bool)`; a job that does not exist prints `no`), exit 0. For the test.
- `jobrun <command line>`: the child's command line is the rest of `Environment.CommandLine` after the program token
  (skip a leading quoted token up to its closing quote, or an unquoted token up to the first space, then the
  whitespace after it). Open the job with `OpenJobObjectW(JOB_OBJECT_ASSIGN_PROCESS | JOB_OBJECT_QUERY, false, name)`;
  when it does not exist, `CreateJobObjectW(IntPtr.Zero, name)` (it never sets limits: memgov re-applies the job's
  limit every 5 s). `CreateProcessW(null, commandLine, ..., bInheritHandles: true, CREATE_SUSPENDED, IntPtr.Zero,
  null, ref startupInfo, out pi)` with `STARTF_USESTDHANDLES` and the three `GetStdHandle` handles;
  `AssignProcessToJobObject(job, pi.hProcess)` — on failure write one line to stderr `jobrun: not in the agents' job
  (error N)` and go on; `ResumeThread`, `WaitForSingleObject(INFINITE)`, `GetExitCodeProcess`, return that code.
  When the job cannot be opened or created, run the command anyway with the same stderr line. Exit 127 with a usage
  line when there is no command line.

`exec.ts` becomes:
- `let running = 0; export function runningExecs(): number { return running; }`
- `export async function execCommand(req): Promise<void>` (daemon.ts calls it through `Promise.resolve(...)` already).
- `const env = await withRegistryPathAsync(provisioner.provisionedFor(req.cwd)?.env ?? process.env);`
- `const line = 'chcp 65001>nul & ' + req.command.map(quoteForCmd).join(' ');`
- When `isWin && session.pressureResponse !== false`: `const jobrun = await ensureCompiledAsync('jobrun').catch(() =>
  null);` If it is there: `spawn(jobrun, ['"' + SYSTEM.cmd() + '" /d /s /c "' + line + '"'], { cwd, env, windowsHide:
  true, windowsVerbatimArguments: true })`. Otherwise (governor off, or the helper did not build): today's `spawn(
  SYSTEM.cmd(), ['/d', '/s', '/c', '"' + line + '"'], ...)`.
- `running++` after spawn; one `finish(result)` function guarded by `let answered = false` that clears the timer,
  `running--`, and `respond(...)`; `close` and `error` call it.
- Timer: `setTimeout(() => void stopTree(), ...)` where `stopTree` runs `await execResultAsync(SYSTEM.taskkill(),
  ['/T', '/F', '/PID', String(child.pid)], { timeout: 15000 })` (when `child.pid` is set), destroys
  `child.stdout`/`child.stderr`, then `finish({ ok: false, message: 'stopped after ' + req.timeoutSeconds + ' s',
  exitCode: -1, stdout: cap(output.stdout), stderr: cap(output.stderr) })`.
- `close` with `code === null` (killed from elsewhere) answers `'stopped'`, exit -1.

### P2.4 Project provisioning (`src/guest/daemon/project-provisioner.ts`)

:140 `addMachineEnvironment(tools.vars, [...tools.prepend, ...tools.append], true);` (a synchronous PowerShell, about 1 s,
in the daemon for each project registered after boot) -> `await addMachineEnvironmentAsync(...same arguments...)`. The
`writeFileSync` calls (:51-66, :137) write small files to the sandbox's own disk; leave them.

### P2.5 Helpers compiled without blocking (`pty-host.ts`, `clipboard.ts`, `live.ts`)

- `pty-host.ts`: delete `ensurePtyHost` (:10-12). `endLeftoverTree(id, exe = ensurePtyHost())` (:102) -> `async
  function endLeftoverTree(id: string, exe?: string): Promise<string | null>` with `const helper = exe ?? await
  ensurePtyHostAsync();` (today a leftover tree at daemon start compiled ptyhost synchronously before the first
  request). Callers in sessions.ts already treat it as a promise.
- `clipboard.ts`: `openHelper` (:15-17) calls the sync `ensureCompiled('clipboardbridge')`. Keep `openHelper(): ...
  | null` synchronous (its interface belongs to clipboard-bridge.ts, P1's file): a module variable `let helperExe:
  string | null = null;` set in `startClipboardBridge` from `await ensureCompiledAsync('clipboardbridge')`; `openHelper`
  returns null when it is null (after starting `void ensureCompiledAsync(...).then((exe) => (helperExe = exe)).catch(()
  => undefined)` so a later reopen finds it). P1 makes the bridge retry a null open.
- `live.ts`: `bindMount` (:23-30) is `spawnSync(ensureCompiled('bindmount'), ...)` with a 30 s timeout, called up to 20
  times per request by `mapWithRetry`. Make `bindMount` async: `const exe = await ensureCompiledAsync('bindmount');
  return (await execResultAsync(exe, args, { timeout: BIND_TIMEOUT_MS })).status;`. `realBind`'s three methods return
  `Promise<number>`.

### P2.6 Live folders handler async (`src/guest/daemon/live-folders.ts`)

- `BindPort` (the `map`, `unmap`, `mapped` members) returns `Promise<number>`; every call site awaits
  (`mapWithRetry` :180-189 and the unmap / mapped paths; `reapply` becomes `async reapply(): Promise<number>` and
  `startLiveFolders` in live.ts awaits it).
- `tick(): void` keeps its signature (daemon.ts calls it): it starts `void this.pass()` unless a pass is running
  (`private scanning = false`). `pass()` does what `tick` does today with `fs.promises` (`readdir`, `lstat`,
  `readFile`, `rm`), and returns at once when no key was set (`private keyed = false`, set true by `setKey` with a valid
  key, or by `read()` finding a stored key): with the feature off the daemon no longer lists `run\live` every 400 ms.
- State file reads/writes (`read`, `save`) are on the sandbox's own disk (`C:\ProgramData\AgentSandboxDaemon`); they may
  stay synchronous.

### P2.7 Lint debt and test isolation

- `eslint.config.mjs` `BLOCKING_DEBT` (:41-57): delete the entries `src/guest/daemon/clipboard.ts`,
  `src/guest/daemon/exec.ts`, `src/guest/daemon/live.ts`, `src/guest/daemon/project-provisioner.ts`,
  `src/guest/daemon/sessions.ts`, `src/guest/sessions/pty-host.ts`. Do not touch any other entry (P1's
  `local-state.ts` line is removed after both merge). `npm run lint` must pass.
- `src/selftest/support/live.ts` `startDaemon` (:157-168): the test daemon's sessions and its governor used the REAL
  agents' job of the sandbox running the tests (PTYHOST_BACKSTOP_MB is set by `memoryEnv`, and memgov opens the job by
  name). Add to `env`: `PTYHOST_JOB_NAME: jobName, MEMGOV_JOB_NAME: jobName` with `const jobName =
  'Local\\AgentSandboxAgentsJobTest-' + process.pid + '-' + path.basename(data);`.

### P2 tests (`live-daemon`, `live-folders`)

- `live-daemon`, section "exec and requests": (1) the existing echo check still passes; (2) a second exec runs the
  compiled helper's `--in-job` mode: find `jobrun-*.exe` in `path.join(os.tmpdir(), 'agent-sandbox')` (newest), exec
  `[thatPath, '--in-job']`, expect stdout `yes` (the test job from P2.7); (3) an exec of `['ping', '-n', '30',
  '127.0.0.1']` with `timeoutSeconds: 2` is answered within 15 s with `ok: false`, message starting `stopped after 2 s`
  and `exitCode: -1`.
- `live-folders`: the fakes' `map`/`unmap`/`mapped` return promises; every existing check still holds; a new check: a
  handler with no key ignores a planted file in `run\live` (it is still there after a tick and a short wait).

### P2 acceptance

- Build, lint (with the six entries gone), format, `npm test`.
- `grep -rn "ensureCompiled(\|spawnSync\|withRegistryPath(\|addMachineEnvironment(" src/guest/daemon src/guest/sessions`
  finds only `idle-shutdown.ts`'s shutdown call.

### P2 pitfalls

- With `windowsVerbatimArguments: true` Node writes the program path itself, then your one argument as it is: pass
  only the child's command line (quoted cmd.exe path, `/d /s /c "..."`). JobRun's token skipping must handle both a
  quoted and an unquoted program path.
- A process can join a second job only within the same nesting tree. The daemon's children are all in the daemon's own
  job (libuv), as ptyhost is, so JobRun's child can join the agents' job. If `AssignProcessToJobObject` fails in the
  live test, report the error code rather than weakening the check.
- `taskkill /T` needs the pid of jobrun (the child of the daemon): that kills jobrun and the command's tree.
- Keep `execCommand`'s refusal for folders outside the workspace synchronous-first: answer before any await.

---

## P3. The PC side: the watcher never stalls the clipboard and port forwards; faster launches

Branch `perf/pc-watcher`. Size: about 5 hours.

**Goal.** The background watcher on the PC (one process per running sandbox) stops doing whole-file history reads and
synchronous process lists every minute on the loop that also runs the clipboard bridge (every 250 ms), port forwards
and workspace-view batches; the claude-mem copy-out leaves a consistent set; a launch stops copying the whole plugins
folder and starting PowerShell three times to read a process start.

**Files owned (exclusive):**
- `src/sync/watcher.ts`, `src/sync/history.ts`, `src/sync/sync-cycle.ts`, `src/sync/claude-mem.ts`, `src/sync/index.ts`
- `src/host/sandbox/tasklist.ts`, `src/host/sandbox/platform.ts`
- `src/host/profile/claude-profile.ts` (outside this planner's listed folders; no other package or planner touches it
  this round), `src/host/launch/generate.ts`
- `native/csharp/HostTools/Program.cs`, new `native/csharp/HostTools/ProcessStart.cs`
- Tests: `src/selftest/sync.test.ts`, `src/selftest/menu-perf.test.ts`, `src/selftest/generate.test.ts`

### P3.1 Watcher loop without blocking (`src/sync/watcher.ts`, `src/host/sandbox/platform.ts`)

Today `run()` (:188-224) loops `while (sandboxState() !== 'stopped') { life.beat(); noteSessions(); this.sync(false);
await sleep(60 s) }`. `sandboxState()` (platform.ts:59-63) is a synchronous `tasklist` (up to 15 s). `stop()`
(:469-517) calls `sandboxState()` twice.

Write:
- `platform.ts`: `export async function sandboxStateAsync(): Promise<SandboxState>` = same as `sandboxState` with
  `sandboxStateOf(await readTasklistAsync())`.
- `watcher.ts`: the loop condition `(await sandboxStateAsync()) !== 'stopped'`; `this.sync(false)` -> `await
  this.syncAsync(false)`; `this.sync(true)` -> `await this.syncAsync(true)`. `syncAsync` = today's `sync` with
  `await syncBackAsync(this.dataPath, final, this.history)` (P3.2) instead of `syncBack`; the repo guard part stays as
  it is (host/guard is not in this round; see Proposals).
- `stop()` becomes `private async stop(): Promise<void>` (`await this.stop()` in `run`'s `finally`): read `const state = await
  sandboxStateAsync();` once and use it for both the secrets and the live-folder checks. The rest unchanged.
- `private readonly history = new HistoryOut();` field (P3.2).

### P3.2 History out: incremental and async (`src/sync/history.ts`, `src/sync/sync-cycle.ts`)

Today every minute `syncHistoryOut` (:194-237) walks the sandbox's project transcript folders synchronously; for every
transcript that changed it reads the WHOLE file (up to 100 MB), translates paths and rewrites the whole host copy
(`copyNewer`, :65-90); it also reads `history.jsonl` on both sides whole and parses every line (`readLines`, :92-98).
A long session's transcript (tens of MB) is re-read and rewritten every minute, synchronously.

Keep the exported sync `syncHistoryIn` and `syncHistoryOut` exactly as they are (the launch and tests use them). Add a
class in `history.ts`, exported through `src/sync/index.ts`:

```ts
/** The watcher's history sync: the same result as syncHistoryOut, but asynchronous and incremental. A transcript that
 *  only grew since the last pass has just its new complete lines translated and appended; anything else (first sight,
 *  a shrink, a host copy changed by someone else) is copied whole, as syncHistoryOut does. */
export class HistoryOut {
  async run(p: SyncPaths): Promise<number>
}
```
- Per transcript: `private readonly cursors = new Map<string, { size: number; consumed: number; destSize: number }>()`
  keyed by the source path. A pass for one file: `stat` the source (size cap and `newerThan` as today). With a cursor,
  `stat.size >= cursor.size`, and the destination's current size equal to `cursor.destSize`: read bytes `[consumed,
  stat.size)` with a file handle, keep up to the last `\n`, decode UTF-8, `transform`, `fs.promises.appendFile` to the
  destination, `utimes` to the source's times, update the cursor (`consumed += bytes kept`, `destSize += appended
  bytes`, `size = stat.size`). Otherwise the full copy of today, async, and a fresh cursor (`consumed` = bytes up to the
  last newline of what was read, `destSize` = bytes written).
- Same rules as `copyNewer`: `isSafeFileName`, links neither followed nor written through (`isLink`/`removeLink` before
  writing), `NO_MEMORY` folders skipped, only `.jsonl` transcripts and `todos/*.json`, `MAX_FILE_BYTES`. To-do lists
  (small) are copied whole, async.
- Prompt history: a cursor `{ guestConsumed, hostSize, known: Set<string> }`. First pass (or the guest file shrank):
  as today (`known` from the whole host file). Later passes: when the host file's size differs from `hostSize` (the PC's
  own Claude appended), rebuild `known` from the whole host file; read only the guest file's new complete lines from
  `guestConsumed`; filter `isJsonObject`, `transform`, `inProjects`, not in `known`; append; add them to `known`;
  `hostSize` = the host file's size after the append.
- Between files `await` naturally yields; no extra pacing.

`sync-cycle.ts`: add `export async function syncBackAsync(dataPath: string, final: boolean, history: HistoryOut):
Promise<SyncSummary>` = `syncBack` (:84-100) with `summary.history = await history.run(...)`. Everything else in it
(handoffs, plugin share, claude-mem at the end) stays synchronous and in the same order. Keep `syncBack`.

### P3.3 claude-mem copy-out as a consistent set (`src/sync/claude-mem.ts`)

`copyDatabaseOut` (:52-62) replaces `claude-mem.db`, `-wal` and `-shm` one at a time and only those that exist in the
sandbox store: when the guest's `-wal` was checkpointed away, this PC keeps its old `claude-mem.db-wal`/`-shm` next to
the new database, and SQLite then replays the stale WAL into it.

Write:
- Only `claude-mem.db` and `claude-mem.db-wal` are taken from the store (never `-shm`: SQLite rebuilds it); change the
  copy-out filter accordingly (`DATABASE` stays for `databaseFiles`/`stampOf`; add `const COPY_OUT = /^claude-mem\.db(
  -wal)?$/i`).
- Order: copy each taken file to `<name>.from-sandbox` in the host folder (size check as today); then delete the host's
  `claude-mem.db-shm`; delete the host's `claude-mem.db-wal` when the store has none; rename `claude-mem.db-wal.from-
  sandbox` into place (if any); rename `claude-mem.db.from-sandbox` into place last. On any failure remove the
  `.from-sandbox` files and rethrow.

### P3.4 Fewer process lists per launch (`src/host/sandbox/tasklist.ts`, `platform.ts`)

A launch runs `tasklist` synchronously five times or more within a second or two (launch.ts:122, :208 via
leftover-offer, :209, platform.ts:93 `assertCanLaunch`, launch.ts:251), about 0.2-0.5 s each.

Write in `tasklist.ts`:
- `const REUSE_MS = 1000;` and module state `let last: { text: string; at: number } | null = null;`.
- `readTasklist()`: `cache?.()` first as today; else if `last` is younger than `REUSE_MS` and not empty, return
  `last.text`; else run `runners.sync()`, store it in `last` (only a non-empty list is kept) and return it.
- `export function forgetTasklist(): void { last = null; }` and call it in `useTasklistRunners` (tests swap runners).
- `platform.ts`: `startSandbox` (after the `spawnSync`) and `confirmSandboxStarted` (before each poll) call
  `forgetTasklist()`, so "did it start" is never answered from a list taken before the start.
Test (`menu-perf`, which already counts tasklist runs with `useTasklistRunners`): two `isSandboxRunning()` within 1 s
run tasklist once; after `forgetTasklist()` it runs again; an installed cache still wins.

### P3.5 Process start time without PowerShell (`HostTools`, `watcher.ts`)

`processStartTicks` (watcher.ts:94-104) starts `powershell get-process-start.ps1` (about 1 s, 20 s timeout); a launch
calls it up to three times through `watcherRunning` (prepare.ts:150, resume-offer.ts:31, launch.ts:458) and the
watcher once at start.

Write:
- New `native/csharp/HostTools/ProcessStart.cs`: `namespace AgentSandbox { static class ProcessStart { public static
  string Ticks(int pid) } }` returning `Process.GetProcessById(pid).StartTime.ToUniversalTime().Ticks` as an invariant
  string, or `""` on `ArgumentException`, `InvalidOperationException` or `Win32Exception`. C# 5, Allman.
- `Program.cs`: a verb `process-start --pid N` printing that (exit 0; usage on a bad pid), and its line in the header
  comment. `hostToolsSources()` (host/native.ts:34-47) builds every `.cs` in the folder, so the new file needs no
  registration.
- `watcher.ts`: `processStartTicks(pid: number, storageRoot?: string): string`: when `storageRoot` is given and
  `hostToolsExe(storageRoot)` returns an exe, run it (`captureOutput(exe, ['process-start', '--pid', String(pid)], {
  timeout: 5000 })`); when that is not a tick string, or there is no exe, fall back to the PowerShell script as today.
  Wrap `hostToolsExe` in try/catch (it refuses in the self-test: fall back). `watcherRunning(dataPath)` passes
  `storageOf(dataPath)` via `pidFileIsLive(text, (pid) => processStartTicks(pid, storageOf(dataPath)))`; `run()` passes
  `this.storageRoot`. Keep `native/scripts/get-process-start.ps1`.

### P3.6 Plugins staged by linking unchanged files (`src/host/profile/claude-profile.ts`, `generate.ts`)

`stageClaudeProfile` (claude-profile.ts:97-171) walks the plugins folder up to three times (`pluginTrimLevel`, :50-55)
and copies it whole with `fs.cpSync` (:136-145) into a NEW launch folder every launch (`<storage>\launches\<id>`,
generate.ts:109, :120-123); up to 250 MB and tens of thousands of files.

Write:
- One walk: `function listTree(dir: string, keep: (full: string) => boolean): { rel: string; size: number; mtimeMs:
  number }[]` (real files only; links neither followed nor listed; same `keep` filters). `pluginTrimLevel` becomes: list
  once with `pluginFilter(source, 0)`, then compute the level-0/1/2 totals from that list by filtering `rel` with the
  level's rules (`.git` / `node_modules` path parts); the result is the same as today. `directorySize` for the other
  folders uses `listTree` too.
- `stageClaudeProfile(settings, launchPath, workspaceHost, secrets, previousLaunch: string | null = null)`: for a
  folder item, copy file by file from the list: when `previousLaunch` is set and
  `<previousLaunch>/claude-profile/<name>/<rel>` exists as a plain file with the same size and `Math.floor(mtimeMs)`,
  `fs.linkSync(previous, destination)`; on any link error, or otherwise, `fs.copyFileSync` + `fs.utimesSync(destination,
  stat.atime, stat.mtime)` (the times are what the guest's mirror compares). Create folders as needed. Files outside the
  list are never written.
- `generate.ts`: `previousLaunchPath(storageRoot, launchId): string | null` = the greatest folder name under
  `<storage>\launches` that is smaller than `launchId` (ids are `<ms>-<hex>`, so names sort by time), is a real folder
  (not a link) and has a `claude-profile` folder; null when none. Pass it to `stageClaudeProfile`.
- Why linking is safe here: launch folders are written once by the host and mapped read-only into the sandbox, and no
  code changes a staged file afterwards; pruning a launch folder removes one link and leaves the other's data. Never
  link anything that is mapped writable (claude-mem stores, data folders): that would let the sandbox write into a PC
  file. Put this sentence in the code comment.
Tests (`generate`): stage twice into two temp "launch" folders from one temp plugins folder: the second stage's
unchanged file has `nlink >= 2` and equal content; a file changed between the stages (new content and mtime) is a copy
(`nlink === 1`) with the new content; a link inside the source is not staged; the trim level is the same as before for
a folder with `.git` over the cap (use small caps through the existing test seams if any; if `MAX_BYTES` has no seam,
test only the first three).

### P3 tests (`sync`)

- `HistoryOut` against `syncHistoryOut` on the same fixture gives the same host files after: (a) the first pass; (b) a
  transcript that grew by two lines (only appended: check the host file's earlier bytes are untouched by comparing
  `mtime`-independent content and that the cursor path ran — expose nothing; compare results only); (c) a transcript
  that was replaced by a shorter one (full copy); (d) a host copy edited by someone else (full copy); (e) a half-written
  last line (not copied until complete); (f) prompt history with new guest lines, a line the host already has, and a
  line the PC appended itself between passes.
- claude-mem copy-out: a host folder with `claude-mem.db`, `-wal`, `-shm` and a store with only `claude-mem.db`: after
  copy-out the host has the new `.db` and neither `-wal` nor `-shm`; a store with `.db` and `-wal`: the host has both
  and no `-shm`; no `.from-sandbox` left in either case.

### P3 acceptance

- Build, lint, format, `npm test`.
- In `watcher.ts`, no call to `sandboxState()` or `syncBack(` remains; the loop awaits between every step.

### P3 pitfalls

- The watcher must still never outlive the sandbox: keep `END_DEADLINE_MS` and the order in `run()`.
- `HistoryOut` keeps cursors in memory only; a new watcher process starts with full copies (that is the today's cost
  once, then incremental).
- Transcripts are UTF-8: cut on the byte `0x0a` before decoding, never on a string index.
- `hostToolsExe` builds HostTools on first use (csc, seconds): it is already built by the watcher's memory stream on
  most PCs; do not call it on paths that previously did not need it except `processStartTicks`.

---

## P4. Downloads that survive a bad network; a stuck viewer never freezes a session

Branch `perf/downloads-terminal`. Size: about 4-5 hours.

**Goal.** A download whose body stalls or breaks is retried instead of failing the toolchain (or hanging 20 minutes);
concurrent downloads of one file stop deleting each other; the boot's archive search no longer walks folders
synchronously. In the session host, one slow viewer no longer freezes output for everyone, and an exception on a
background thread is logged instead of silently ending the session. The PC terminal client stops buffering without
limit. The LAN block is no longer removed because one site did not answer.

**Files owned (exclusive):**
- `src/shared/download/downloader.ts`, `src/shared/download/http.ts`, `src/shared/download/archive.ts`,
  `src/shared/download/index.ts`
- `sandbox/csharp/PtyHost.cs`
- `src/shared/pty/terminal.ts`
- `src/guest/network/firewall.ts`
- Tests: `src/selftest/toolchains.test.ts`, `src/selftest/live-terminal.test.ts`, `src/selftest/network.test.ts`

### P4.1 Downloader (`src/shared/download/downloader.ts`, `http.ts`)

Today `Downloader.file` (:59-121): `fetchRetry(url, {}, 3, 20 min)` (:81) retries only until a response arrives; a body
that breaks mid-way fails the download; a stalled body waits for the 20-minute deadline; the partial name is
`destination + '.part'` (:78), shared by two concurrent downloads of the same file (each one's `finally` deletes the
other's); the old file is deleted before the new one is renamed in (:116-117), so a failed rename leaves nothing.

Write:
- `http.ts` `fetchRetry` (:7-30): honour a caller's signal: `signal: init.signal ? AbortSignal.any([init.signal,
  AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)`; when the caller's signal is aborted, stop
  retrying and throw its reason.
- `Downloader` fields: `idleTimeoutMs = 60000` (no bytes for this long aborts the attempt) and `bodyAttempts = 3`
  (tests lower both).
- `file()`: `const partial = destination + '.' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.part';`
  `transfer` becomes one attempt with fresh hash objects (`checks` built per attempt) and an `AbortController`; the
  `tap` Transform re-arms a `setTimeout(() => controller.abort(new Error('no data from ' + url + ' for ' +
  Math.round(this.idleTimeoutMs / 1000) + ' s')), this.idleTimeoutMs)` on every chunk and clears it at the end. The
  attempt loop runs up to `bodyAttempts` times on any error except a checksum mismatch or an HTTP 404 (fetchRetry's
  error text `HTTP 404`): wait 3 s between attempts, delete `partial` before each new attempt, keep the last error. Each
  attempt holds the net slot (`this.limit.run`) only for itself.
- Moving into place: `if (exists(destination)) await fs.promises.rename(destination, aside)` with `aside = destination
  + '.old-' + random`; `await fs.promises.rename(partial, destination)`; on failure rename `aside` back and rethrow;
  then `await fs.promises.rm(aside, { force: true })`. The `finally` removes only this call's `partial`.
- Progress reporting unchanged (counts restart with an attempt; report only increases: keep the max fraction).

### P4.2 Archive search without blocking (`archive.ts`)

`findFile` (:59-70) is a synchronous recursive `readdirSync` of the extracted tree (thousands of entries for a JDK),
called by `Downloader.archive` (:146) inside boot tasks. Replace it with `export async function findFileAsync(root:
string, name: string, maxDepth = 4): Promise<string | null>` (same breadth rule: files of a folder before its
subfolders, `fs.promises.readdir(..., { withFileTypes: true })`), update the caller and `index.ts`, and delete the sync
`findFile` when grep shows no other user (none at 145d75c). `moveIntoPlace` and `safeRemove` stay (see Proposals).

### P4.3 Session host: no wait under the output lock, every thread guarded (`sandbox/csharp/PtyHost.cs`)

Today `ClientHub.Send` (:944-959) calls `Kill(client)` when a viewer's outbox (4096 frames) is full; `Kill` (:725-737)
waits `KillWaitMs = 3000` for the writer thread. `Broadcast` (:607-621) calls `Send` while holding `replayGate` on the
pump thread, so one stuck viewer stops output to everyone (and new `Admit`s, which take `replayGate`) for 3 s per stuck
viewer. Only `Main` (:55-67) logs exceptions; the accept loop (:230-255) has no guard, `Serve` (:258-314) catches only
`IOException`/`ObjectDisposedException`, `PseudoConsole.Pump` (:1530-1551) catches only `IOException`, and
`ProcessTree.Follow` (:1089-1099) has no outer guard: on .NET 4 an exception on any of those threads ends the process
and nothing is logged.

Write:
- `Send`: when `TryAdd` fails, call `Drop(client)` instead of `Kill(client)`. New `private void Drop(Client client)`:
  `Retire(client);` then `ThreadPool.QueueUserWorkItem(delegate { Kill(client); });` — the lock holder never waits; the
  waiting close happens on a pool thread. Keep `Kill` for the other callers (they are not under `replayGate`; check
  each call site at :312 and :666 and leave them).
- In `Main`, before anything else: `AppDomain.CurrentDomain.UnhandledException += delegate(object sender,
  UnhandledExceptionEventArgs e) { log.Write("FATAL (thread) " + e.ExceptionObject); };` (create `log` first; it still
  ends, but the cause is in the log).
- Accept loop: wrap the body of `while (true)` in `try { ... } catch (SocketException e) { log.Write("accept: " +
  e.Message); Thread.Sleep(AcceptRetryMs); } catch (ObjectDisposedException) { return; }` with `private const int
  AcceptRetryMs = 200;`. (The listener's `log` must be reachable there: pass it in as the constructor already holds it.)
- `Serve`: add `catch (Exception e) { log.Write("connection: " + e); }` after the two specific catches (the `finally`
  still kills the client).
- `Pump`: around each `onOutput(...)` call `try { ... } catch (Exception e) { log.Write("output: " + e); }` (a failing
  viewer must not end the pump; the IOException handling for the pipe stays as it is). If `Pump` has no `Log`, pass it
  in through the constructor that creates it and say so in the report.
- `ProcessTree.Follow`: `try { lock (gate) { ... } } catch (Exception e) { log.Write("process tree: " + e); }` (pass
  the log in the same way).
- C# 5 only: anonymous `delegate` syntax, no lambdas with `=>` expression bodies, no `?.`, no interpolation.
Test (`live-terminal`, which already runs ptyhost with a test job): a viewer that connects and never reads while the
program prints a lot (`cmd /c "for /l %i in (1,1,200000) do @echo %i"`) does not delay a second, reading viewer: the
reader sees the last number within 20 s, and the stuck viewer is disconnected. (If the suite has no helper for a
non-reading viewer: open a raw socket, send the hello frame with the suite's helper, then never read.)

### P4.4 PC terminal client: bounded buffering (`src/shared/pty/terminal.ts`)

`socket.on('data')` (:167-197) writes every output frame with `stdout.write(out)` and ignores its result; nothing pauses
the socket, so a slow terminal (a pipe) grows the write queue without limit.

Write: after `stdout.write(out)`, `if (stdout.writableLength > MAX_PENDING_OUTPUT && !paused) { paused = true;
socket.pause(); stdout.once('drain', () => { paused = false; socket.resume(); }); }` with `const MAX_PENDING_OUTPUT =
8 * 1024 * 1024;`. The ptyhost side then fills that viewer's outbox and drops it (P4.3) rather than the PC's memory
growing. A TTY on Windows writes synchronously, so a normal terminal never pauses. Test (`live-terminal`): none needed
beyond the existing checks passing; say so in the report.

### P4.5 The LAN block is kept when one site is slow (`src/guest/network/firewall.ts`)

`internetWorks` (:48-54) is one `HEAD https://nodejs.org` with a 10 s timeout; after the rules go in,
`waitForInternet(15)` failing removes the LAN block (:188-194) — a nodejs.org outage or a slow DNS answer silently
opens the PC's LAN to the sandbox.

Write: `const INTERNET_PROBES = ['https://nodejs.org', 'https://github.com', 'https://registry.npmjs.org'] as const;`
and `internetWorks` = `Promise.any` of a `HEAD` to each with `AbortSignal.timeout(10000)` resolving true on any status
> 0; false only when all fail. Nothing else in the file changes (the removal itself is a Proposal). Export a pure
`internetFromProbes(results: readonly boolean[]): boolean` (true when any is true) and test it in `network` (all
false -> false, one true -> true). Note: firewall.ts stays in `BLOCKING_DEBT` (its `spawnSync` of netsh is not
touched here).

### P4 tests (`toolchains`)

Start a local `node:http` server on 127.0.0.1 (port 0) serving a 2 MB body with a known sha256:
- first request: send 1 MB then `socket.destroy()`; second: the whole body -> `file()` resolves with the right
  content and no `*.part` left in the folder;
- a request that sends 100 KB and then stalls, with `idleTimeoutMs = 300`, `bodyAttempts = 2`, the second request
  complete -> resolves; with every request stalling -> rejects with a message containing `no data from`;
- two concurrent `file()` calls to the same destination -> both resolve, the content is right, no `*.part` left;
- an HTTP 404 -> rejects after one request (count requests on the server);
- an existing destination is replaced, and a checksum mismatch keeps the old file (it was moved aside and back: assert
  the old content is still there).

### P4 acceptance

- Build, lint, format, `npm test`.
- Fresh-install behaviour of toolchains is unchanged on a good network (the existing toolchain suites pass).

### P4 pitfalls

- `AbortSignal.any` exists from Node 20.3 (host Node 22.0.0 is fine; the guest runs the sandbox's Node).
- A Web `ReadableStream` aborted through the fetch signal errors the `pipeline`; make sure the timer is cleared on every
  path (success, error) so no timer keeps the process alive (`unref()` it).
- The guest's `toolchains/install.ts` has its own `.part` file: not yours, do not change it.
- `Promise.any` rejects with `AggregateError` when all fail: catch it and return false.

---

## 3. Proposals, not built (owner decision, new behaviour, or outside these folders)

1. **Restart the session daemon when it dies.** Nothing restarts it (boot.ts:77-94 starts it once, detached); a crashed
   node.exe leaves the sandbox deaf until reboot. A small supervisor (a scheduled task, or the boot process staying
   alive to respawn it) is new runtime behaviour.
2. **A timeout for hooks** (`hooks.timeoutSeconds`, a new setting): hooks run with no timeout at boot and in the daemon
   (hooks.ts:58-79). P2 only stops the daemon from freezing on one.
3. **Never remove the LAN block automatically**: today, when the internet stops working after the rules go in, the
   block is removed (firewall.ts:188-194). The safer choice (stay blocked, say so) changes behaviour.
4. **SteamCMD in the background stage, or skip its `+quit` self-update when the copied store is fresh**
   (steamcmd-install.ts:146-188, up to 15 min per run, every boot, in the foreground).
5. **Watcher: async workspace-view sync and repo guard.** `WorkspaceView.syncAll` walks up to 300,000 entries per side
   synchronously every 60 s (host/workspace-view/view.ts:138-142, :363-395) and `RepoGuardStore.check()` fingerprints
   every project each minute (host/guard/store.ts:148), on the same loop as the clipboard and port forwards. Both
   folders are outside this round; they are the biggest stalls left in the watcher after P3.
6. **CLI start-up** (src/cli, the other planner's area): commands are all imported statically (cli/index.ts:1-19), the
   config is validated up to four times per command (core/config/loader.ts:80-100 via cli/index.ts:65, :84,
   commands/context.ts:43, :85), and `refreshSchemas` reads and compares 180 KB of schema files on every command
   (context.ts:26-38). Lazy-load per command, validate once, compare schemas only when the version changed.
7. **Launch preparation in parallel** (cli/commands/launch/launch.ts:235-313, prepare.ts:130-163): Windows Terminal,
   ConPTY, VPN, Store packages and the workspace view run one after another, and `bootWantsFor` reads up to 200 project
   configs one at a time (boot-wants.ts:29-53).
8. **Crash detector false alarm**: any Hyper-V VmSwitch error event in the window that starts 2 minutes before the last
   heartbeat counts as a crash cause (host/life/stop-events.ts:166, :199-201); the 14 Nov case was a NIC disconnect
   (VmSwitch event 77). The heavy-load suite asserts VmSwitch 12010 -> 'hyperv' (heavy-load.test.ts:1103), so which
   VmSwitch events matter needs the owner's crash evidence first.
9. **Keep crash evidence** (audit 3.2 F): copy the guest System event log tail every minute to `C:\AgentData\logs`. It
   adds a periodic write to the share; decide after P1 shows the share writes are off the loop.
10. **Guest log size cap / rotation** (runtime/log.ts): logs grow without limit for the life of a sandbox.
11. **ptyhost's own log** writes `File.AppendAllText` per line on the share (PtyHost.cs:1649-1659), from session threads.
    A batched writer like P1's would take it off those threads.
12. **Governor dial**: act on instantaneous growth, start holds at 80 % commit when growing, and take `python`/`java`/`go`
    out of `BUILD_TOOLS` (decide.ts:39-113; aider runs as python and is slowed from step 1). Behaviour changes.
13. **Unreal editors as memory reservations** (audit 3.2 G) and **a memory stress test** (3.2 I: a child allocating
    1 GB/s inside a test job, asserting the sandbox keeps 5 % free commit).
14. **`%` in exec arguments** is expanded by cmd.exe (exec.ts:13-15 `quoteForCmd`); a correct fix passes commands
    through a temp `.cmd` file, which changes how exec runs.
15. **Async folder removal in downloads**: `moveIntoPlace` removes an old toolchain folder with a synchronous recursive
    `safeRemove` on the share (archive.ts:19-23), on version upgrades only.
16. **claude-mem mirror-in at launch** copies the whole PC folder (Chroma included) into the store each launch when the
    PC's database changed (sync/claude-mem.ts:39-48); an incremental mirror (never by hard link: the store is writable
    from the sandbox) would cut launch time for claude-mem users.
17. **Live folders on a real PC** (the owner wants them): the guest half becomes non-blocking in P2; the host half (HCS
    `wsb-share`) is built as an alpha but has never run on a real PC. The owner's test is in hcs-live-folders.md,
    "Test plan / Real PC"; nothing more can be verified from inside a sandbox.
