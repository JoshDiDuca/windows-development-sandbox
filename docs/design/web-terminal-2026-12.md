# Web terminal: no blinking, perfect input, no performance cost (2026-12)

Owner's words: "stop the blinking, get it perfect"; "once I'm focused, it all needs to work" (arrow keys, typing, Enter
in Claude's questions); "extremely well optimized, not taking a hit on performance for both browser and definitely the
sandbox". Diagnosis and plan by the lead (Opus); a Sonnet agent implements on `fix/web-terminal`
(`.worktrees/web-terminal`); the lead reviews against the evidence below and signs off before any merge.

Status: diagnosis done, before-evidence recorded; nothing of the fix is written yet (this file is the only commit).

## 1. What was measured (before, master 1.37.0 build, this sandbox)

Harness (kept in `.worktrees/notes/web-terminal/tools/`, results next to it): the build's own web preview
(`dist/selftest/support/web-preview.js`, real server, real app, real `TerminalBridge`) with its first session pointed
at a **real ptyhost.exe** (compiled from `sandbox/csharp/PtyHost.cs`, `PTYHOST_CONPTY` = the sandbox's conpty.dll
1.25, or unset for Windows' own ConPTY) running either `tui.js` (a full-screen redraw at 30 fps; every row carries the
frame number, so a render is classified whole / torn / partial / blank by a MutationObserver on `.xterm-rows`) or
`cmd.exe`. Playwright drives Edge (`channel: 'msedge'`). `run.sh <root> <label> <scenarios> <warm s> <command>
[rows]`; `KIND=win` for Windows' ConPTY; `BIGFILE=` for throughput. The raw ptyhost byte streams are in
`notes/web-terminal/before-bytes/` (`record.mjs`, `show.mjs`).

| Case | Result (before) |
| --- | --- |
| Redraw, conpty.dll, Claude-style (erase lines + rewrite, `?2026` sync) | 92/92 renders whole |
| Redraw, conpty.dll, clear-screen each frame, with and without sync | 99/99 whole |
| **Redraw, Windows' ConPTY, clear-screen each frame** | **96 of 191 renders blank** (the screen flashes 15 times a second) |
| Redraw, Windows' ConPTY, Claude-style | 193/193 whole, but 2 renders per frame |
| **Reconnect** (socket dropped, page reconnects) both kinds | **4 blank renders** ~500-575 ms after the drop, then whole |
| Back from another page of the app (`/v/sessions` -> `/s/<id>`) | a brand-new terminal; first whole render 93 ms after mount (blank until then) |
| Window edge dragged (12 sizes in 600 ms) | 1 resize sent (debounce works) |
| 5 clicks toolbar -> terminal | **5 resize messages sent** (`claim()` on every focus) |
| Idle shell, browser main thread | 0.7 ms/s (fine) |
| Keypress -> echo (cmd.exe, loopback) | median 51 ms, p90 52 ms |
| `type` of a 4.2 MB file in cmd | 12.5 s, 0.33 MB/s, **main thread busy 7.6-8.1 s**, **ptyhost 9.0 s CPU** |
| Same file, a raw TCP viewer instead of the browser | 11.5 s, **59 671 OUTPUT frames of 73 bytes average** (one per line) |

