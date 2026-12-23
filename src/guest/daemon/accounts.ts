// The daemon's side of the saved logins: the watch over the service sign-ins this launch may hand back (session.json
// accountLeases), the Claude logins the PC sends, and the flush of both where claude-mem is saved (every 2 minutes,
// when a session ends, before an idle shutdown).
import { setTimeout as delay } from 'node:timers/promises';
import { AccountWatch } from '../accounts/watch.js';
import { loginPlaces, refreshShims } from '../agents/agent-account.js';
import { applyClaudeLogins, noteMain, noteOwner, readClaudeLogins, viewOf } from '../agents/claude-logins.js';
import { SETTLE_MS } from '../agents/claude-owner.js';
import { syncView } from '../agents/claude-view.js';
import { dataDir } from '../runtime/paths.js';
import { log, warn } from '../runtime/log.js';
import { problems } from '../runtime/problems.js';
import { takeSecrets } from '../runtime/secrets.js';
import { session } from '../runtime/session.js';
import { errMsg } from '../../core/util/errors.js';
import { respond } from './state.js';

let watch: AccountWatch | null = null;

export function startAccountWatch(): void {
  const kinds = session.accountLeases ?? [];
  if (!kinds.length) return;
  watch = new AccountWatch(kinds, {
    dataDir,
    launchId: session.launchId,
    warn,
    outcome: (id, what, why) => (why === null ? problems.succeeded(id) : problems.failed(id, what, why)),
  });
  watch.start();
  if (watch.watched().length) log('Service sign-ins kept for the next sandbox: ' + watch.watched().join(', '));
}

/** The PC's `claude-logins` request: its list is in the one-shot file of the same id. */
export async function takeClaudeLogins(id: string): Promise<void> {
  const logins = takeSecrets(id).claudeLogins;
  if (!logins) return respond(id, { ok: false, message: 'The saved Claude logins did not arrive.' });
  await applyClaudeLogins(logins, loginPlaces);
  await refreshShims();
  respond(id, { ok: true, message: 'Saved Claude logins taken over.' });
}

/** True while whose a token is has still to be decided. */
async function syncLogins(): Promise<boolean> {
  const list = await readClaudeLogins(loginPlaces);
  let pending = false;
  for (const login of list.logins) {
    try {
      // Without a view (never started here) there is nothing to merge.
      await syncView(viewOf(loginPlaces, login.folder));
      if (await noteOwner(login, loginPlaces)) pending = true;
    } catch (e) {
      warn('Saved Claude login "' + login.name + '": ' + errMsg(e));
    }
  }
  // With no active login on the list the main one is still tracked.
  if (list.logins.length && !list.logins.some((l) => l.folder === list.active)) {
    if (await noteMain(loginPlaces)) pending = true;
  }
  return pending;
}

let syncing: Promise<boolean> | null = null;
let followUp: NodeJS.Timeout | null = null;

/** One round at a time: the timer and a session's end can ask at once, and one serves both. */
function syncRound(): Promise<boolean> {
  syncing ??= syncLogins()
    .catch((e: unknown) => {
      warn('saved Claude logins: ' + errMsg(e));
      return false;
    })
    .finally(() => (syncing = null));
  return syncing;
}

/**
 * A change is decided one round after it is first seen: that round comes soon, not with the timer. There is one of it,
 * and it asks for no other: a file that stays unreadable is looked at with the timer again.
 */
async function settleLogins(final: boolean): Promise<void> {
  if (!(await syncRound())) return;
  if (final) {
    await delay(SETTLE_MS + 100);
    await syncRound();
    return;
  }
  followUp ??= setTimeout(() => {
    followUp = null;
    void syncRound();
  }, SETTLE_MS + 1000).unref();
}

/** Looks once more now; `final` (the sandbox stops) also lets go of what must not stay taken. Never throws. */
export async function flushAccounts(final = false): Promise<void> {
  await settleLogins(final);
  try {
    await watch?.flush(final);
  } catch (e) {
    warn('service sign-ins: ' + String(e));
  }
}
