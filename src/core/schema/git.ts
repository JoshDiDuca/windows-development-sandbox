// The Git settings: who commits from this PC's web UI and menu, and which hosts you push to. Machine-wide only: a
// project file (.sandbox-config.json) cannot set any of it (it is not in LocalOverrides).
import { z } from 'zod';

export const GitIdentitySchema = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z0-9-]{1,32}$/)
    .describe('A short name for it ("work")'),
  name: z.string().min(1).max(100).describe('Name on the commits'),
  email: z
    .string()
    .min(3)
    .max(200)
    .regex(/^[^\s<>@]+@[^\s<>@]+$/)
    .describe('Email on the commits'),
});

export const GitSettingsSchema = z.strictObject({
  identities: z.array(GitIdentitySchema).max(20).describe("Identities you can commit as, besides your PC's own."),
  projectIdentity: z
    .record(z.string(), z.string())
    .describe('Which identity each project commits as, by project folder on this PC ("pc" = your PC\'s own).'),
  trustedPushHosts: z
    .array(z.string().regex(/^[a-z0-9.-]{1,253}(:\d{1,5})?$/))
    .max(50)
    .describe('Hosts you trust to push to, besides github.com.'),
});
