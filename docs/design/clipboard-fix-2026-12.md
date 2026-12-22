# Clipboard fix (plan, 2026-12-20)

Status: done in 1.37.0 (packages A and B). The file-based bridge it describes was replaced later in 2026-12 by a direct
connection between the two helpers (see the note at the top of [clipboard.md](clipboard.md)).

Owner's complaint: "the clipboard, its annoying as fuck, its completely glitchy and broken, even when I allow
clipboard, it doesnt work properly, ctrl + c kills the agent sometimes too" and "Copy that never arrives, sometimes ill
paste and then paste again it works".

Base: `release/next5` with the perf packages P1-P4 of `docs/design/perf-plan-2026-12.md` merged. Read that plan's
P1.11 (clipboard-bridge.ts), P2.5 (clipboard.ts) and P3.1 (watcher) first: this plan is written against the code as
those leave it. Nothing here touches `web/**`, `sandbox/csharp/PtyHost.cs` or phones.

Investigated inside a live "text" sandbox (Protected Client on, bridge running: `clipboardbridge-*.exe serve` and
`watch --parent` both alive, `C:\AgentLaunch\agent.wsb` has `<ClipboardRedirection>Disable</ClipboardRedirection>`).

---

## 1. Findings

Confidence: **verified** = reproduced or read on this machine; **high** = follows from the code with no doubt;
**medium** = likely, depends on timing or on the PC.

### F1. The sandbox's Windows Terminal has no Ctrl+C (copy) and no Ctrl+V (paste) bindings — verified
- WT's own `defaults.json` binds only `ctrl+shift+c`/`ctrl+insert` and `ctrl+shift+v`/`shift+insert`
  (`C:\AgentData\tools\terminal\defaults.json:778-782`). `ctrl+c` -> `Terminal.CopyToClipboard` and `ctrl+v` ->
  `Terminal.PasteFromClipboard` live in WT's *user defaults* (embedded in `Microsoft.Terminal.Settings.Model.dll`:
  `"keybindings":[{"id":"Terminal.CopyToClipboard","keys":"ctrl+c"},{"id":"Terminal.PasteFromClipboard","keys":"ctrl+v"},...]`),
  which WT writes only when it creates settings.json itself.
- We create settings.json first (`src/host/tools/windows-terminal.ts:25-38` `SETTINGS`, written at :188 before WT ever
  runs), so WT never adds them. The live file has `"actions":[],"keybindings":[]`.
- Effect in the sandbox window: **Ctrl+C never copies** (it always goes to the agent as 0x03; only copy-on-select
  copies), **Ctrl+V never pastes** (the agent gets a raw 0x16; Claude Code on Windows pastes images with Alt+V and does
  nothing useful with ^V). The owner presses again / right-clicks / tries Ctrl+Shift+V: "paste and then paste again it
  works". Every Ctrl+C meant as copy lands on the Ctrl+C guard (F2).

### F2. How a Ctrl+C meant as "copy" reaches the agent — verified (log) / high (code)
Path in the sandbox window: key -> RDP -> in-sandbox WT (no ctrl+c binding, F1) -> WT's ConPTY (OpenConsole 1.25) ->
`view.js` in raw mode + VT input -> `CtrlCGuard.push` (`src/shared/pty/ctrl-c.ts:29-39`) -> ptyhost -> ConPTY -> Claude.
- Checked here with a test harness on both conpty.dll 1.25 (`C:\AgentData\tools\conpty`) and Windows' own ConPTY:
  after the client pushes the kitty keyboard flags (`ESC[>1u`) or modifyOtherKeys (`ESC[>4;2m`, Claude Code does
  both), Ctrl+C still arrives as the single byte 0x03, also when sent as a win32-input-mode record. So the guard does
  see it; no encoding bypass.
- The guard (`src/shared/web/ctrl-c.ts:35-44`): after a "selection" (the clipboard watch saw a change, a mouse drag
  reported to the agent, or OSC 52) every Ctrl+C is eaten as copy until another key or a click. Otherwise press 1 is
  held (title hint only), **press 2 within 1.5 s is sent**.
- Claude Code: one Ctrl+C interrupts a running turn (like Esc); at an idle prompt with an empty input it shows
  "ctrl+c again to exit" and a second one exits. Evidence: `C:\AgentData\logs\ptyhost-mxpfxoiv61b0f3.log`,
  2026-12-17T03:16:18, last output `... ctrl+c again toexit ... Resume this session with: claude --resume ...`,
  `program exited with code 0`.
- Exactly when it happens:
  1. **A double tap without a detected selection** (press, nothing seems to happen, press again): the 2nd press is
     sent. During a turn that cancels the agent's work; at an idle prompt a 3rd+4th press (hold + send) exits it.
  2. **Holding Ctrl+C down** (keyboard auto-repeat, about 30/s after 0.5 s): hold, send, hold, send ... within a
     second the agent gets several ^C and exits. The guard has no notion of a repeat. High.
  3. **Two Ctrl+C read in one chunk** (`03 03`: auto-repeat, or the viewer busy writing output so libuv hands over
     several key records at once) or 0x03 together with other bytes: `chunk.length === 1 && chunk[0] === 0x03`
     (ctrl-c.ts:30) is false, so the whole chunk is **sent unguarded** and also counts as "other input". High (code),
     medium (how often).
  4. **A focus report clears "copied"**: select (copied), Alt+Tab to the PC to paste, come back: WT sends `ESC[I`
     (Claude turns focus reporting on), `classifyInput` counts it as keys -> `otherInput()` -> the next Ctrl+C is held
     and a second one sent. High.
  5. Selection detection is a 150 ms poll (`sandbox/csharp/ClipboardWatch.cs` PollMs): a Ctrl+C within 150 ms of the
     mouse-up is held, not eaten. Low impact alone.
