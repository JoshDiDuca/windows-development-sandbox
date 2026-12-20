// The daemon's clipboard bridge (sandbox.clipboard "text"): ClipboardBridge.exe (compiled from sandbox\csharp each
// boot) reports this clipboard's changes and sets the PC's text (helper protocol v2: every request has an id and its
// answer repeats it). The rules live in clipboard-bridge.ts. Never logs text.
import { spawn } from 'node:child_process';
import { CLIPBOARD_LINE_MAX, CLIPBOARD_MAX_BYTES, fromBase64Text, toBase64Text } from '../../shared/clipboard/index.js';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { errMsg } from '../../core/util/errors.js';
import { warn } from '../runtime/log.js';
import { isWin, run, testMode } from '../runtime/paths.js';
import { session } from '../runtime/session.js';
import { GuestClipboardBridge, type GuestClipboardHelper } from './clipboard-bridge.js';

const REPLY_TIMEOUT_MS = 5000;
/** Request ids are 1..ID_LIMIT (the helper takes up to 10 digits). */
const ID_LIMIT = 4_000_000_000;

/** The compiled helper, once it exists (openHelper is synchronous: the bridge asks again when this is still null). */
let helperExe: string | null = null;
/** True while the helper is being compiled. */
let building = false;
/** True once a build failed: a null open() is then a real failure, not a wait. */
let buildFailed = false;

/** Compiles the helper in the background and remembers where it is. */
function buildHelper(): Promise<string | null> {
  building = true;
  const done = (): void => {
    building = false;
  };
  return ensureCompiledAsync('clipboardbridge').then(
    (exe) => {
      done();
      buildFailed = false;
      return (helperExe = exe);
    },
    (e: unknown) => {
      done();
      buildFailed = true;
      warn('Clipboard: the helper could not be built: ' + errMsg(e).slice(0, 300));
      return null;
    },
  );
}

function openHelper(): GuestClipboardHelper | null {
  if (!helperExe) {
    if (!building) void buildHelper();
    return null;
  }
  try {
    const child = spawn(helperExe, ['serve', '--max-bytes', String(CLIPBOARD_MAX_BYTES)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const changes: ((text: string | null) => void)[] = [];
    const exits: (() => void)[] = [];
    const pending = new Map<number, { done: (ok: boolean) => void; timer: NodeJS.Timeout }>();
    let nextId = 1;
    let buffer = '';
    let dropping = false;
    let ended = false;
    const line = (text: string): void => {
      if (text.startsWith('changed ')) {
        const value = fromBase64Text(text.slice(8));
        changes.forEach((l) => l(value));
      } else if (text === 'changed-other') changes.forEach((l) => l(null));
      else {
        const match = /^(ok|fail) ([0-9]{1,10})$/.exec(text);
        const entry = match ? pending.get(Number(match[2])) : undefined;
        // No entry: a late answer (after its timeout): ignored.
        if (match && entry) {
          pending.delete(Number(match[2]));
          clearTimeout(entry.timer);
          entry.done(match[1] === 'ok');
        }
      }
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end < 0) break;
        const one = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (dropping) dropping = false;
        else if (one.length <= CLIPBOARD_LINE_MAX) line(one);
      }
      if (buffer.length > CLIPBOARD_LINE_MAX) {
        buffer = '';
        dropping = true;
      }
    });
    child.stdin.on('error', () => undefined);
    const finished = (): void => {
      if (ended) return;
      ended = true;
      for (const p of [...pending.values()]) {
        clearTimeout(p.timer);
        p.done(false);
      }
      pending.clear();
      exits.forEach((l) => l());
    };
    child.on('error', finished);
    child.on('exit', finished);
    return {
      onChange: (l) => changes.push(l),
      onExit: (l) => exits.push(l),
      write: (text) =>
        new Promise<boolean>((resolve) => {
          const b64 = toBase64Text(text);
          if (b64 === null || ended || !child.stdin.writable) return resolve(false);
          const id = nextId;
          nextId = id >= ID_LIMIT ? 1 : id + 1;
          const timer = setTimeout(() => {
            pending.delete(id);
            resolve(false);
          }, REPLY_TIMEOUT_MS);
          timer.unref();
          pending.set(id, { done: resolve, timer });
          child.stdin.write('set ' + id + ' ' + b64 + '\n');
        }),
      stop: () => {
        try {
          child.stdin.end();
        } catch {
          // Already closed.
        }
      },
    };
  } catch (e) {
    warn('Clipboard: the helper could not start: ' + (e instanceof Error ? e.message.slice(0, 300) : 'unknown error'));
    return null;
  }
}

export async function startClipboardBridge(): Promise<void> {
  const settings = session.clipboard;
  if (!settings?.bridge || !isWin || testMode) return;
  // The bridge starts either way: a helper that is not built yet makes openHelper return null, and it asks again.
  await buildHelper();
  new GuestClipboardBridge({
    run,
    toPc: settings.toPc,
    toSandbox: settings.toSandbox,
    open: openHelper,
    building: () => building && !buildFailed,
    log: warn,
  }).start();
}
