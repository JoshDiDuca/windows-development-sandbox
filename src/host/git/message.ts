// What the commit box starts with. The files are the sandbox's text: bounded, decoded as UTF-8 with bad bytes
// replaced, read without following links, and never executed.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks, isInsideOrEqual } from '../../core/util/index.js';
import { cleanMessage } from '../../app/kernel/message.js';
import { clean, parseConfigIni } from './parse.js';
import type { RepoPaths } from './locate.js';

export const MAX_MESSAGE_BYTES = 64 * 1024;

export type MessageSource = 'merge' | 'squash' | 'prepared' | 'template' | 'none';
export interface Prefill {
  text: string;
  from: MessageSource;
}

function readText(root: string, file: string): { text: string; mtimeMs: number } | null {
  try {
    assertNoLinks(root, file);
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, MAX_MESSAGE_BYTES));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return { text: buf.toString('utf8').replace(/\r\n?/g, '\n'), mtimeMs: st.mtimeMs };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null; // missing, a link or unreadable: not a message
  }
}

/** The project's own `commit.template`, when it names a file inside the project. */
function templateText(paths: RepoPaths): string | null {
  const config = readText(paths.commonDir, path.join(paths.commonDir, 'config'));
  if (!config) return null;
  const value = parseConfigIni(config.text, (k) => k === 'commit.template').values.get('commit.template');
  if (!value || value.startsWith('~')) return null;
  const file = path.resolve(paths.workTree, value);
  if (!isInsideOrEqual(paths.workTree, file)) return null;
  return readText(paths.workTree, file)?.text ?? null;
}

/**
 * The first that applies: MERGE_MSG, SQUASH_MSG, COMMIT_EDITMSG (only when newer than HEAD's commit and different from
 * HEAD's message: git leaves the last commit's message there), the template, nothing.
 */
export function prefillMessage(paths: RepoPaths, head: { committedAt: number; message: string } | null): Prefill {
  const merge = readText(paths.gitDir, path.join(paths.gitDir, 'MERGE_MSG'));
  if (merge && cleanMessage(merge.text)) return { text: clean(merge.text, MAX_MESSAGE_BYTES), from: 'merge' };
  const squash = readText(paths.gitDir, path.join(paths.gitDir, 'SQUASH_MSG'));
  if (squash && cleanMessage(squash.text)) return { text: clean(squash.text, MAX_MESSAGE_BYTES), from: 'squash' };
  const edit = readText(paths.gitDir, path.join(paths.gitDir, 'COMMIT_EDITMSG'));
  if (edit && cleanMessage(edit.text)) {
    const fresh = head === null || edit.mtimeMs / 1000 > head.committedAt;
    const differs = head === null || cleanMessage(edit.text) !== cleanMessage(head.message);
    if (fresh && differs) return { text: clean(edit.text, MAX_MESSAGE_BYTES), from: 'prepared' };
  }
  const template = templateText(paths);
  if (template && template.trim()) return { text: clean(template, MAX_MESSAGE_BYTES), from: 'template' };
  return { text: '', from: 'none' };
}
