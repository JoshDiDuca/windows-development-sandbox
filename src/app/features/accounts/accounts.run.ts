// The accounts feature's work: the saved logins of each agent, and saving, using, defaulting, renaming and removing
// them (through AccountsService). Talks only through io; prints nothing. Emails and the sandbox's own words go through
// safeText. Logins are never read here: the store keeps them sealed, and outputs hold names, emails and dates only.
import { fail, failWith, safeText } from '../../../core/util/index.js';
import { AccountsService, type AccountRef } from '../../../cli/services/index.js';
import { AccountLeases, ServiceAccountStore } from '../../../host/accounts/index.js';
import { loginCommands, SERVICE_KINDS } from '../../../shared/accounts/index.js';
import { apiKeyProblem } from '../../../host/profile/index.js';
import { implement, type AppContext } from '../../context.js';
import { serviceRow } from './services.run.js';
import { cancelled, type OperationIO } from '../../kernel/index.js';
import {
  defaultAccount,
  kindText,
  listAccounts,
  NAME_RULE,
  removeAccount,
  renameAccount,
  saveAccount,
  useAccount,
  type AccountRow,
  type AgentAccounts,
} from './accounts.def.js';

const NAME = /^[A-Za-z0-9_-]{1,40}$/;
const validName = (v: string): true | string => NAME.test(v.trim()) || NAME_RULE;

/** "work" (me@example.com) as the notices and the command line have always said it. */
function label(a: AccountRef): string {
  return safeText('"' + a.name + '"' + (a.email ? ' (' + a.email + ')' : ''));
}

/** The saved logins of a kept agent; none when its folder cannot be read (the other agents still list). */
function savedLogins(service: AccountsService, agent: string): AccountRow[] {
  try {
    return service.list(agent).map((r) => ({
      name: r.name,
      email: r.email === null ? null : safeText(r.email),
      isDefault: r.isDefault,
      isActive: r.isActive,
      savedAt: r.savedAt,
      ...(r.kind ? { kind: r.kind, keyHint: r.keyHint ?? null } : {}),
      ...(r.providers ? { providers: r.providers.map((p) => safeText(p)) } : {}),
    }));
  } catch {
    // The menu has always shown such an agent with no logins; the command line says so too.
    return [];
  }
}

/**
 * The rows with the command each Claude login gets (claude-<name>); left as they are when none will: the setting off,
 * or no agent state kept.
 */
function withCommands(ctx: AppContext, agent: string, rows: AccountRow[]): AccountRow[] {
  const { claudeProfile, storage } = ctx.loaded.config;
  if (agent !== 'claude' || !claudeProfile.loginCommands || !storage.persistAgentState) return rows;
  const commands = loginCommands(rows.map((r) => r.name));
  return rows.map((r) => {
    const c = commands.get(r.name)!;
    return 'command' in c ? { ...r, command: c.command } : { ...r, commandProblem: c.problem };
  });
}

/** What the message of a save or a rename ends with: how to start the login, when it has a command. */
function howToStart(ctx: AppContext, service: AccountsService, agent: string, name: string): string {
  const command = withCommands(ctx, agent, savedLogins(service, agent)).find((r) => r.name === name)?.command;
  return command ? ' In a sandbox terminal: ' + command + '.' : '';
}

/**
 * The account an operation is about: the name given, else asked. Saving asks for a new name; the others pick one of
 * the saved logins (none saved: the fix is to save one).
 */
async function accountName(
  io: OperationIO,
  service: AccountsService,
  verb: 'save' | 'use' | 'default' | 'rename' | 'remove',
  agent: string,
  given: string | undefined,
): Promise<string> {
  if (given !== undefined) return verb === 'save' ? given.trim() : given;
  if (verb === 'save') {
    const typed = await io.text({ title: 'Name for this login:', validate: validName });
    if (typed === undefined) cancelled();
    return typed.trim();
  }
  const rows = service.list(agent);
  if (!rows.length)
    failWith('No saved accounts.', 'Sign in inside the sandbox, then save the login.', {
      op: 'accounts.save',
      input: { agent },
      label: 'Save a login…',
      cli: 'sandbox account save <name>',
    });
  const picked = await io.choose({
    title: 'Which account?',
    choices: rows.map((a) => {
      const kind = kindText(a);
      return { value: a.name, label: label(a), ...(kind ? { description: kind } : {}) };
    }),
  });
  if (picked === undefined) cancelled();
  return picked;
}

export const listAccountsRun = implement(listAccounts, async (ctx, input) => {
  const service = new AccountsService(ctx);
  const agents: AgentAccounts[] = service.agents().map((a) => ({
    name: a.name,
    kept: a.kept,
    canSavePc: a.canSavePc,
    // Given only where it can be turned on: an agent whose login we know on this PC (Claude has copyCredentials).
    ...(a.canSavePc && a.name !== 'claude' ? { copyPcLogin: a.copyPcLogin } : {}),
    accounts: a.kept ? withCommands(ctx, a.name, savedLogins(service, a.name)) : [],
  }));
  // An agent that keeps no login, or no such agent: the command line says why (the store's own message).
  if (!agents.some((a) => a.name === input.agent && a.kept)) service.list(input.agent);
  const store = new ServiceAccountStore(ctx.storageRoot);
  const leases = new AccountLeases(ctx.storageRoot);
  const services = SERVICE_KINDS.map((k) => serviceRow(k, ctx.loaded.config, store, leases));
  return { agent: input.agent, agents, services };
});

