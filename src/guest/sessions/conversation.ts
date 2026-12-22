// Which of Claude's conversation files (<claude config>\projects\<folder>\<uuid>.jsonl) belongs to a session, so the
// host can reopen exactly that one later.
import fs from 'node:fs';
import path from 'node:path';
import { isConversationId, pickConversation, type ConversationFile } from '../../shared/paths/conversation.js';
import { projectFolderName } from '../../shared/paths/claude-paths.js';
import { sandboxFolder } from '../../shared/paths/guest-paths.js';

/** Never stat more files than this in one look (a folder of years of conversations). */
const MAX_FILES = 2000;

/**
 * The conversation files Claude keeps for sessions started in `cwd` (a mirrored drive has its real path too).
 * Asynchronous: the folder is on the mapped data share, and the daemon looks on a timer.
 */
export async function conversationFiles(claudeDir: string, cwd: string): Promise<ConversationFile[]> {
  const names = new Set([projectFolderName(cwd), projectFolderName(sandboxFolder(cwd))]);
  const files: ConversationFile[] = [];
  for (const name of names) {
    const dir = path.join(claudeDir, 'projects', name);
    let entries: string[];
    try {
      entries = await fs.promises.readdir(dir);
    } catch {
      continue; // Claude has not written anything for this folder yet
    }
    const mine = entries.filter((e) => e.endsWith('.jsonl') && isConversationId(e.slice(0, -'.jsonl'.length)));
    for (const e of mine.slice(0, MAX_FILES)) {
      try {
        const stat = await fs.promises.stat(path.join(dir, e));
        files.push({ id: e.slice(0, -'.jsonl'.length), createdMs: stat.birthtimeMs });
      } catch {
        // gone since the listing
      }
    }
  }
  return files;
}

/** This session's conversation, or null while Claude has not written one. */
export async function findConversation(
  claudeDir: string,
  cwd: string,
  sessionStartMs: number,
  claimed: ReadonlySet<string>,
): Promise<string | null> {
  return pickConversation(await conversationFiles(claudeDir, cwd), sessionStartMs, claimed);
}
