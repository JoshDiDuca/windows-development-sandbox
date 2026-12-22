// The text clipboard bridge (sandbox.clipboard "text"): how the PC's helper finds and proves itself to the sandbox's.
// The text itself never passes through this program: it goes from helper to helper (sandbox/csharp/ClipboardLink.cs).
// Built-ins and zod only (the guest bundles this).
import crypto from 'node:crypto';
import { z } from 'zod';

export const CLIPBOARD_MAX_BYTES = 1024 * 1024;
/** Below Windows' own range for outgoing connections (49152 and up), away from the ports dev servers like. */
const PORT_FROM = 43000;
const PORT_TO = 46000;
/** A helper's lines to this program are a few words. */
const MAX_LINE = 200;

/** One launch's connection: the port the sandbox's helper listens on, and the token it asks for. */
export const ClipboardLinkSchema = z.strictObject({
  port: z.number().int().min(1024).max(65535),
  token: z.string().regex(/^[0-9a-f]{64}$/),
});
export type ClipboardLink = z.output<typeof ClipboardLinkSchema>;

export function newClipboardLink(): ClipboardLink {
  return { port: crypto.randomInt(PORT_FROM, PORT_TO), token: crypto.randomBytes(32).toString('hex') };
}

/** Splits a helper's output into lines; what is too long to be one of its lines is dropped. */
export function lineFeed(onLine: (line: string) => void): (chunk: string) => void {
  let rest = '';
  return (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = (lines.pop() ?? '').slice(0, MAX_LINE + 1);
    for (const line of lines) if (line.length <= MAX_LINE) onLine(line.trim());
  };
}
