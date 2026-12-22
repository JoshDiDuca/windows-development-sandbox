// The PC's clipboard helper: one long-running `HostTools clipboard-link` (native/csharp/HostTools/HostClipboard.cs).
// Only commands and counters pass here, never text.
import { spawn, type ChildProcess } from 'node:child_process';
import { isWin } from '../../core/util/index.js';
import { CLIPBOARD_MAX_BYTES, lineFeed } from '../../shared/clipboard/index.js';
import { hostToolsExe } from '../native.js';
import { selfTestRunning } from '../test-guard.js';

export interface HostClipboardPort {
  onLine(listener: (line: string) => void): void;
  onExit(listener: () => void): void;
  send(line: string): void;
  /** Closes its input: the helper ends, and its connection with it. */
  stop(): void;
}

class HostToolsClipboard implements HostClipboardPort {
  private ended = false;

  constructor(private readonly child: ChildProcess) {
    child.stdout?.setEncoding('utf8');
    child.stdin?.on('error', () => undefined);
  }

  onLine(listener: (line: string) => void): void {
    this.child.stdout?.on('data', lineFeed(listener));
  }

  onExit(listener: () => void): void {
    const ended = (): void => {
      if (this.ended) return;
      this.ended = true;
      listener();
    };
    this.child.on('error', ended);
    this.child.on('exit', ended);
  }

  send(line: string): void {
    if (!this.ended && this.child.stdin?.writable) this.child.stdin.write(line + '\n');
  }

  stop(): void {
    this.child.stdin?.end();
  }
}

/** HostTools clipboard-link; null off Windows, in the self-test, or when HostTools cannot be built. */
export function openHostClipboard(storageRoot: string): HostClipboardPort | null {
  if (!isWin || selfTestRunning()) return null;
  const tools = hostToolsExe(storageRoot);
  if (!tools) return null;
  try {
    return new HostToolsClipboard(
      spawn(tools, ['clipboard-link', '--max-bytes', String(CLIPBOARD_MAX_BYTES)], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      }),
    );
  } catch {
    // Could not start it: no bridge.
    return null;
  }
}
