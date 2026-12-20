// The text clipboard bridge's file format (sandbox.clipboard "text"): one small JSON file per direction, holding the
// text as base64 and its hash, or `other` (the sandbox's clipboard is now something that is not text). Whatever the
// other side wrote is checked here before it is used: shape, base64, UTF-8, size and hash.
// Built-ins, zod and shared/io only (the guest bundles this).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { z } from 'zod';
import { readBoundedFile, readBoundedFileAsync } from '../io/index.js';

export const CLIPBOARD_MAX_BYTES = 1024 * 1024;
export const CLIPBOARD_BASE64_MAX = 4 * Math.ceil(CLIPBOARD_MAX_BYTES / 3);
export const CLIPBOARD_FILE_MAX_BYTES = 1_500_000;
/** The longest line a helper may print. */
export const CLIPBOARD_LINE_MAX = 1_500_000;
const PUT_ATTEMPTS = 3;
const PUT_RETRY_MS = 10;

const TextFileSchema = z.strictObject({
  v: z.literal(1),
  text: z
    .string()
    .max(CLIPBOARD_BASE64_MAX)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
/** "The sandbox's clipboard is now something that is not text": no content. */
const OtherFileSchema = z.strictObject({ v: z.literal(1), other: z.literal(true) });
export const ClipboardFileSchema = z.union([TextFileSchema, OtherFileSchema]);
export type ClipboardTextFile = z.output<typeof TextFileSchema>;
export type ClipboardFile = z.output<typeof ClipboardFileSchema>;
export const OTHER_FILE = { v: 1, other: true } as const;

/** What a file held: the text and its hash, or "something that is not text". */
export type ClipboardTaken =
  { readonly kind: 'text'; readonly text: string; readonly hash: string } | { readonly kind: 'other' };

/** sha256 (hex) of the text's UTF-8 bytes. */
export function textHash(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** The text as base64, or null when it is over the limit or holds a NUL. */
export function toBase64Text(text: string): string | null {
  if (text.includes('\0')) return null;
  const bytes = Buffer.from(text, 'utf8');
  return bytes.length > CLIPBOARD_MAX_BYTES ? null : bytes.toString('base64');
}

/** The text of canonical base64 holding valid UTF-8 within the limit and no NUL; null otherwise. */
export function fromBase64Text(b64: string): string | null {
  if (b64.length > CLIPBOARD_BASE64_MAX || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.toString('base64') !== b64 || bytes.length > CLIPBOARD_MAX_BYTES) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.includes('\0') ? null : text;
  } catch {
    // Not UTF-8: not text.
    return null;
  }
}

export function clipboardFile(text: string): ClipboardTextFile | null {
  const b64 = toBase64Text(text);
  return b64 === null ? null : { v: 1, text: b64, sha256: textHash(text) };
}

/** What a file the other side wrote holds: shape, base64, UTF-8, size and hash checked; null otherwise. */
export function openClipboardFile(value: unknown): ClipboardTaken | null {
  const parsed = ClipboardFileSchema.safeParse(value);
  if (!parsed.success) return null;
  if ('other' in parsed.data) return { kind: 'other' };
  const text = fromBase64Text(parsed.data.text);
  if (text === null) return null;
  const hash = textHash(text);
  return hash === parsed.data.sha256 ? { kind: 'text', text, hash } : null;
}

function claimName(file: string): string {
  return file + '.' + process.pid + '-' + Math.random().toString(36).slice(2) + '.taking';
}

function openBytes(bytes: Buffer | null): ClipboardTaken | null {
  if (!bytes) return null;
  try {
    const text = bytes.toString('utf8');
    return openClipboardFile(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text));
  } catch {
    // Not JSON: dropped.
    return null;
  }
}

/**
 * Takes the file: claims it by renaming it (a missing file is nothing to take; a newer file the writer puts down
 * meanwhile lands under the plain name and is taken next time, never deleted unread), then reads it (bounded, never
 * through a link) and deletes it. The checked content or null.
 */
export function takeClipboardFile(file: string): ClipboardTaken | null {
  const claimed = claimName(file);
  try {
    fs.renameSync(file, claimed);
  } catch {
    // Missing: nothing to take.
    return null;
  }
  try {
    return openBytes(readBoundedFile(claimed, CLIPBOARD_FILE_MAX_BYTES));
  } finally {
    fs.rmSync(claimed, { force: true });
  }
}

/** takeClipboardFile without blocking (the guest's daemon). The rename is also the cheap "is there anything" check. */
export async function takeClipboardFileAsync(file: string): Promise<ClipboardTaken | null> {
  const claimed = claimName(file);
  try {
    await fs.promises.rename(file, claimed);
  } catch {
    // Missing: nothing to take.
    return null;
  }
  try {
    return openBytes(await readBoundedFileAsync(claimed, CLIPBOARD_FILE_MAX_BYTES));
  } finally {
    await fs.promises.rm(claimed, { force: true }).catch(() => undefined);
  }
}

/**
 * Puts a file down on the mapped data folder (the guest writes there), where renaming over an existing file fails:
 * temp file, then rename; when the target is still there (the other side has not taken it), the older copy is removed
 * and the newer one replaces it. Not writeJsonAtomicAsync: that gives up after about 2 s and the copy is lost. True
 * when the file is down; the temp file never stays.
 */
export async function putClipboardFileAsync(
  file: string,
  value: ClipboardFile,
  rename: (from: string, to: string) => Promise<void> = fs.promises.rename,
): Promise<boolean> {
  const temp = file + '.' + process.pid + '-' + Math.random().toString(36).slice(2) + '.tmp';
  try {
    await fs.promises.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    for (let attempt = 1; attempt <= PUT_ATTEMPTS; attempt++) {
      try {
        await rename(temp, file);
        return true;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EEXIST' && code !== 'EACCES') return false;
        await fs.promises.rm(file, { force: true }).catch(() => undefined);
        await new Promise<void>((resolve) => setTimeout(resolve, PUT_RETRY_MS));
      }
    }
    return false;
  } catch {
    // The folder is not writable now.
    return false;
  } finally {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined);
  }
}
