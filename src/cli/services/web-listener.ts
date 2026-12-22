// Whose program answers on the web UI's port, before `sandbox remote` sends a password to it. A web user's password
// must
// only go to the owner's own web UI: another local account could bind the port when the owner's server is not running.
// Windows' own table says which account the other end of a connection belongs to (HostTools web-helper, the same check
// the web server makes of its callers), so we connect, then ask about the end that is not ours.
import net from 'node:net';
import { accountOf, HostToolsHelper, type WindowsAccount } from '../../host/remote/index.js';
import type { SandboxOwner } from '../../host/sharing/owner.js';

const CONNECT_TIMEOUT_MS = 5000;

/** The web UI's port and the Windows account that must hold it, from the running sandbox's record. */
export interface WebTarget {
  readonly port: number;
  /** The SID of the owner of the web UI: null when it cannot be known (no sandbox is running). */
  readonly ownerSid: string | null;
}

/** Where the web UI of the running sandbox's owner is. Your own settings are used when it is yours or unknown. */
export function webTarget(owner: SandboxOwner, ownPort: number, ownSid: () => string): WebTarget {
  if (owner.kind === 'other') return { port: owner.record.webPort ?? ownPort, ownerSid: owner.record.sid };
  if (owner.kind === 'mine') return { port: ownPort, ownerSid: ownSid() };
  return { port: ownPort, ownerSid: null };
}

/** Why a password must not be sent to what answers on the port; null when it is the owner's account. */
export function listenerProblem(account: WindowsAccount | null, ownerSid: string | null): string | null {
  if (ownerSid === null) return 'Cannot tell whose web UI this is: no sandbox of its owner is running.';
  if (!account) return 'Cannot tell which Windows account answers on the web UI port.';
  if (account.sid.toUpperCase() !== ownerSid.toUpperCase())
    return 'The web UI port is answered by ' + account.user + ', not by its owner.';
  return null;
}

/** The Windows account that holds the listener on 127.0.0.1:<port>, or null when it cannot be found out. */
export async function listenerAccount(storageRoot: string, port: number): Promise<WindowsAccount | null> {
  const helper = HostToolsHelper.start(storageRoot);
  if (!helper) return null;
  const socket = new net.Socket();
  try {
    await new Promise<void>((resolve, reject) => {
      socket.setTimeout(CONNECT_TIMEOUT_MS, () => reject(new Error('timeout')));
      socket.once('error', reject);
      socket.connect(port, '127.0.0.1', resolve);
    });
    // The helper answers about the process at the end that is not `serverPid` (this one): the listener's.
    return accountOf(
      await helper.peer({
        localAddress: '127.0.0.1',
        localPort: socket.localPort ?? 0,
        remoteAddress: '127.0.0.1',
        remotePort: port,
      }),
    );
  } catch {
    return null;
  } finally {
    socket.destroy();
    helper.stop();
  }
}
