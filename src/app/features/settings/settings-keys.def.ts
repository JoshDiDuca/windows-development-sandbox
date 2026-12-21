// The two inputs every settings operation shares: which file (your own or this project's) and which setting.
import { z } from 'zod';

export const ScopeSchema = z
  .enum(['user', 'project'])
  .describe("Your own settings (all projects) or this folder's .sandbox-config.json (this project)");
export type Scope = z.output<typeof ScopeSchema>;

export const KeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/)
  .max(200)
  .describe('The setting, e.g. sandbox.memoryMb');
