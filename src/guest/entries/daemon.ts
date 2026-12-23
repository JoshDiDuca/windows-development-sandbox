// Session daemon (runs detached inside the sandbox for its whole life). It is the only thing that acts on host
// requests: sessions, commands, restarts, pings (run\requests) and the signed live-folder requests (run\live). It
// also runs the text clipboard bridge (sandbox.clipboard "text").
// It must never die quietly: every iteration is guarded, and anything unexpected is written to its log.
// The handlers live in daemon/ (session, exec); this file is the polling loop.
import { startRelays } from '../daemon/relays.js';
import { startClipboardBridge } from '../daemon/clipboard.js';
import { startProgramStarter } from '../daemon/program-starter.js';
import { processSubscriptions } from '../audit/process-audit.js';
import { startEventWatch } from '../audit/event-watch.js';
import { startEventTail } from '../audit/event-tail.js';
import { safely, safelyAsync } from '../daemon/state.js';
import { log, warn } from '../runtime/log.js';
import { adoptBootSecrets } from '../runtime/secrets.js';
import { installPools } from '../runtime/pools.js';
import { errMsg } from '../../core/util/errors.js';
import { Daemon } from '../daemon/daemon.js';
import { startLiveFolders } from '../daemon/live.js';
import { sessions } from '../daemon/sessions.js';
import { governor } from '../governor/index.js';
import { startAccountWatch } from '../daemon/accounts.js';
import { startHeartbeat } from '../daemon/heartbeat.js';
import { startHygiene } from '../hygiene/service.js';
import { startHeadroomLogTrim } from '../setup/headroom.js';

process.on('uncaughtException', (e) => warn('daemon: unexpected error (continuing): ' + (e.stack ?? errMsg(e))));
process.on('unhandledRejection', (e) => warn('daemon: unexpected error (continuing): ' + errMsg(e)));

installPools();
startProgramStarter();
const secrets = adoptBootSecrets();
log('Session daemon started (pid ' + process.pid + ').');
safely('leftover processes', () => sessions.sweepLeftovers());
// The first request is answered at once; what compiles a helper starts in the background (the memory governor first:
// its protection must not wait behind the others).
new Daemon().start();
safelyAsync('memory governor', () => governor.start());
log('Memory governor: ' + governor.describe());
safelyAsync('live folders', () => startLiveFolders(secrets.liveFoldersKey));
safely('port forwards', startRelays);
safelyAsync('clipboard', () => startClipboardBridge(secrets.clipboard));
safely('audit and event tail', () =>
  startEventWatch([...processSubscriptions(() => sessions.roots()), ...startEventTail()]),
);
safely('service sign-ins', startAccountWatch);
safely('heartbeat', () => startHeartbeat(() => sessions.count));
safelyAsync('hygiene', startHygiene);
safely('Headroom log', startHeadroomLogTrim);
