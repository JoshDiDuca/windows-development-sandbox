// Web users' work (docs/web-ui.md#other-people-on-this-pc): the table in <storage>\web\users.json and their sign-ins in
// access.json, both read again by the running web server when they change. The work functions take the stores, so the
// self-test runs them in a temp folder; the runs add the PC check.
import { requireOnPc } from '../../../cli/commands/context.js';
import { fail } from '../../../core/util/index.js';
import { hashPassword, UserStore, type AccessStore } from '../../../host/remote/index.js';
import { SecretStore } from '../../../host/secrets/index.js';
import { protectPrivateFolder } from '../../../host/sharing/index.js';
import { selfTestRunning } from '../../../host/test-guard.js';
import { PASSWORD_MIN_LENGTH, passwordProblem, userNameProblem, type WebUserRole } from '../../../shared/web/index.js';
import { implement, type AppContext } from '../../context.js';
import { cancelled, type OperationIO } from '../../kernel/index.js';
import { accessStoreOf } from './access.run.js';
import { addWebUser, listWebUsers, removeWebUser, setWebPassword, signOutWebUser, type WebUsers } from './users.def.js';

export interface WebUserStores {
  readonly users: UserStore;
  readonly access: AccessStore;
}

/** The web users of this user (the folder is the web state's private one). */
export function userStoreOf(ctx: AppContext): UserStore {
  return UserStore.at(ctx.storageRoot, SecretStore.standard(ctx.storageRoot), {
    // The self-test never changes folder permissions; its storage is a temp folder.
    protect: selfTestRunning() ? undefined : (dir) => protectPrivateFolder(dir),
  });
}

function storesOf(ctx: AppContext): WebUserStores {
  return { users: userStoreOf(ctx), access: accessStoreOf(ctx) };
}

function addressOf(ctx: AppContext): string {
  return 'http://127.0.0.1:' + ctx.loaded.config.web.port + '/';
}

function checkedName(name: string): string {
  const problem = userNameProblem(name);
  if (problem) fail(problem);
  return name;
}

/** Fails when there is no such web user (before a password is asked for). */
function existing(stores: WebUserStores, name: string): void {
  if (!stores.users.find(name)) fail('There is no web user called ' + name + '.', 'Check the list of web users.');
}

export function webUsersOf(stores: WebUserStores, address: string): WebUsers {
  const users = stores.users.list().map((u) => {
    const live = stores.access.liveSessionsOf(u.id);
    return {
      name: u.name,
      role: u.role,
      createdAt: u.createdAt,
      passwordSetAt: u.passwordSetAt,
      signedIn: live.length,
      lastSignIn:
        live
          .map((s) => s.createdAt)
          .sort()
          .at(-1) ?? null,
    };
  });
  return { users: users.sort((a, b) => a.name.localeCompare(b.name)), address };
}

/** Asks the password twice, hidden on every surface; three tries. The password only lives in the returned string. */
export async function askNewPassword(io: OperationIO, name: string): Promise<string> {
  io.log('The password is only for this web UI: never use a Windows password. What you type is not shown.', 'muted');
  for (let i = 0; i < 3; i++) {
    const first = await io.secret({
      title: 'Password for ' + name,
      lines: ['At least ' + PASSWORD_MIN_LENGTH + ' characters.'],
      validate: (v) => passwordProblem(v, name) ?? true,
    });
    if (first === undefined) cancelled();
    const again = await io.secret({ title: 'The same password again' });
    if (again === undefined) cancelled();
    if (again === first) return first;
    io.log('The two passwords are not the same. Type them again.', 'warn');
  }
  return fail('The two passwords were not the same three times.', 'Start again.');
}

export async function addWebUserWork(
  stores: WebUserStores,
  input: { name: string; role: WebUserRole },
  io: OperationIO,
  address: string,
): Promise<{ message: string }> {
  const name = checkedName(input.name);
  if (stores.users.find(name))
    fail('There is already a web user called ' + name + '.', 'Pick another name, or give them a new password.');
  const password = await askNewPassword(io, name);
  stores.users.add(name, input.role, await hashPassword(password));
  return {
    message:
      'Added ' +
      name +
      ' (' +
      input.role +
      '). On this PC they open ' +
      address +
      ' and sign in with that name and password.',
  };
}

export async function setWebPasswordWork(
  stores: WebUserStores,
  input: { name: string },
  io: OperationIO,
): Promise<{ message: string }> {
  const name = checkedName(input.name);
  existing(stores, name);
  const password = await askNewPassword(io, name);
  const user = stores.users.setPassword(name, await hashPassword(password));
  stores.access.endSessionsOf(user.id);
  return { message: 'New password set for ' + name + '. They are signed out everywhere and sign in again with it.' };
}

export function signOutWebUserWork(stores: WebUserStores, input: { name: string }): { message: string } {
  const name = checkedName(input.name);
  const user = stores.users.find(name);
  if (!user) return fail('There is no web user called ' + name + '.', 'Check the list of web users.');
  const ended = stores.access.endSessionsOf(user.id);
  return {
    message: ended
      ? name + ' is signed out everywhere. Their open pages close within half a minute.'
      : name + ' was not signed in.',
  };
}

export async function removeWebUserWork(
  stores: WebUserStores,
  input: { name: string },
  io: OperationIO,
): Promise<{ message: string }> {
  const name = checkedName(input.name);
  existing(stores, name);
  const ok = await io.confirm({
    title: 'Remove the web user ' + name + '?',
    lines: ['They are signed out now and can no longer sign in.'],
    danger: true,
    yes: 'Remove',
  });
  if (!ok) cancelled();
  const user = stores.users.remove(name);
  stores.access.endSessionsOf(user.id);
  return { message: 'Removed ' + name + '. Their open pages close within half a minute.' };
}

export const listWebUsersRun = implement(listWebUsers, (ctx) => {
  requireOnPc('web');
  return webUsersOf(storesOf(ctx), addressOf(ctx));
});

export const addWebUserRun = implement(addWebUser, (ctx, input, io) => {
  requireOnPc('web');
  return addWebUserWork(storesOf(ctx), input, io, addressOf(ctx));
});

export const setWebPasswordRun = implement(setWebPassword, (ctx, input, io) => {
  requireOnPc('web');
  return setWebPasswordWork(storesOf(ctx), input, io);
});

export const signOutWebUserRun = implement(signOutWebUser, (ctx, input) => {
  requireOnPc('web');
  return signOutWebUserWork(storesOf(ctx), input);
});

export const removeWebUserRun = implement(removeWebUser, (ctx, input, io) => {
  requireOnPc('web');
  return removeWebUserWork(storesOf(ctx), input, io);
});
