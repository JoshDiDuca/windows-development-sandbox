// The node_modules folders the node package-manager shim bound to local folders (sandbox/csharp/NodePmShim.cs and
// `BuildDisk.exe bind-local`): their roots are listed in <localDir>\local-binds\binds.txt, one per line. The shutdown
// unbinds them (before the build disk detaches); the bind dies with the VM anyway, so a failure is only a warning.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { localDir } from '../runtime/paths.js';
import { ensureCompiledAsync } from '../runtime/csc.js';
import { warn } from '../runtime/log.js';
import { errMsg } from '../../core/util/errors.js';
import { parseLocalBinds } from './local-bind-roots.js';

const UNBIND_MS = 15_000;
export { parseLocalBinds };

function unbindOne(exe: string, root: string): Promise<void> {
  return new Promise((resolve) => {
    execFile(exe, ['unbind', root], { windowsHide: true, timeout: UNBIND_MS }, (error) => {
      if (error) warn('Local bind: not unbound ' + root + ': ' + errMsg(error));
      resolve();
    });
  });
}

/** Unbinds every recorded node_modules and forgets the record. Never throws. */
export async function unbindLocalBinds(): Promise<void> {
  const record = path.join(localDir, 'local-binds', 'binds.txt');
  try {
    const roots = parseLocalBinds(await fs.promises.readFile(record, 'utf8').catch(() => ''));
    if (!roots.length) return;
    const exe = await ensureCompiledAsync('builddisk');
    for (const root of roots) await unbindOne(exe, root);
    await fs.promises.rm(record, { force: true });
  } catch (e) {
    warn('Local binds: ' + errMsg(e));
  }
}