Byte-level evidence (Windows' ConPTY): `ESC[2J` arrives as a 4-byte message of its own (63 of 63 frames) and the
repaint 15 ms later; `ESC[?2026h` and `ESC[?2026l` are passed through at once as two empty messages and the content
follows later, so synchronized output cannot help there. With conpty.dll each frame is one message with its markers.
Claude Code itself (recorded through ptyhost + conpty.dll): every redraw, also after a resize, is one
`ESC[?2026h ... ESC[?2026l` block of erase-line + rewrite (no `ESC[2J`); at start it sends queries (`ESC[c`,
`ESC[>0q`, `ESC[?u`, OSC 7501, `ESC[6n` after a resize) and sets `?2004h ?2031h ?1004h`, kitty keys `ESC[>5u`,
modifyOtherKeys `ESC[>4;2m`. xterm.js 6.0 supports `?2026` (1 s safety timeout) but not kitty keys / modifyOtherKeys /
win32-input (`?9001`).

Also found: the master `dist/web` in the main checkout is stale (no WebGL probe); in this sandbox a page whose WebGL
addon gets a (software) context **freezes for good** (renderer main thread stuck; CDP cannot even pause it). The source's
`failIfMajorPerformanceCaveat` probe avoids it here; nothing guards a GPU that passes the probe and then hangs or loses
the context repeatedly.

## 2. The causes of blinking, in order of how often the owner meets them

1. **Every (re)connect blanks the screen, then replays.** `connection.ts` calls `events.reset()` (`term.reset()`) the
   moment the bridge says `ready`, which the bridge sends right after HELLO, before ptyhost's replay arrives. Between
   the two the renderer paints an empty screen (evidence: 4 blank renders). It happens on every reconnect: a Wi-Fi blip,
   the 2-minute hidden-tab release coming back (`HIDDEN_RELEASE_MS`), the server's heartbeat drop, ptyhost dropping a
   viewer whose outbox (4096 frames) filled under heavy output, `Reconnect`.
2. **Every return to the terminal page builds a new terminal.** Leaving to any other page unmounts `TerminalView`,
   disposes xterm and closes the socket; coming back makes a new xterm (blank), waits for `document.fonts.ready`,
   reconnects and replays up to 4 MB (`MaxReplay`) of history. Blank for ~100 ms locally, longer on a LAN or a phone,
   and the scroll position and selection are lost.
3. **Windows' own ConPTY splits a clear from its repaint** (when conpty.dll is off, failed to download or failed to
   load: `pseudo console: windows (conpty.dll failed ...)` in the ptyhost log). Half the renders blank (table above).