- On the PC (`sandbox attach` in the owner's own terminal): Windows Terminal there has ctrl+c bound, so a Ctrl+C with
  a selection is copied by the terminal and never sent; 1-3 still apply when nothing is selected. **The owner should
  tell us which terminal they press Ctrl+C in** (section 3).

### F3. PC -> sandbox text arrives late: the first Ctrl+V after switching pastes the old text — high
Chain at a switch to the sandbox window: HostTools polls the foreground every 150 ms
(`native/csharp/HostTools/HostClipboard.cs:12,151`) -> `fg 1` -> watcher sends `get` -> HostTools handles commands only
after its next 150 ms sleep -> host writes `to-sandbox.json` -> the guest daemon looks every 250 ms
(`src/guest/daemon/clipboard-bridge.ts:23`) -> `set` to ClipboardBridge.exe, handled after ITS next 150 ms sleep
(`sandbox/csharp/ClipboardBridge.cs` PollMs). Worst case about 700 ms, typical 400 ms, plus any stall of the watcher
(P3 removes the 15 s tasklist / minute-long history stalls) or the daemon (P1). A click into the window followed by
Ctrl+V / right-click inside that time pastes what the sandbox had before; the second paste works. Matches "paste and
then paste again it works".

### F4. Sandbox -> PC copies are refused or lost — high
- **Lost when the previous copy is still there:** the guest writes `to-pc.json` with `writeJsonAtomic` (temp +
  rename). On the mapped data folder rename-over fails: tested here, `fs.renameSync(tmp, existing)` -> `EPERM`
  (a rename to a new name works, 1 ms). `writeFileAtomic` (`src/shared/io/json.ts:42-54`) then retries 8 times with a
  **blocking** `Atomics.wait` (50..400 ms, about 1.8 s in all, the daemon's loop frozen) and throws; `changed()`
  (`clipboard-bridge.ts:68-72`) swallows it: the copy is gone. Happens whenever the host has not taken the last file
  yet: two copies within the host's 250 ms poll, any host stall, and every copy while the host has no HostTools port
  (`bridge.ts:80-81` returns before taking anything, and a dead port is reopened at most once a minute,
  `bridge.ts:166`).
- **Refused as "background" after a stall:** the gate judges "was the window in front" at the moment the host takes
  the file (`bridge.ts:90-97`), not when you copied. Copy, Alt+Tab, and any delay over 2 s on the way (guest poll,
  daemon stall, host stall) turns it into a refusal ("Copy that never arrives"). Removing the polling delays (F3 fix)
  and P1/P3's stalls fixes it; the guest's own timestamp is not trusted (hostile guest), so the rule stays host-timed.
- **Echo rules go stale:** `ClipboardGate.toPc` answers `echo` when the hash equals `pcHas` (`gate.ts:38`), but
  `pcHas` is never cleared when the PC clipboard changes by itself (a password manager clearing it, a copy made with a
  hotkey tool while the sandbox stays in front). Copying the same text again in the sandbox is then dropped. Medium.
- **The guest drops a re-copy of what the PC sent:** `lastSet` (`clipboard-bridge.ts:35,59,67`) is never cleared, so
  after the PC sent X, copying X again in the sandbox later (after copying something else) is not sent. High.

### F5. The sandbox keeps the wrong idea of what it holds — high
`gate.toSandbox` answers `same` when the PC text equals `sandboxHas` (`gate.ts:49`). `sandboxHas` is set from text
copies only: when the sandbox clipboard becomes an image, a file, too-big text or empty, the guest drops the
`changed-other` (`clipboard-bridge.ts:65`), the host never hears of it, and the next switch with that same PC text is
`same` -> nothing is sent -> the paste in the sandbox gives the image / nothing.

### F6. Helper protocol answers can be matched to the wrong request — high (code), medium (frequency)
Both sides match replies to a FIFO of pending calls with a 5 s timeout (`src/host/clipboard/port.ts:100-106,130-139`,
`src/guest/daemon/clipboard.ts:32-38,75-83`). A reply that comes after its timeout (for example after the watcher's
loop was blocked: timers run before the I/O that carries the reply) is taken by the NEXT call: a `get` reply resolves
a `set`, the `set-ok` then resolves the next `get` as failed, and so on until the queue drains.

### F7. Smaller ones — high
- `GuestClipboardBridge.take()` takes (reads and DELETES) `to-sandbox.json` before checking that it has a helper
  (`clipboard-bridge.ts:57-58`): a PC copy sent while the helper is restarting is thrown away.
- `ClipboardBridge serve` sets `last = Sequence()` after every command (`ClipboardBridge.cs`, the inner loop), so a
  real copy made in the 150 ms before a `set` is never reported.
- `SbxClipboardText.Write` puts the marker AFTER the text (`ClipboardText.cs`, `Write`), and `Change()` checks the
  marker before opening the clipboard: a poll between the two sees an unmarked bridge write (an echo, and a "you just
  copied" for the Ctrl+C guard). Narrow window.
- No log line for any failure: the guest log and daemon log of this sandbox have no clipboard line except the boot
  summary (`guest-2026-12-20T13-29-53-943Z.log:155`), so nothing can be diagnosed from logs.
- The `clipboard-live` suite never runs inside our sandboxes: it skips when rdpclip.exe runs
  (`src/selftest/clipboard-live.test.ts` header), and rdpclip runs here too (pid 4104) even with redirection off. The
  bridge has been tested only with fakes.

### Ruled out
- rdpclip taking the clipboard in "text" mode: the clipboard here is owned by WindowsTerminal (copy-on-select), formats
  13/16/1/7, sequence number 26 after 6 hours. rdpclip is idle with ClipboardRedirection Disable.
- Kitty / modifyOtherKeys encoding Ctrl+C as a CSI sequence that slips past the guard (tested, see F2).
- Encoding/CRLF: base64 of UTF-8 both ways, CRLF kept; size limit 1 MB is reported (`got-too-big`).

---

## 2. The fix

Two packages with no file in common; they can run in parallel (or one after the other by one agent).
Behaviour changes, named for the owner:
- **B1** The sandbox window's Ctrl+C copies when text is selected and Ctrl+V pastes (Windows Terminal's normal keys).
- **B2** Holding Ctrl+C down, or a burst read at once, counts as ONE press (it can no longer send several).
- **B3** While the sandbox window is in front, a new copy made on the PC goes into the sandbox at once (before: only
  at the next switch to the window). The foreground rule is unchanged: nothing goes in while the window is not in front.
- **B4** Copies take well under 100 ms each way instead of 0.3-0.7 s (event-driven helpers, 50 ms file checks).

### Package A: `fix/clipboard-bridge` (Sonnet)

Owns: `sandbox/csharp/ClipboardText.cs`, `sandbox/csharp/ClipboardBridge.cs`, `sandbox/csharp/ClipboardWatch.cs`,
new `sandbox/csharp/ClipboardEvents.cs`, `sandbox/scripts/watch-clipboard.ps1`, `native/csharp/HostTools/HostClipboard.cs`,
`src/guest/runtime/csc.ts` (SOURCES only), `src/host/native.ts` (`hostToolsSources` only), `src/shared/clipboard/*`,
`src/host/clipboard/*`, `src/guest/daemon/clipboard-bridge.ts`, `src/guest/daemon/clipboard.ts`,
`src/selftest/clipboard.test.ts`, `src/selftest/clipboard-live.test.ts`, the C# part of `src/selftest/heavy-load.test.ts`,
`src/selftest/support/engine-golden.ts` (`LAUNCH_FILES_GOLDEN`), docs (A.9).
Do not touch `native/csharp/HostTools/Program.cs` (the `clipboard-bridge` case and its args stay as they are).

#### A.1 New `sandbox/csharp/ClipboardEvents.cs` (C# 5, Add-Type-loadable, global namespace)
Header: `// A message-only window for the clipboard helpers: clipboard changes (AddClipboardFormatListener), a wake-up
any thread can post, a timer, and a message loop that can also end when a process exits. Replaces 150 ms polling.
user32/kernel32 only. C# 5.`

```csharp
public sealed class SbxMessageWindow : IDisposable
{
    // Action fields, invoked on the window's thread: ClipboardChanged (WM_CLIPBOARDUPDATE 0x031D), Woken (WakeMessage),
    // Tick (WM_TIMER with TimerId).
    public Action ClipboardChanged;
    public Action Woken;
    public Action Tick;
    public SbxMessageWindow();                 // RegisterClassExW once per process (class "SbxClipboardWindow"), CreateWindowExW(..., HWND_MESSAGE)
    public IntPtr Handle { get; private set; }
    public void ListenToClipboard();           // AddClipboardFormatListener; Win32Exception on failure
    public void StartTimer(int milliseconds);  // SetTimer(Handle, TimerId, ms, IntPtr.Zero)
    public void StopTimer();                   // KillTimer
    public void Wake();                        // PostMessage(Handle, WakeMessage, 0, 0): safe from any thread
    public void Stop();                        // PostMessage(Handle, QuitMessage, 0, 0) -> WndProc calls PostQuitMessage(0)
    /// Pumps messages until Stop() or until waitHandle (a process handle; IntPtr.Zero = none) is signalled.
    public void Run(IntPtr waitHandle);
    public void Dispose();                     // RemoveClipboardFormatListener, KillTimer, DestroyWindow
}
```
- Constants: `WakeMessage = 0x8001` (WM_APP + 1), `QuitMessage = 0x8002`, `WmClipboardUpdate = 0x031D`,
  `WmTimer = 0x0113`, `TimerId = 1`, `QsAllInput = 0x04FF`, `MwmoInputAvailable = 0x0004`, `Infinite = 0xFFFFFFFF`,
  `WaitObject0 = 0`, `PmRemove = 1`, `WmQuit = 0x0012`, `HwndMessage = new IntPtr(-3)`.
- The WNDPROC delegate is a **static readonly field** (the GC must not collect it). One window per process: keep the
  instance in a static field the WndProc calls into; DefWindowProcW for everything else.
- `Run`: loop `MsgWaitForMultipleObjectsEx(n, handles, Infinite, QsAllInput, MwmoInputAvailable)` with `n = 0` and
  `null` handles when `waitHandle == IntPtr.Zero`. Result `WaitObject0` with a handle -> return. Otherwise drain with
  `PeekMessageW(..., PmRemove)` + `TranslateMessage` + `DispatchMessageW`; `WmQuit` -> return.
- P/Invoke in a nested `NativeMethods` class with `SetLastError = true`; `WNDCLASSEXW` / `MSG` structs; Allman
  braces; no `?.`, interpolation, `nameof` or expression bodies.

#### A.2 `sandbox/csharp/ClipboardText.cs`
- `Write`: put the marker **first**, then the text (`Put(marker, ...)` before `Put(CfUnicodeText, ...)`); comment: a
  listener is told after CloseClipboard, a poller in between must already see the marker.
- New `public static string ReadChange(int maxBytes, out bool tooBig, out bool marked)`: opens the clipboard (same
  `Open(IntPtr.Zero)` retries), sets `marked = IsClipboardFormatAvailable(marker)` **while it is open**; marked ->
  return null; else exactly what `Read` returns. Move the body of `Read` into a private `ReadOpen(maxBytes, out tooBig)`
  that both call between Open and CloseClipboard. `Read` keeps its signature (HostTools `get` uses it).
- `HasMarker()` stays (the watch uses it without opening the clipboard; with the listener it is called after the
  writer closed the clipboard, so it is consistent).

#### A.3 Protocol v2 for both helpers (ids on every request)
stdin: `get <id>`, `set <id> <base64>`. stdout: `ready`, `got <id> <base64>`, `none <id>`, `too-big <id>`,
`ok <id>`, `fail <id>`; guest only: `changed <base64>`, `changed-other`; host only: `fg 0`, `fg 1`, `pc-changed`.
`<id>` is 1-10 decimal digits (`uint.TryParse` with `NumberStyles.None`); a line with a bad id or an unknown verb is
ignored. A `get` that throws `Win32Exception` answers `fail <id>`. The header comments of both files list this protocol.

#### A.4 `sandbox/csharp/ClipboardBridge.cs` and `ClipboardWatch.cs` (event-driven)
- `serve`: a `SbxMessageWindow`; `ListenToClipboard()`; the stdin thread enqueues each line and calls `Wake()`; at EOF
  it sets `stdinClosed` and calls `Wake()`. `Woken` drains the queue (commands of A.3); when `stdinClosed` and the
  queue is empty, `Stop()`. `ClipboardChanged` -> `Report()`:
  `ReadChange(maxBytes, out tooBig, out marked)`; marked -> nothing (our own or the host's write); text -> `changed
  <b64>`; null (no text, too big) -> `changed-other`; `Win32Exception` -> `retries++`, if `< 5` `StartTimer(100)` and
  `Tick` calls `Report()` again (StopTimer first), else `changed-other` and `retries = 0`. Print `ready` after
  `ListenToClipboard()`. `Run(IntPtr.Zero)`; return 0. Delete `PollMs`, the sequence-number loop and `last`.
- `watch --parent PID` (`SbxClipboardWatch.Run`): OpenProcess(SYNCHRONIZE) as today (2 when it fails); a window;
  `ListenToClipboard()`; `ClipboardChanged` -> `if (!SbxClipboardText.HasMarker())` print `changed` and flush;
  `Run(parent)`; return 0. Delete PollMs and the sequence loop.
- `src/guest/runtime/csc.ts` SOURCES: `clipboardbridge: ['ClipboardBridge.cs', 'ClipboardText.cs', 'ClipboardWatch.cs', 'ClipboardEvents.cs']`.
- `sandbox/scripts/watch-clipboard.ps1`: Add-Type three files, `ClipboardText.cs`, `ClipboardEvents.cs` and
  `ClipboardWatch.cs` (CRLF kept).
- `src/selftest/support/engine-golden.ts` `LAUNCH_FILES_GOLDEN`: add `'sandbox/csharp/ClipboardEvents.cs'` in sorted
  position.

#### A.5 `native/csharp/HostTools/HostClipboard.cs` (event-driven) and `src/host/native.ts`
- `Serve(maxBytes)`: a `SbxMessageWindow`; `ListenToClipboard()`; `ClipboardChanged` -> `if (!SbxClipboardText.HasMarker())`
  print `pc-changed` (never the text: the PC's clipboard is read only on a `get`). `SetWinEventHook(EVENT_SYSTEM_FOREGROUND
  = 0x0003, 0x0003, IntPtr.Zero, proc, 0, 0, WINEVENT_OUTOFCONTEXT 0x0000 | WINEVENT_SKIPOWNPROCESS 0x0002)` with the
  WINEVENTPROC delegate in a static readonly field; its callback and `Tick` (`StartTimer(1000)`, a safety net for a
  missed event) call `CheckFront()`, which prints `fg 0` / `fg 1` only on a change (first call always prints). Commands
  of A.3 on `Woken`, stdin thread as in A.4; `UnhookWinEvent` in `finally`. Delete PollMs and the sleep loop.
  `Win.SandboxInFront()` (Window.cs) is unchanged.
- `src/host/native.ts` `hostToolsSources`: append `path.join(packageRoot, 'sandbox', 'csharp', 'ClipboardEvents.cs')`
  after `ClipboardText.cs`. HostTools is rebuilt because its source hash changes.

#### A.6 `src/shared/clipboard/` (guest-bundled: built-ins, zod, `shared/io` only)
`message.ts`:
- `ClipboardFileSchema` becomes `z.union([TextFileSchema, OtherFileSchema])`: `TextFileSchema` is today's strict
  object; `OtherFileSchema = z.strictObject({ v: z.literal(1), other: z.literal(true) })` ("the sandbox's clipboard is
  now something that is not text": no content).
- `export const OTHER_FILE = { v: 1, other: true } as const;`
- `export type ClipboardTaken = { readonly kind: 'text'; readonly text: string; readonly hash: string } | { readonly kind: 'other' };`
  `openClipboardFile(value): ClipboardTaken | null` (text checked as today).
- `takeClipboardFile(file)` (sync, host): **claim by rename** first: `const claimed = file + '.' + process.pid + '-' +
  random + '.taking'`; `try { fs.renameSync(file, claimed) } catch { return null; }` (missing = nothing to take; a
  newer file the writer puts down meanwhile lands under the plain name and is taken next time, never deleted unread);
  then `readBoundedFile(claimed, CLIPBOARD_FILE_MAX_BYTES)`, parse, open; `fs.rmSync(claimed, { force: true })` in
  `finally`.
- `takeClipboardFileAsync(file)` (guest): the same with `fs.promises.rename`, `readBoundedFileAsync` (P1) and
  `fs.promises.rm`. The rename is also the cheap "is there anything" check (about 0.2 ms on the mapped folder).
- `putClipboardFileAsync(file, value): Promise<boolean>` (guest writes on the mapped folder, where rename-over fails):
  write `file + '.' + pid + '-' + random + '.tmp'` with `flag: 'wx'`; then up to 3 times: `rename(temp, file)`; on
  `EPERM`/`EEXIST`/`EACCES` `await fs.promises.rm(file, { force: true })` (an older copy the host has not taken: the
  newer one replaces it) and `await` 10 ms; on success return true; finally (failure) remove the temp and return false.
  Comment why it is not `writeJsonAtomicAsync`.
- The host keeps `writeJsonAtomic` for `to-sandbox.json` (its own disk: rename-over works).

`gate.ts` (`ClipboardGate`), add:
```ts
/** This PC's clipboard changed by itself (not by the bridge): what it holds is unknown now. True: offer it now (the window is in front). */
pcChanged(): boolean   // pcHas = null; return this.front && this.sides.toSandbox
/** The sandbox's clipboard is now something that is not text. */
sandboxOther(): void   // sandboxHas = null
```
Keep `toPc` and `toSandbox` as they are (their echo / same rules are right once these two keep the state true).

#### A.7 Host bridge (`src/host/clipboard/`)
`port.ts`:
- Requests carry ids: `private nextId = 1`, `private readonly pending = new Map<number, Pending>()`; `get <id>` /
  `set <id> <b64>`; a reply is matched by id; an unknown id (late, after its timeout) is ignored; the timeout deletes
  the entry. Reply mapping: `got` -> text (fromBase64Text, invalid -> failed), `none`, `too-big` -> tooBig, `ok` /
  `fail` for writes.
- Add `onPcChanged(listener: () => void): void` to `HostClipboardPort` (`pc-changed` lines).

`bridge.ts`:
- `POLL_MS = 50`. `poll()`: after the link check, `takeClipboardFile` (claims; a missing file costs one rename).
  `kind: 'other'` -> `this.gate.sandboxOther()`, return null. Text: as today.
- Split `foreground()` into the gate call plus `private offer(): Promise<ToSandboxDecision | null>` (read the PC
  clipboard, `gate.toSandbox`, write `to-sandbox.json`, counters). Offers run one at a time:
  `private offers: Promise<unknown> = Promise.resolve()` and `this.offers = this.offers.then(() => this.offer())`.
- `ensurePort` registers `port.onPcChanged(() => { if (this.gate.pcChanged()) void this.queueOffer(); })` (B3).
- Reopen after an exit: delays `[1000, 5000, 30000, 60000]` by consecutive exits (last one repeats); a port that ran
  60 s or more resets the count. Replace `REOPEN_MS`/`openedAt` accordingly; the "HostTools.exe could not be built"
  note stays once.
- Counters in the stop note: `'copied ' + copied + ' to this PC, ' + sent + ' into the sandbox, refused ' + refused +
  ', failed ' + failed` (`failed` = writes or reads that returned false/failed). Never text.

`files.ts` `clearClipboardFiles`: also remove `*.taking` (besides the two files and `*.tmp`).

#### A.8 Guest bridge
`src/guest/daemon/clipboard-bridge.ts` (stays pure; on top of P1.11):
- `POLL_MS = 50`. `take()`: `if (!this.o.toSandbox || !this.helper) return false;` BEFORE taking (F7), then
  `takeClipboardFileAsync`; only `kind: 'text'` is written to the helper.
- Delete `lastSet` and its checks (the helper's marker check is the echo rule now; the host's gate answers `echo` for
  anything that still slips through).
- `changed(text)`: `!toPc` -> nothing; `text === null` -> `void putClipboardFileAsync(toPcFile, OTHER_FILE)`; text ->
  `clipboardFile(text)` (null = too big -> OTHER_FILE) -> `void putClipboardFileAsync(...)`. Writes are chained one
  at a time (`private sending: Promise<unknown>`), so an older copy can never land after a newer one.
- Log (through `o.log`, counts only, at most once per 10 minutes each): `'Clipboard: a copy could not be handed to the
  PC (' + n + ').'` when `putClipboardFileAsync` returns false; `'Clipboard: the helper could not set this clipboard ('
  + n + ').'` when `write` resolves false.

`src/guest/daemon/clipboard.ts` (on top of P2.5): the helper protocol v2 with ids and a `Map` of pending writes (as
port.ts); `changed <b64>` / `changed-other` unchanged.

#### A.9 Docs
- `docs/configuration.md` "Copy and paste": a copy reaches the other side in well under a second (drop any "0.2-0.7 s"
  wording); a PC copy goes in when you switch to the sandbox window **and while it is in front** (B3).
- `docs/troubleshooting.md` row "Copy from the sandbox does not reach the PC": add "the watcher log's last clipboard
  line counts copies, refusals and failures".
- `docs/design/clipboard.md`: a short "2026-12 fix" note at the top pointing here (event-driven helpers, protocol v2,
  claim-by-rename files, `other` files, B3).

#### A.10 Tests (Package A)
`clipboard` suite (fakes; extend the existing sections):
- files: `takeClipboardFile` of a valid file returns the text and leaves no `to-pc.json` and no `*.taking`; a file
  written under the plain name after the claim (simulate: claim, then write a new file, then finish) is still there
  afterwards; `{v:1, other:true}` gives `{kind:'other'}`; `{v:1, other:true, text:'x'}` is refused (strict).
- `putClipboardFileAsync` onto an existing target (on the local temp disk rename-over works, so test the fallback with
  an injected rename: give the function an optional `rename` parameter defaulting to `fs.promises.rename`, and pass
  one that throws EPERM while the target exists): returns true, the target holds the new value, no `.tmp` left; three
  failures -> false and no `.tmp`.
- gate: `pcChanged()` while in front returns true, while not in front false; after `toPc(X)` accepted and
  `pcChanged()`, `toPc(X)` again is `accept` (not echo); after `toSandbox(X)` sent and `sandboxOther()`,
  `toSandbox(X)` is `send` (not same).
- host bridge (fake port): a `pc-changed` event while in front writes `to-sandbox.json`; while not in front writes
  nothing; two offers at once run one after the other (the fake `read` resolves in reverse order; the file holds the
  second); an `other` file from the sandbox makes the next switch with the same PC text send it; the stop note matches
  `/failed \d+$/` and never holds the test text; after a fake port exit, `ensurePort` opens again after 1 s (inject
  `now`), not 60 s.
- port (new section `port protocol`, with a fake child: a `PassThrough` pair, no process): a `get` whose reply comes
  after its timeout does not resolve the next `set` (the late `got 1 ...` is ignored, `ok 2` resolves the set true);
  `pc-changed` reaches `onPcChanged`.
- guest bridge (fake helper): `take()` with no helper leaves `to-sandbox.json` in place; after the PC sent X, a later
  `changed(X)` writes `to-pc.json` (no lastSet); `changed(null)` writes the other file; two quick `changed` calls leave
  the newer text in `to-pc.json`.

`heavy-load` (C# section): compile lists gain `ClipboardEvents.cs` (`clipboardwatch` library: ClipboardText,
ClipboardEvents, ClipboardWatch; `clipboardbridge`: the four files; HostTools via `hostToolsSources`). Keep: usage exit
2 for both. Change: `HostTools clipboard-bridge --max-bytes 1024` with `input: ''` prints a first line `fg 0|1` and
exits 0 within 5 s (it must leave its message loop on stdin EOF).

`clipboard-live` (rewrite the isolation; live, Windows only):
- Run everything in a **private window station**, so the real clipboard is never touched and the suite can run inside
  our sandboxes (rdpclip or not). New `src/selftest/support/ClipboardHarness.cs` (C# 5, compiled by the suite):
  `CreateWindowStationW(null, 0, WINSTA_ALL_ACCESS, IntPtr.Zero)`, `SetProcessWindowStation`, `CreateDesktopW("sbxtest",
  ..., GENERIC_ALL)`, `SetThreadDesktop`; it then starts the helper given on its command line with
  `STARTUPINFO.lpDesktop = "<station name from GetUserObjectInformationW(UOI_NAME)>\\sbxtest"`, relays the helper's
  stdin/stdout, and understands one extra stdin line for itself, `harness-copy <b64>`, which writes that text to the
  (isolated) clipboard WITHOUT the marker, like a user's copy, answering `harness-ok` / `harness-fail`. If the station
  or desktop cannot be created, print `harness-unavailable <win32 error>` and exit 3: the suite then skips with that
  reason.
- Checks against `ClipboardBridge serve` in the harness: `ready`; `harness-copy` of a random text produces `changed
  <same b64>` within 500 ms; `set 7 <b64>` -> `ok 7` and NO `changed` line within 500 ms (marker); `get 8` -> `got 8
  <same>`; `harness-copy` of 2 MB of text -> `changed-other`; stdin close -> exit 0.
- `watch --parent <harness pid>` in the harness: one `changed` per `harness-copy`, none for a marked `set`.
- HostTools `clipboard-bridge` in the harness: `fg 0` first; `harness-copy` -> `pc-changed`; `set 3 <b64>` -> `ok 3`
  and no `pc-changed`; `get 4` -> `got 4 <same>`.
- Latency check (B4): from `harness-copy` to the `changed` line under 100 ms, median of 5 tries (print the numbers).
- Drop the rdpclip skip and the save/restore of the real clipboard (nothing real is touched any more); update the
  header comment.

**Acceptance A:** `npm run build` (commit `schemas/*.json` if changed); `npm test -- clipboard,clipboard-live,heavy-load,layout,engine,channel,sync`
prints `ALL TESTS PASSED` (live suites: run twice before calling a failure real); then a full `npm test`;
`npm run lint`; `npm run format:check`. Grep the diff for `note(`, `log(`, `warn(` next to `text`: no text logged.

**Pitfalls A:**
- C# 5 only: no `?.`, `nameof`, interpolation, expression bodies; csc from Framework64 v4.0.30319; ClipboardEvents.cs
  must also load through Add-Type in powershell.exe 5.1 (watch-clipboard.ps1).
- Keep delegates (WNDPROC, WINEVENTPROC) in static fields. `SetWinEventHook` out-of-context needs the hooking thread to
  pump messages: install it on the thread that calls `Run`.
- `Console.Out` from the stdin thread vs the window thread: only the window thread prints (the stdin thread only
  enqueues and wakes).
- Mapped folder rules: never rename over an existing file from the guest; `.taking` / `.tmp` names are removed by
  `clearClipboardFiles`.
- The guest daemon must not block: everything on the share is `fs.promises` (ESLint's blocking rule).
- `clipboard-bridge.ts` stays in `PURE_GUEST` (no runtime/session or runtime/log imports).

### Package B: `fix/ctrl-c-keys` (Sonnet)

Owns: `src/shared/web/ctrl-c.ts`, `src/shared/pty/ctrl-c.ts`, `src/host/tools/windows-terminal.ts`,
`src/selftest/channel.test.ts` (Ctrl+C checks), `src/selftest/agent-paths.test.ts` (WT settings checks),
`docs/configuration.md` (the `attach.confirmCtrlC` row only), `docs/troubleshooting.md` (row "Cannot select or copy
text"), `src/core/schema/profile.ts` (the confirmCtrlC description only). Note: `CtrlCDecider` is also used by the web
terminal; that is intended (same rules there), no `web/**` file changes.

#### B.1 Windows Terminal keys (`src/host/tools/windows-terminal.ts`) — B1
- `SETTINGS` gets `keybindings: [{ id: 'Terminal.CopyToClipboard', keys: 'ctrl+c' }, { id: 'Terminal.PasteFromClipboard', keys: 'ctrl+v' }]`
  with the comment `// Windows Terminal adds these two only to a settings.json it creates itself: without them Ctrl+C
  never copies and Ctrl+V never pastes (both went to the agent). Ctrl+C copies only when text is selected; otherwise
  it reaches the agent.`
- `TerminalSettingsSchema` (looseObject) gains `keybindings` and `actions`, each `z.array(z.looseObject({ keys:
  z.union([z.string(), z.array(z.string())]).optional() })).optional()`.
- New pure `export function withClipboardKeys(settings): settings | null`: for each of `ctrl+c` and `ctrl+v`, when no
  entry in `keybindings` or `actions` has that key (compare lowercased, with spaces removed; `keys` may be an array),
  append the binding to `keybindings`; null when nothing is missing (a user's own binding, or `"unbound"`, stays).
- `syncPwshProfile`: in the full-rewrite branch apply `withClipboardKeys` after `withCopyOnSelect`; in the text-edit
  branch, for each missing key append with `modify(edited, ['keybindings', -1], value, { isArrayInsertion: true, formattingOptions })`
  (when `keybindings` is absent, `modify(edited, ['keybindings'], [both missing], ...)`). Update the doc comment's
  list of default switches.

#### B.2 The guard (`src/shared/web/ctrl-c.ts`, `src/shared/pty/ctrl-c.ts`) — B2
- `CtrlCDecider`: `export const CTRL_C_REPEAT_MS = 120;` "Ctrl+C presses closer than this are a held key (auto-repeat)
  or one burst: one press." Field `lastPressAt = -Infinity`. In `ctrlC(nowMs)`, first:
  `const repeat = nowMs - this.lastPressAt < CTRL_C_REPEAT_MS; this.lastPressAt = nowMs;` then
  `if (this.selected) return 'copy';` then
  `if (repeat) { if (this.confirm) this.armedAt = nowMs; return 'hold'; }` (a repeat never sends, also without
  confirm), then the existing confirm logic unchanged. Holding the key re-arms the hold and never sends; a deliberate
  second press 120 ms to 1.5 s after the last one sends.
- `classifyInput`: focus reports `ESC [ I` and `ESC [ O` are neither keys nor mouse: strip them (`/\x1b\[[IO]/g`)
  before the `keys` test, so coming back to the window keeps "copied" (F2.4).
- `CtrlCGuard.push(chunk, nowMs)`: when the chunk contains `0x03` and does not contain the bracketed-paste start
  `ESC[200~` (a paste is sent untouched), split it at every 0x03: bytes between go through the existing
  classify/send path, each 0x03 goes through `decider.ctrlC(nowMs)` (the same `nowMs`, so the 2nd and later in one
  chunk are repeats); return the concatenation of what may be sent, `held` if any 0x03 was held, `copied` if any was
  copy. A chunk of only 0x03 bytes therefore sends at most one, and only when it confirms an earlier press.
- Comments at the top of both files: add rule 3 "a held key or a burst is one press".

#### B.3 Docs (Package B)
- `docs/configuration.md` `attach.confirmCtrlC` row: append "Holding Ctrl+C down counts as one press."
- `src/core/schema/profile.ts` confirmCtrlC description: the same sentence (then `npm run build` regenerates schemas).
- `docs/troubleshooting.md` row "Cannot select or copy text": in the sandbox window, select (copied at once), or
  Ctrl+C with text selected; Ctrl+V pastes.

#### B.4 Tests (Package B)
`channel` suite (Ctrl+C section):
- `push(Buffer.from([3,3]), t)` on a fresh guard sends nothing and is `held`; a further `push([3], t + 500)` sends 0x03.
- Auto-repeat: presses at 0, 40, 80, ..., 1000 ms (every 40 ms) send nothing; a press at 1400 ms sends one 0x03.
- `push(Buffer.from('a\x03b'), t)`: sends `ab`, `held` true.
- A bracketed paste holding 0x03 (`'\x1b[200~x\x03y\x1b[201~'`) is sent unchanged.
- After `clipboardChanged()`, a focus-in `push(Buffer.from('\x1b[I'), t)` then `push([3], t+10)` is `copied`.
- `confirm: false`: a lone press sends; a press 40 ms later does not.
- Existing checks keep passing (update only those that relied on presses closer than 120 ms; there are none in the
  current file at 1000/1499/5000 ms).
`agent-paths` suite (WT settings):
- `withClipboardKeys({})` adds both bindings; with `keybindings: [{ id: 'User.x', keys: 'Ctrl+C' }]` adds only ctrl+v;
  with `actions: [{ command: 'unbound', keys: ['ctrl+v'] }]` adds only ctrl+c; with both present returns null.
- `syncPwshProfile` on a temp data folder whose settings.json has comments and no keybindings: afterwards it parses,
  the comments are still there, and both bindings are present; run twice: the second run changes nothing (mtime or
  content equal).

**Acceptance B:** `npm run build`; `npm test -- channel,agent-paths,app,web,ui-text` prints `ALL TESTS PASSED`; full
`npm test`; `npm run lint`; `npm run format:check`.

**Pitfalls B:** the decider is pure (no node imports: the web bundle uses it). Backslash escapes in TS strings: write
with the Edit tool. `windows-terminal.ts` writes into the data folder: keep `assertNoLinks`, the size cap and
`assertTestWritable`; tests use `t.dir` only.

### Order
A and B are independent (no shared file). Merge both into the release branch, then one full `npm test` by the
coordinator. Version bump per the usual rule (minor: behaviour changes B1-B4).

---

## 3. For the owner to check on the real PC
1. **Which terminal you press Ctrl+C in**: the sandbox window (Windows Terminal inside it) or `sandbox attach` in a
   terminal on your PC (which one: Windows Terminal, VS Code, conhost...). And whether you were holding Ctrl+C or
   tapping it twice when the agent stopped.
2. After the next launch with these fixes: in the sandbox window select text, press Ctrl+C, Alt+Tab to a PC app and
   paste at once; then copy on the PC, click into the sandbox and press Ctrl+V at once. Both should paste the new text
   the first time.
3. The watcher log on the PC (`host-sync-<set>.log` in the storage logs folder): the line `clipboard: copied N to this
   PC, M into the sandbox, refused R, failed F` when a sandbox closes, and any `clipboard: refused ...` lines. Send us
   these if copies still go missing.
4. That the foreground check sees your sandbox window: on the PC run `"<storage>\bin\HostTools-*.exe" clipboard-bridge
   --max-bytes 1024` in a terminal, click into the sandbox window and back: it must print `fg 1` then `fg 0`
   (Ctrl+Z, Enter to end it). If it never prints `fg 1`, the sandbox window's process name is not `WindowsSandbox*` on
   your Windows version, and every copy from the sandbox is refused.
5. Whether you use a clipboard manager or a password manager that clears the clipboard on the PC (F4's stale echo
   rule; fixed by `pc-changed`, worth confirming).
