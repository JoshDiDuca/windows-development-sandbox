// The daemon's side of the saved logins: the watch over the service sign-ins this launch may hand back (session.json
// accountLeases), the Claude logins the PC sends, and the flush of both where claude-mem is saved (every 2 minutes,
// when a session ends, before an idle shutdown).
import { AccountWatch } from '../accounts/watch.js';
import { loginPlaces, refreshShims } from '../agents/agent-account.js';
import { applyClaudeLogins, configOf, leadsToMain, readClaudeLogins, viewOf } from '../agents/claude-logins.js';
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

/** The PC's `claude-logins` request: its list is in the one-shot file of the same id. Always answered. */
export async function takeClaudeLogins(id: string): Promise<void> {
  try {
    const logins = takeSecrets(id).claudeLogins;
    if (!logins) return respond(id, { ok: false, message: 'The saved Claude logins did not arrive.' });
    await applyClaudeLogins(logins, loginPlaces);
    await refreshShims();
    respond(id, { ok: true, message: 'Saved Claude logins taken over.' });
  } catch (e) {
    // The errors name files and logins, never what is in them.
    respond(id, { ok: false, message: errMsg(e) });
  }
}

/** Merges the view of every saved login that is not the main one. */
async function syncLogins(): Promise<void> {
  for (const login of (await readClaudeLogins(loginPlaces)).logins) {
    try {
      if (await leadsToMain(loginPlaces, configOf(loginPlaces, login.folder))) continue;
      // Without a view (never started here) there is nothing to merge.
      await syncView(viewOf(loginPlaces, login));
    } catch (e) {
      warn('Saved Claude login "' + login.name + '": ' + errMsg(e));
    }
  }
}

let syncing: Promise<void> | null = null;

/** Looks once more now; `final` (the sandbox stops) also lets go of what must not stay taken. Never throws. */
export async function flushAccounts(final = false): Promise<void> {
  // The timer and a session's end can ask at once: one round serves both.
  syncing ??= syncLogins()
    .catch((e: unknown) => warn('saved Claude logins: ' + errMsg(e)))
    .finally(() => (syncing = null));
  await syncing;
  try {
    await watch?.flush(final);
  } catch (e) {
    warn('service sign-ins: ' + String(e));
  }
}
