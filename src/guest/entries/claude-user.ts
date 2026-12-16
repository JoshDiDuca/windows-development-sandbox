// `claude-user`: start Claude with another saved account. Usage: claude-user list | add <name> | remove <name> | <name>
import { dropInheritedModulePath } from '../../shared/system.js';
import { runClaudeUser } from '../agents/claude-user.js';

dropInheritedModulePath();
runClaudeUser(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  },
);
