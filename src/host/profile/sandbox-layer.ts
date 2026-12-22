// The sandbox layer of Claude's user settings: what you set under All projects in Claude settings. It lives on this
// PC (<storage>\claude\sandbox-settings.json, never in the data folder), is staged into every launch folder, and the
// guest merges it over the settings.json copied from this PC. It never holds a secret.
import fs from 'node:fs';
import path from 'node:path';
import { assertNoLinks } from '../../core/util/index.js';
import { markLayerKeys, mergeSandboxLayer, PLUGIN_BASE_FILE, PluginBaseSchema } from '../../shared/claude/index.js';
import { readJsonFile, writeJsonAtomic } from '../../shared/io/json.js';
import { hostDataRoot } from '../storage/index.js';
import { readUntrusted, sandboxClaudeDir, writeSandboxJson } from './claude-login.js';

/** The staged file's name in `<launch>\claude-profile` (the guest reads the same name). */
export const SANDBOX_LAYER_NAME = 'sandbox-layer.json';
/** A settings file is small; anything bigger is not read. */
const MAX_BYTES = 1024 * 1024;

export function sandboxLayerFile(storageRoot: string): string {
  return path.join(storageRoot, 'claude', 'sandbox-settings.json');
}

/** The layer as saved (an object), or an empty one. */
export function readSandboxLayer(storageRoot: string): Record<string, unknown> {
  const layer = readJsonFile<unknown>(sandboxLayerFile(storageRoot));
  return typeof layer === 'object' && layer !== null && !Array.isArray(layer) ? (layer as Record<string, unknown>) : {};
}

export function writeSandboxLayer(storageRoot: string, layer: Record<string, unknown>): void {
  const file = sandboxLayerFile(storageRoot);
  if (Object.keys(layer).length === 0) fs.rmSync(file, { force: true });
  else writeJsonAtomic(file, layer);
}

/** Copies the layer into the launch folder (nothing when there is none). */
export function stageSandboxLayer(storageRoot: string, launchPath: string): boolean {
  const layer = readSandboxLayer(storageRoot);
  if (Object.keys(layer).length === 0) return false;
  writeJsonAtomic(path.join(launchPath, 'claude-profile', SANDBOX_LAYER_NAME), layer);
  return true;
}

/**
 * A sandbox is running: merge the layer into its live settings.json now, so Claude Code picks it up at once. Refuses a
 * data folder that holds a link on the way; an unreadable or oversized file there is left alone.
 */
export function mergeIntoRunningSandbox(dataPath: string, layer: Record<string, unknown>): boolean {
  const dir = sandboxClaudeDir(dataPath);
  assertNoLinks(hostDataRoot(dataPath), dir);
  if (!fs.existsSync(dir)) return false;
  const file = path.join(dir, 'settings.json');
  const live = fs.existsSync(file) ? readUntrusted(file, MAX_BYTES) : {};
  if (live === null) return false;
  const written = mergeSandboxLayer(live, layer);
  writeSandboxJson(file, written);
  // So the next boot knows these keys as the layer's, not as something you changed inside the sandbox.
  const baseFile = path.join(dir, PLUGIN_BASE_FILE);
  const base = PluginBaseSchema.safeParse(readUntrusted(baseFile, MAX_BYTES));
  if (base.success) writeSandboxJson(baseFile, markLayerKeys(base.data, layer, written));
  return true;
}
