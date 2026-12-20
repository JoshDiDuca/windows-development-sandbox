// Claude Code's keybindings.json (in its config folder): no Ctrl chord stops the subagents. Ctrl+C (interrupt) and
// Ctrl+D (exit) are hard-wired in Claude Code and cannot be unbound; the terminal client holds them back instead
// (shared/pty/ctrl-c.ts). The one Ctrl chord that can be unbound is Ctrl+X Ctrl+K, "stop all background subagents".
import fs from 'node:fs';
import { z } from 'zod';
import { readJsonFile, writeJsonAtomic } from '../../shared/io/json.js';

/** Chords unbound in the Chat context, null = no action. */
export const UNBOUND_CHORDS = ['ctrl+x ctrl+k'] as const;

const BlockSchema = z.looseObject({
  context: z.string(),
  bindings: z.record(z.string(), z.string().nullable()),
});
const KeybindingsSchema = z.looseObject({ bindings: z.array(BlockSchema).default([]) });
type Keybindings = z.output<typeof KeybindingsSchema>;

const normal = (chord: string): string => chord.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * The keybindings with every chord of UNBOUND_CHORDS bound to null in the Chat context, unless the owner's file already
 * mentions that chord in a Chat block (their choice stays). Null when nothing changes. Pure.
 */
export function withUnboundChords(file: Keybindings): Keybindings | null {
  const bindings = file.bindings.map((b) => ({ ...b, bindings: { ...b.bindings } }));
  const chat = bindings.filter((b) => b.context === 'Chat');
  let changed = false;
  for (const chord of UNBOUND_CHORDS) {
    if (chat.some((b) => Object.keys(b.bindings).some((k) => normal(k) === chord))) continue;
    if (chat.length) chat[0].bindings[chord] = null;
    else {
      const added = { context: 'Chat', bindings: { [chord]: null } as Record<string, string | null> };
      bindings.push(added);
      chat.push(added);
    }
    changed = true;
  }
  return changed ? { ...file, bindings } : null;
}

/** Merges the unbound chords into Claude's keybindings.json; a broken file is left alone. True: changed. */
export function ensureClaudeKeybindings(file: string): boolean {
  const raw = readJsonFile<unknown>(file);
  // Missing: start a new file. Present but unreadable (or comments): the owner's, left alone.
  if (raw === null && fs.existsSync(file)) return false;
  const existing = raw === null ? { bindings: [] } : raw;
  const parsed = KeybindingsSchema.safeParse(existing);
  if (!parsed.success) return false;
  const merged = withUnboundChords(parsed.data);
  if (!merged) return false;
  writeJsonAtomic(file, merged);
  return true;
}
