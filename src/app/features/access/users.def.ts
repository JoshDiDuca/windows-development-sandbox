// Web users (docs/web-ui.md#other-people-on-this-pc): people the owner lets sign in to the web UI on this PC with a
// name and a password, each with a role. Pure: schemas and texts; users.run.ts does the work. Everything here is the
// owner's. Passwords are asked through io.secret, never inputs or outputs.
import { z } from 'zod';
import { defineOperation, defineQuery } from '../../kernel/index.js';

const RoleSchema = z.enum(['view', 'control']);
const NameSchema = z.string().trim().toLowerCase().min(1).max(64).describe('The name they sign in with');

export const WebUserRowSchema = z.object({
  name: z.string().describe('The name they sign in with'),
  role: RoleSchema.describe('view or control'),
  createdAt: z.string().describe('When you added them (ISO time)'),
  passwordSetAt: z.string().describe('When their password was last set (ISO time)'),
  signedIn: z.number().int().min(0).describe('Browsers or menus signed in as them now'),
  lastSignIn: z.string().nullable().describe('Their newest sign-in that still works (ISO time)'),
});
export const WebUsersSchema = z.object({
  users: z.array(WebUserRowSchema),
  address: z.string().describe('What they open on this PC: http://127.0.0.1:<port>/'),
});
export type WebUsers = z.output<typeof WebUsersSchema>;
const MessageSchema = z.object({ message: z.string() });

export const listWebUsers = defineQuery({
  id: 'access.users',
  title: 'Web users',
  summary: 'people who sign in to your web UI on this PC with a name and password',
  input: z.object({}),
  output: WebUsersSchema,
  access: 'owner',
  live: { everyMs: 5000 },
  text: (o) =>
    o.users.length
      ? o.users.length +
        ' web user' +
        (o.users.length === 1 ? '' : 's') +
        ': ' +
        o.users.map((u) => u.name + ' (' + u.role + ')').join(', ') +
        '.'
      : 'No web users yet.',
  cli: { name: 'web', action: 'users', json: true },
});

export const addWebUser = defineOperation({
  id: 'access.addUser',
  title: 'Add a web user',
  summary: 'let someone sign in to your web UI on this PC with a name and a password you choose',
  input: z.object({
    name: NameSchema,
    role: RoleSchema.default('view').describe('What they may do: view (look) or control (everything but access)'),
  }),
  output: MessageSchema,
  access: 'owner',
  text: (o) => o.message,
  cli: {
    name: 'web',
    action: 'user-add',
    positional: ['name'],
    flags: { role: { flag: '--role', value: 'view|control', choices: ['view', 'control'] } },
  },
});

export const setWebPassword = defineOperation({
  id: 'access.setPassword',
  title: 'Set a new password',
  summary: 'give a web user a new password; they are signed out everywhere',
  input: z.object({ name: NameSchema }),
  output: MessageSchema,
  access: 'owner',
  text: (o) => o.message,
  cli: { name: 'web', action: 'user-password', positional: ['name'] },
});

export const signOutWebUser = defineOperation({
  id: 'access.signOutUser',
  title: 'Sign out a web user',
  summary: 'sign a web user out everywhere now (their open pages close); their password stays',
  input: z.object({ name: NameSchema }),
  output: MessageSchema,
  access: 'owner',
  text: (o) => o.message,
  cli: { name: 'web', action: 'user-signout', positional: ['name'] },
});

export const removeWebUser = defineOperation({
  id: 'access.removeUser',
  title: 'Remove a web user',
  summary: 'take a web user off the list and sign them out now',
  input: z.object({ name: NameSchema }),
  output: MessageSchema,
  access: 'owner',
  danger: true,
  text: (o) => o.message,
  cli: { name: 'web', action: 'user-remove', positional: ['name'], yes: 'remove them without asking' },
});
