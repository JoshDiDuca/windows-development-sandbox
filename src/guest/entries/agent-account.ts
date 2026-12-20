// agent-account (and claude-user): named second logins for agents.
import { dropInheritedModulePath } from '../../shared/system.js';
import { runAgentAccount } from '../agents/agent-account.js';

dropInheritedModulePath();
runAgentAccount(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  },
);
