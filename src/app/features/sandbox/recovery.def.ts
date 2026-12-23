// Recovering from a sandbox that died: ending the Windows Sandbox programs it left behind, and keeping a crash dump of
// its VM for the next time. Pure; sandbox.run.ts does the work.
import { z } from 'zod';
import { defineOperation } from '../../kernel/index.js';

export const cleanUpSandbox = defineOperation({
  id: 'sandbox.cleanUp',
  title: 'Clean up Windows Sandbox…',
  summary: 'close the Windows Sandbox programs a dead sandbox left behind, so a new one can start',
  input: z.object({
    service: z
      .boolean()
      .optional()
      .describe('Also restart the Windows Sandbox service (Windows asks for administrator permission)'),
  }),
  output: z.object({
    outcome: z.enum(['nothing', 'alive', 'declined', 'cleaned', 'service-restarted', 'failed']),
    message: z.string(),
  }),
  text: (o) => o.message,
  cli: {
    name: 'cleanup',
    group: 'Sessions',
    flags: { service: { flag: '--service' } },
    yes: 'do not ask before closing them',
  },
});

export const vmDumps = defineOperation({
  id: 'sandbox.vmDumps',
  title: "Keep a crash dump of the sandbox's VM…",
  summary:
    "keep a crash dump of the program that runs the sandbox's VM (vmwp.exe), so the next crash says which part of Windows failed (Windows asks for administrator permission)",
  input: z.object({
    action: z.enum(['on', 'off', 'status']).default('status').describe('on, off, or status (the default)'),
  }),
  output: z.object({
    on: z.boolean().describe('Crash dumps of vmwp.exe are kept'),
    folder: z.string().describe('Where the dumps go'),
    message: z.string(),
  }),
  text: (o) => o.message,
  cli: { name: 'vm-dumps', group: 'Sessions', positional: ['action'], json: true },
});