/** Asks for an API key (one hidden question). The validator answers with fixed texts only, never the key. */
export async function askApiKey(io: OperationIO): Promise<string> {
  io.log('Make an API key in the Claude Console (platform.claude.com, API keys), then paste it here.');
  io.log('What you type is not shown. It is kept encrypted for your Windows user and never printed.', 'muted');
  const key = await io.secret({
    title: 'Anthropic API key',
    validate: (v) => apiKeyProblem(v.trim()) ?? true,
  });
  if (key === undefined) cancelled();
  return key.trim();
}

export const saveAccountRun = implement(saveAccount, async (ctx, input, io) => {
  const service = new AccountsService(ctx);
  if (input.apiKey && input.agent !== 'claude')
    fail('--api-key is for Claude accounts only.', 'Leave out --agent, or leave out --api-key.');
  const name = await accountName(io, service, 'save', input.agent, input.name);
  // --api-key alone: a key typed in; with --from-host: this PC's Console key or ANTHROPIC_API_KEY.
  const saved =
    input.apiKey && !input.fromHost
      ? service.saveApiKey(name, await askApiKey(io))
      : service.save(name, input.fromHost, input.agent, input.apiKey);
  const kind = saved.kind && saved.kind !== 'subscription' ? kindText(saved) : null;
  const message = 'Saved account ' + label(saved) + (kind ? ' (' + kind + ')' : '') + '.';
  return { name: saved.name, message: message + howToStart(ctx, service, input.agent, saved.name) };
});

/**
 * Makes the sandbox use a saved login, then offers to restart the agent's running sessions. The switch is done before
 * the question: a "no" keeps the new login and only skips the restart.
 */
async function switchTo(
  io: OperationIO,
  service: AccountsService,
  name: string,
  agent: string,
  noRestart: boolean,
): Promise<string[]> {
  const used = await service.activate(name, agent);
  const kind = used.kind && used.kind !== 'subscription' ? kindText(used) : null;
  const lines = ['Sandbox now uses ' + label(used) + (kind ? ' (' + kind + ')' : '') + '.'];
  if (used.note) lines.push(safeText(used.note));
  if (service.hasRunningSessions(agent) && !noRestart) {
    const restart = await io.confirm({
      title: 'Restart the running ' + agent + ' sessions?',
      lines: ['They restart and continue their conversation where the agent can, now under the new login.'],
      yes: 'Restart',
      implied: true,
    });
    if (restart)
      lines.push(
        safeText(await service.restart(agent)) + ' with --continue; the conversation carries on under the new account.',
      );
  }
  return lines;
}

export const useAccountRun = implement(useAccount, async (ctx, input, io) => {
  const service = new AccountsService(ctx);
  const name = await accountName(io, service, 'use', input.agent, input.name);
  return { lines: await switchTo(io, service, name, input.agent, input.noRestart) };
});

export const defaultAccountRun = implement(defaultAccount, async (ctx, input, io) => {
  const service = new AccountsService(ctx);
  const name = await accountName(io, service, 'default', input.agent, input.name);
  service.setDefault(name, input.agent);
  const lines = ['Default account: ' + name];
  // The sandbox follows the new default at once (not only from the next launch).
  if (service.activeName(input.agent) !== name)
    lines.push(...(await switchTo(io, service, name, input.agent, input.noRestart)));
  return { message: lines.join('\n') };
});

export const renameAccountRun = implement(renameAccount, async (ctx, input, io) => {
  const service = new AccountsService(ctx);
  const name = await accountName(io, service, 'rename', input.agent, input.name);
  const typed =
    input.to ?? (await io.text({ title: 'New name for "' + name + '":', initial: name, validate: validName }));
  const to = typed?.trim();
  if (to === undefined || to === name) cancelled();
  service.rename(name, to, input.agent);
  return { message: 'Renamed account ' + name + ' to ' + to + '.' + howToStart(ctx, service, input.agent, to) };
});

export const removeAccountRun = implement(removeAccount, async (ctx, input, io) => {
  const service = new AccountsService(ctx);
  const name = await accountName(io, service, 'remove', input.agent, input.name);
  const yes = await io.confirm({
    title: 'Remove the saved account "' + name + '"?',
    lines: ['Its login cannot be recovered; you would sign in again.'],
    yes: 'Remove',
    danger: true,
    noTerminal: { message: 'Cannot ask here (no terminal).', fix: 'Add --yes to remove it without asking.' },
  });
  if (!yes) cancelled('Nothing removed.');
  service.remove(name, input.agent);
  return { message: 'Removed account ' + name + '.' };
});