4. **Focus forces resizes.** `claim()` sends a resize on every textarea focus (each click into the terminal, each
   alt-tab back). With Windows' ConPTY ptyhost's `Apply` always does `Resize(h-1)` + `Resize(h)` = two full repaints
   of the program per click. With conpty.dll it is a no-op unless another viewer (the sandbox's own window, `attach`)
   owns the size, and then every click makes Claude Code redraw everything at the other size.
5. **The cursor blinks** (`cursorBlink: true`): in a shell, PowerShell or any program that shows the cursor.
6. **Heavy output stutters**: one WebSocket message and one `term.write` per ptyhost frame (60 k messages for one
   `type`), plus a `TextDecoder` pass over every chunk (`hasClipboardWrite`), keep the main thread busy 8 s of 12.5 s.

## 3. The fix package (literal)

Rules for the implementer: the web only renders; protocol changes stay compatible both ways (old ptyhost with new
bridge and browser, new ptyhost with old bridge); guest data is bounded and validated; no new timers that run while
nothing happens; nothing added per byte on the sandbox or host side. Edit tool only. Commit plainly (no
`Co-Authored-By`, no "Generated with"). Do not touch the shell, other pages or styles (another agent owns them), except
the one App-level line named in 3.3.

### 3.1 Seamless reconnect (cause 1): `web/src/terminal/`

New pure module `web/src/terminal/resync.ts`, class `Resync` (no DOM; unit-tested):
- `begin()`: on `ready`. From now output is a replay: returns nothing yet.
- `output(bytes): Uint8Array[]` while resyncing: the first call returns `[RIS_SYNC, bytes]` where
  `RIS_SYNC = ESC c ESC [ ? 2 0 2 6 h` (full reset, then synchronized output: xterm draws nothing until it ends, so the
  old screen stays up until the new one is complete); later calls return `[bytes]`.
- `replayed(): Uint8Array[]`: on the new `replayed` message (3.2) or on the fallback (below): returns
  `[ESC [ ? 2 0 2 6 l]` once and ends resyncing.
- Fallback for an old ptyhost without the marker: the view calls `replayed()` when no output arrived for 60 ms after
  the last chunk, or 800 ms after `begin()`, whichever first (one `setTimeout`, re-armed per chunk only while
  resyncing; none otherwise). xterm's own 1 s timeout is the last safety net.
- `connection.ts`: replace `events.reset()` on `ready` with `events.resync()`; add `replayed` handling.
- `TerminalView.tsx`: route `output` through the resync helper; remove `reset: () => term.reset()`.
- Terminal reports during a resync are not typed into the program: while resyncing, `onData` text that is only
  replies (CPR `ESC[<n>;<n>R`, DA `ESC[?...c` / `ESC[>...c`, DECRPM `ESC[?...$y`, XTVERSION `ESC P>|...ESC \`,
  focus `ESC[I`/`ESC[O`, OSC colour replies) is dropped: the replay repeats the program's old queries and xterm would
  answer them again into Claude's input. Pure function `isTerminalReply(text)` in `resync.ts`, bounded regexes, tests.

### 3.2 Protocol: mark the end of the replay

- `sandbox/csharp/PtyHost.cs`: new host -> client frame `22 REPLAYED` (empty payload), queued in `Admit` right after
  the replay chunks, inside the same `replayGate` lock, for viewers (not ControlOnly/Query). Header comment lists it.
  Old viewers ignore unknown frame types (bridge `default: break`; `shared/pty/terminal.ts` if/else chain): checked.
- `src/shared/pty/protocol.ts`: `FrameType.Replayed = 22`.
- `src/host/web/bridge.ts`: on `FrameType.Replayed` send text `{"t":"replayed"}`; with Windows' ConPTY (no replay,
  the program repaints on attach) send it too, after the first output or 300 ms after HELLO.
- `src/shared/web/protocol.ts`: `ServerMessage` gains `{ t: 'replayed' }`; `web/src/terminal/messages.ts` parses it.
  An old page ignores unknown server messages (it returns null): checked. **Client -> server messages must stay
  `resize` / `flow` only**: `parseClientMessage` closes the socket on anything else (an old server with a new page).
- Ordering is already right: the bridge's `ready` precedes all output; ptyhost queues replay + live under one lock
  (no output lost or doubled between them). Add a self-test for the marker position.

### 3.3 Keep terminals alive across pages (cause 2)

- New `web/src/terminal/live-terminals.ts`: a module-level cache `Map<sessionId, LiveTerminal>` holding the xterm
  `Terminal`, its addons, its `TerminalConnection` and its host `div`. `TerminalView` takes one from the cache (or
  makes one) and moves its `div` into its own container (`appendChild`; xterm keeps working when its element moves;
  call `fit` + `refresh(0, rows-1)` after the move, and with WebGL `webgl.clearTextureAtlas()`), and gives it back on
  unmount instead of disposing.
- A cached terminal keeps its socket for 2 minutes after its page was left (the same `HIDDEN_RELEASE_MS` rule), then
  suspends (socket closed, xterm kept). Coming back to a suspended one resumes with the seamless resync of 3.1. At most
  4 cached terminals (least recently shown disposed first); `sessions.list` showing a session gone disposes it.
- While cached and not shown, output is still written (xterm keeps the screen right) but nothing renders (xterm skips
  rendering of a detached element). No timers.
- `App.tsx` stays as is (the cache lives under `web/src/terminal`).

### 3.4 Windows' ConPTY clear split (cause 3): browser side, zero sandbox cost

- In `resync.ts` (or `chunks.ts`), pure `ClearJoiner`: when a chunk **ends** with `ESC[2J` (optionally followed by
  `ESC[H`/`ESC[1;1H`/`ESC[3J`) and the session's console kind is `windows`, append `ESC[?2026h` after it; the next chunk
  is prefixed with `ESC[?2026l` unless the next chunk itself ends with a clear. A 50 ms timer ends a dangling sync
  (only armed in that state). The bridge sends the console kind in `ready` (`{t:'ready', console:'windows'|'conpty'}`;
  old pages ignore the extra field; it is read from the CONSOLE frame, which arrives right after HELLO: hold `ready` until
  CONSOLE or 300 ms).
- Acceptance: the Windows' ConPTY clear-screen case renders 0 blank of N.

### 3.5 No resize on focus unless needed (cause 4)

- `TerminalView.tsx`: `claim()` only when this terminal is not known to own the size: keep `owned = true` after this
  connection sent a resize or typed, and set `owned = false` when the bridge reports that another viewer took the size.
  Until the server can say so, the simplest correct rule: claim on focus only if the last 10 s saw no keystroke or
  resize from this terminal.
- `PtyHost.cs` `ClientHub.Resize`: if `sizeOwner == client` and the size did not change, return without `Apply`
  (Windows' ConPTY then no longer repaints twice per click). `TakeOwnership` from `Admit` still repaints on attach.

### 3.6 Renderer, options, CPU (causes 5 and 6, and the WebGL freeze)

- `cursorBlink: false` (the program decides: xterm honours `CSI ? 12 h/l` and `DECSCUSR` blinking styles itself).
- WebGL: keep the probe; load the addon only after the first output has rendered; a **watchdog**: if two
  `onContextLoss` happen within 60 s, or a render takes > 1 s, dispose WebGL for this page (DOM renderer) and remember
  it in `localStorage` (`terminal-renderer: dom`) so the next page does not try again. Never load WebGL on a page that
  already lost it. (The freeze above is a page hang; the watchdog cannot catch a native hang, so the probe stays the
  first line.)
- Batch output per animation frame: queue incoming chunks and call `term.write` once per `requestAnimationFrame` with
  the joined bytes (copy into one `Uint8Array`); flow control counts bytes as now. The clipboard check
  (`hasClipboardWrite`) runs only on chunks that contain `ESC]52` (byte scan for `0x1b 0x5d 0x35 0x32`, no decoder).
- Keep React out of the hot path: state callbacks only on state changes (they are now); no setState per chunk.
- `TerminalPage` is imported lazily (`React.lazy`) so xterm and its addons are a separate chunk loaded on terminal
  pages only: change `scripts/bundle-web.mjs` to `splitting: true, format: 'esm'` only if the bundle supports it;
  else leave as is and say so (do not restructure the build for this).

### 3.7 Sandbox and relay cost (performance gate)

- `PtyHost.cs` `Client.Write`: after taking a frame, also take every frame already queued (`TryTake` loop) up to
  64 KiB and write them with one `Stream.Write`; consecutive OUTPUT frames are merged into one OUTPUT frame. No new
  thread, no timer. Expected: the 59 671-frame `type` becomes a few hundred writes; ptyhost CPU must drop.
- `bridge.ts`: frames read in one `data` event are sent as one WebSocket message per event (concatenate the filtered
  OUTPUT payloads of that event) instead of one per frame.
- Bound the per-viewer outbox by bytes, not only frames (4096 frames x 64 KiB = 256 MiB worst case): count queued
  bytes; past 8 MiB the viewer is dropped as now (it reconnects and resyncs seamlessly with 3.1).
- Zero cost with no web client: nothing new runs unless a viewer is attached (no timers, no per-byte work in
  `Broadcast`).

### 3.8 Input (owner: "once I'm focused, it all needs to work")

`attachCustomKeyEventHandler` in `TerminalView.tsx` becomes a pure, tested `web/src/terminal/keys.ts`
`mapKey(event, state) -> 'xterm' | 'drop' | { send: string }`:
- **Shift+Enter / Ctrl+Enter -> `ESC CR`** (`\x1b\r`, what Claude Code's `/terminal-setup` makes terminals send for a
  newline). xterm alone sends `\r`, so today Shift+Enter submits the prompt.
- Ctrl+C / Ctrl+D / Ctrl+Z / Ctrl+\ keep the 1.37.0 rules (`CtrlCDecider`, hint throttled to one per
  `CTRL_C_HINT_GAP_MS`).
- Ctrl+V / Ctrl+Shift+V: let the browser paste (xterm's paste handler: bracketed when the program set `?2004h`, CRLF ->
  CR); do not send `\x16`. Ctrl+Shift+C copies the selection.
- Every other key goes to xterm unchanged (arrows, Home/End, PgUp/PgDn, F1-F12, Alt+key as `ESC key`, Tab,
  Shift+Tab `ESC[Z`, Esc at once). The page must not take any key while the terminal has focus: check the command
  palette (`mod+K`, `/`) and `mod+shift+F` ignore the xterm textarea (`mod+shift+F` is registered with `[]` as
  tags-to-ignore, so it fires inside the terminal: keep it only when the terminal is not focused, or make it
  Ctrl+Shift+F only when not focused, and keep the toolbar button).
- Paste larger than 32 KiB keeps order (sent in order on one socket; check the bridge never reorders) and nothing is
  truncated below `MAX_CLIENT_MESSAGE_BYTES` chunks.
- IME and dead keys: xterm's composition handling; nothing in `mapKey` may act on `e.isComposing` / `keyCode 229`.
- Focus: focus on open (not read-only), on click, after reconnect and after leaving the find box; a redraw, a
  `sessions.list` refetch or a state change never moves focus.

### 3.9 Tests (tricky logic only)

`src/selftest/web.test.ts` (or the suite that already covers `web/src/terminal`):
- `Resync`: begin -> first output gets `RIS + ?2026h`, replayed -> `?2026l` once; fallback timing via an injected
  clock; no output lost or doubled across begin/replayed (concatenation equals input).
- `isTerminalReply`: CPR, DA1/DA2, DECRPM, XTVERSION, focus are replies; `a`, `ESC[A`, a paste are not.
- `ClearJoiner`: chunk ending in a clear gets sync; next chunk ends it; a chunk with a clear in the middle is untouched.
- `mapKey`: Shift+Enter -> `\x1b\r`; Ctrl+C rules unchanged; composition events untouched.
- ptyhost: a late viewer gets CONSOLE, modes, replay, then REPLAYED, then live output (extend the existing live-terminal
  late-viewer test); `Client.Write` merging keeps byte order.

## 4. Acceptance (the lead re-runs these; numbers in the merge report)

Run `notes/web-terminal/tools/run.sh` on the fixed build exactly as for "before" (labels `after-*`), plus `VIDEO=1`
for recordings, and the end-to-end Claude Code scenario below. Every row must be at least as good as before; the
starred ones must change as stated.

| Check | Before | Must be |
| --- | --- | --- |
| * Reconnect, both kinds: blank renders | 4 | 0 |
| * Back from another page: first whole render | 93 ms, new terminal | < 20 ms, same terminal, scroll kept |
| * Windows' ConPTY clear-screen redraw: blank renders | 96/191 | 0 |
| * Clicks into the terminal: resize messages | 5 / 5 clicks | 0 |
| Redraw with conpty.dll (Claude-style, clear-style) | all whole | all whole |
| Edge drag: resizes sent | 1 | 1 |
| Idle shell: page main thread | 0.7 ms/s | <= 0.7 ms/s; cursor not blinking |
| Keypress -> echo median / p90 | 51 / 52 ms | <= 51 / 52 ms |
| * 4.2 MB `type`: page main thread | 7.6-8.1 s | at most half |
| * 4.2 MB `type`: ptyhost CPU | 9.0 s | at most half |
| 4.2 MB `type`: wall time | 12.5 s (raw viewer 11.5 s) | <= 12.5 s |
| Relay (web server node) CPU for the same run | measure (`run.sh` prints it; the probe for the preview PID must be fixed: use the PID listening on the web port) | not above before |
| Memory: page heap after 10 min of Claude-style redraw | measure | bounded (scrollback 10 000) |

End-to-end, Playwright (msedge) against a **real Claude Code session** under ptyhost + conpty.dll (no prompt is sent
to the API: only local UI), with a screenshot per step and a video:
1. Open the session page: the terminal has focus without a click.
2. Type `/`: the command menu opens; Down/Up move the selection; typing filters; Esc closes it.
3. Type a two-line prompt with Shift+Enter between the lines; move with Left/Right/Home/End; Backspace; the text is
   right on screen and in the box; Ctrl+U or Esc clears it (do not submit).
4. Trigger a permission/option list without the API (Claude Code's `/config` or `/model` list): Up/Down move,
   Enter confirms, Esc cancels; Tab and Shift+Tab cycle where the screen offers them (Shift+Tab = mode switch).
5. Paste 100 KB of text into the prompt: it arrives in order, whole, as one bracketed paste; then clear it.
6. During steps 2-5: zero blank or torn renders, cursor where the program put it, no leftover characters; the
   command palette never opened; drop the socket once (reconnect: no blank render, the prompt text still there).
7. Resize the window while typing: one resize, Claude redraws once, nothing typed is lost.
8. Mouse: drag-select text and Ctrl+C copies it (hint shown at most once per 4 s); wheel scrolls the scrollback.

Then the lead compares the before/after videos and numbers and signs off, or sends it back.

## 5. Left for later (not in this package)

- kitty keyboard protocol / modifyOtherKeys in xterm.js (not supported in 6.0): Shift+Enter is covered by `ESC CR`.
- Several viewers all answering a program's queries (each viewer's xterm answers `ESC[6n`): ptyhost could forward
  replies only from the size owner. Needs its own small design.

## Owner report 2026-12-21: chat repeats when scrolling up

In the web terminal, scrolling up shows the chat repeated. Suspects: (1) the history replay is written into an xterm that already holds it (page revisit, reconnect, or `ready` before replay), so the scrollback gets a second copy; (2) Claude Code redraws (a clear plus a full repaint, or a resize repaint) land in the scrollback because the server-side buffer keeps every frame; (3) both the ptyhost replay and the bridge outbox resend the same bytes after a reconnect. Acceptance: after 10 reconnects, 5 page revisits and 5 resizes during a long Claude session, the scrollback holds each line of the chat exactly once (compare it against a local Windows Terminal capture of the same session).

### Findings (after-review/chat-real, chat-real2, real Claude Code)
- Reconnects and revisits with no resize in between: exact (suspects 1 and 3 are fixed by 3.1 and 3.3).
- **Live, after resizes:** the last 1-3 messages that were on screen gain 2-6 extra copies (`26x5`, `27x8`). Claude
  Code redraws its live region after every resize; what was on screen at the old width scrolls into the scrollback.
  The same stream fed into any xterm gives the same result, so this is the program's own behaviour. It is not the
  bug below, and 3.10 does not change it (see the 3.10 acceptance).
- **Reconnect or reload after resizes: every message x4-6 (the owner's bug).** ptyhost's replay is one raw stream
  written at several widths; replayed into one xterm at one width, every cursor-up/erase redraw that assumed another
  width misses its lines, and each redraw leaves a copy.

## 3.10 Replay at the widths it was written at (fix for the owner's "chat repeats")

Chosen design: **size markers in ptyhost's replay; the browser replays each segment at its own size and lets xterm
reflow**. The browser's xterm then ends in the same state as a terminal that lived through the session and its
resizes, so a reload equals what the live page showed.

Rejected: a headless xterm per session in the web server (`@xterm/headless` + `addon-serialize`). Its costs:
- 7-14 MB of PC memory per session (10 000 lines x 120 cols x 12 bytes per cell);
- a second parse of all output on the PC;
- a new one-upstream fan-out design in the bridge;
- it still gets the history from before the web server first attached as the mixed-width replay, so the bug stays
  for any session older than the page.

Byte-offset resume is not needed: reconnects and revisits are already exact, with the terminal kept (3.3) and the
scrollback reset (3.1).

1. **`sandbox/csharp/PtyHost.cs`, `ClientHub`** (C# 5):
   - Keep `List<SizeMark> marks` (a struct: `long Offset; short Cols; short Rows`) beside `replay`, guarded by
     `replayGate`.
   - In `Record`:
     - when a clear empties the replay, set `marks` to one entry `(0, cols, rows)` (the current size);
     - when the cap trims the replay at `from + 1`, keep the last mark at or before the cut as `(0, its cols, its
       rows)`, drop the marks before it, and subtract the cut from the later offsets.
   - In `Apply`, when the size really changes: take `replayGate` and append `(replay.Length, width, height)` (replace
     the last mark when its offset equals `replay.Length`), then call `console.Resize`. Taking the lock first means
     output produced after the resize lands after the mark.
   - Cap at 1024 marks; past that, drop the oldest one (that history replays at the wrong width: graceful).
   - Passthrough (conpty.dll) only, since Windows' ConPTY has no replay. Nothing per byte; one list entry per resize.
2. **Protocol:**
   - New host -> client frame `23 SIZE [cols:2][rows:2]`, sent only inside `Admit`'s replay. Instead of fixed 64 KiB
     chunks, split the replay at the mark offsets: `SIZE(first mark)`, then OUTPUT chunks up to the next mark,
     `SIZE`, and so on, then `REPLAYED`. Live output gets no SIZE frames.
   - `FrameType.Size = 23` in `src/shared/pty/protocol.ts`, and the frame in the header comment.
   - The CLI viewer (`shared/pty/terminal.ts`) ignores frame 23. Checked: it is an if/else chain with no default
     action.
3. **`src/host/web/bridge.ts`:** turn `FrameType.Size` into the text message `{"t":"size","cols":c,"rows":r}`,
   validated: integers within `MIN_COLS..MAX_COLS` and `MIN_ROWS..MAX_ROWS`, else drop the frame (the guest is
   hostile). Flush the output before it, as for the other status messages. Add `{ t: 'size'; cols; rows }` to
   `ServerMessage`. An old page ignores it, which behaves like today.
4. **Browser (`web/src/terminal/live-terminals.ts`, `connection.ts`, `messages.ts`), during a resync only:**
   - On `size`, flush the queued output (`term.write` of the batch), then `term.resize(cols, rows)`.
   - Suppress `onResize -> connection.resize` and the fit observer while resyncing: nothing reaches the server.
   - On `replayed`, after `?2026l` is queued, refit to the page's own size: one `fit`, and this one sends a resize
     only if it differs from the size last sent by this terminal.
   - All of this stays inside synchronized output, so nothing is drawn between segments (verify that xterm 6 defers
     rendering across `resize` while `?2026h` is on; if it does not, hide the screen element for the resync and say
     so).
   - A `size` outside a resync is ignored.
5. **Tests (tricky logic only):**
   - ptyhost: marks survive a clear and a cap trim (the first segment's size is the size in force at the cut), and a
     late viewer gets `SIZE, OUTPUT.., SIZE, OUTPUT.., REPLAYED` with the bytes concatenating to the replay (extend
     the late-viewer test in `live-terminal`).
   - bridge: a SIZE frame out of range is dropped.
   - web: the resync applies sizes in order and sends no resize to the server.
6. **Acceptance:**
   - Re-run the real-Claude chat script (after-review/chat-real2): after 5 resizes, then 3 reconnects and a reload,
     every marker count equals the live count before the reconnect (the `26x5`/`27x8` program duplicates may remain;
     nothing else repeats; today it goes from `30x2` to `1x4 .. 6x6`).
   - Re-run the performance rows of section 4: ptyhost CPU and relay CPU not above the after-review numbers
     (78-94 ms, 31 ms).
   - Run one with an old ptyhost (no SIZE frames): behaves as today.
