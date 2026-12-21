// The files of Claude's settings, read and written on this PC. A project's .claude folder is the guest's: it is read
// with a size cap and parsed as data, written only after the links on the way were refused, and nothing in it is ever
// run here. Writes keep every key the page does not know, and the order of the keys.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks, fail } from '../../../core/util/index.js';
import { writeFileAtomic } from '../../../shared/io/json.js';

export const MAX_FILE_BYTES = 256 * 1024;
export type Json = Record<string, unknown>;

export interface SettingsFile {
  readonly path: string;
  readonly exists: boolean;
  /** Of the file's text: what a later write checks the file still is. */
  readonly hash: string;
  readonly json: Json;
}

export const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function hashOf(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** One file: its text, hash and JSON. `root` (a project folder) is checked for links on the way first. */
export function readSettingsFile(file: string, root: string | null = null): SettingsFile {
  if (root) assertNoLinks(root, file);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    // Not there yet: an empty file with the hash of no text.
    return { path: file, exists: false, hash: hashOf(''), json: {} };
  }
  if (!stat.isFile()) fail(file + ' is not a file.');
  if (stat.size > MAX_FILE_BYTES) fail('This file is too big to edit here (over 256 KB): ' + file);
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  let parsed: unknown;
  try {
    parsed = text.trim() === '' ? {} : JSON.parse(text);
  } catch {
    fail("This file isn't valid JSON: " + file, 'Fix it in the project first.');
  }
  if (!isObject(parsed)) fail("This file isn't a JSON object: " + file, 'Fix it in the project first.');
  return { path: file, exists: true, hash: hashOf(text), json: parsed };
}

/** Keys that would reach into the prototype are never followed. */
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

export function getAt(obj: Json, key: readonly string[]): unknown {
  let cur: unknown = obj;
  for (const part of key) {
    if (!isObject(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * A copy of `obj` with `key` set (undefined removes it; a parent left empty by the removal goes too). Every other key
 * keeps its place.
 */
export function setAt(obj: Json, key: readonly string[], value: unknown): Json {
  if (key.some((p) => FORBIDDEN.has(p))) fail('That key is not allowed.');
  const [head, ...rest] = key;
  if (head === undefined) return obj;
  const out: Json = { ...obj };
  if (rest.length === 0) {
    if (value === undefined) delete out[head];
    else out[head] = value;
    return out;
  }
  const child = Object.hasOwn(obj, head) && isObject(obj[head]) ? obj[head] : {};
  const next = setAt(child, rest, value);
  if (Object.keys(next).length === 0 && value === undefined) delete out[head];
  else out[head] = next;
  return out;
}

/** Refuses a write when the file is no longer the one that was shown. */
export function checkHash(file: SettingsFile, expected: string | undefined): void {
  if (expected !== undefined && expected !== file.hash) fail('This file changed.', 'Refresh and try again.');
}

export function writeSettingsFile(file: string, json: Json, root: string | null): void {
  if (root) assertNoLinks(root, file);
  writeFileAtomic(file, JSON.stringify(json, null, 2) + '\n');
}

const LOCAL_NAME = 'settings.local.json';

/** Adds the local settings file to the project's .gitignore when a git project does not ignore it yet. */
export function ignoreLocalFile(folder: string): void {
  if (!fs.existsSync(path.join(folder, '.git'))) return;
  const file = path.join(folder, '.gitignore');
  assertNoLinks(folder, file);
  let text = '';
  if (fs.existsSync(file)) {
    if (fs.statSync(file).size > 64 * 1024) return;
    text = fs.readFileSync(file, 'utf8');
  }
  if (text.split(/\r?\n/).some((line) => line.trim().replace(/^\//, '').endsWith(LOCAL_NAME))) return;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  writeFileAtomic(file, text + (text === '' || text.endsWith('\n') ? '' : eol) + '.claude/' + LOCAL_NAME + eol);
}

/** One short piece of text for a value in a diff. */
function shortJson(value: unknown): string {
  if (value === undefined) return '(not set)';
  const text = JSON.stringify(value);
  return text.length > 120 ? text.slice(0, 117) + '…' : text;
}

/** The top-level keys that differ, as `key: old -> new` (the confirmation of a whole-file edit). */
export function changeLines(before: Json, after: Json): string[] {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return names
    .filter((name) => JSON.stringify(before[name]) !== JSON.stringify(after[name]))
    .map((name) => name + ': ' + shortJson(before[name]) + ' -> ' + shortJson(after[name]));
}
