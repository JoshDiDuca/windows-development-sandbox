// The daemon's clipboard bridge (sandbox.clipboard "text"): starts ClipboardBridge.exe (compiled from sandbox\csharp
// each boot) with this launch's port and token, and lets the PC reach it. The helper's rules: ClipboardBridge.cs.
import { spawn } from 'node:child_process';
import { CLIPBOARD_MAX_BYTES, lineFeed, type ClipboardLink } from '../../shared/clipboard/index.js';
import { CLIPBOARD_RULE, hostRuleCommands } from '../../shared/network/firewall-rules.js';
import { longPath, runAsync } from '../network/firewall.js';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { errMsg } from '../../core/util/errors.js';
import { warn } from '../runtime/log.js';
import { isWin, testMode } from '../runtime/paths.js';
import { session } from '../runtime/session.js';
import { GuestClipboardBridge, type GuestClipboardHelper } from './clipboard-bridge.js';

function openHelper(exe: string, link: ClipboardLink, sides: string): GuestClipboardHelper | null {
  const bytes = String(CLIPBOARD_MAX_BYTES);
  const args = ['serve', '--max-bytes', bytes, '--sides', sides, '--listen', 'any', '--port', String(link.port)];
  try {
    const child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.on('error', () => undefined);
    // Not on the command line: every program can read those.
    child.stdin.write('token ' + link.token + '\n');
    child.stdout.setEncoding('utf8');
    return {
      onLine: (listener) => child.stdout.on('data', lineFeed(listener)),
      onExit: (listener) => {
        let ended = false;
        const once = (): void => {
          if (!ended) listener();
          ended = true;
        };
        child.on('error', once);
        child.on('exit', once);
      },
      stop: () => child.stdin.end(),
    };
  } catch (e) {
    warn('Clipboard: the helper could not start: ' + errMsg(e).slice(0, 300));
    return null;
  }
}

/** link: from the launch's one-shot secrets; without it (a daemon started a second time) there is no bridge. */
export async function startClipboardBridge(link: ClipboardLink | undefined): Promise<void> {
  const settings = session.clipboard;
  if (!settings?.bridge || !isWin || testMode) return;
  if (!link) {
    warn('Clipboard: this launch has no clipboard key, so nothing is copied between the PC and the sandbox.');
    return;
  }
  const exe = await ensureCompiledAsync('clipboardbridge');
  await runAsync(hostRuleCommands(CLIPBOARD_RULE, longPath(exe), link.port));
  const sides = settings.toPc && settings.toSandbox ? 'both' : settings.toPc ? 'toPc' : 'toSandbox';
  new GuestClipboardBridge({ open: () => openHelper(exe, link, sides), log: warn }).start();
}
