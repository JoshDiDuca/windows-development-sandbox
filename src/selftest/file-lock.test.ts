// The lock file (one launch at a time, one settings writer at a time) and the safe settings write. Temp folders only.
import fs from 'node:fs';
import path from 'node:path';
import { updateTextFile } from '../core/util/index.js';
import { acquireLaunchLock } from '../host/launch/index.js';
import { acquireFileLock } from '../shared/io/file-lock.js';
import type { Suite } from './support/suite.js';

export const fileLockSuite: Suite = {
  name: 'file-lock',
  title: 'locks: one launch at a time, safe settings writes',
  run: (t) => {
    const dir = t.at('file-lock');
    const lock = path.join(dir, 'x.lock');

    t.section('the lock');
    const release = acquireFileLock(lock, { waitMs: 0 });
    t.check(release !== null && fs.existsSync(lock), 'the first caller gets the lock');
    t.check(acquireFileLock(lock, { waitMs: 0 }) === null, 'a second caller does not while the owner is alive');
    release?.();
    t.check(!fs.existsSync(lock), 'letting go removes the file');
    release?.();
    const again = acquireFileLock(lock, { waitMs: 0 });
    t.check(again !== null, 'it can be taken again after release');
    again?.();

    fs.writeFileSync(lock, JSON.stringify({ pid: 999999, at: Date.now() }));
    const takeover = acquireFileLock(lock, { waitMs: 0, isAlive: () => false });
    t.check(takeover !== null, 'a lock whose owner is gone is taken over');
    takeover?.();
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: 1000 }));
    const old = acquireFileLock(lock, { waitMs: 0, staleMs: 10, now: () => 1_000_000 });
    t.check(old !== null, 'a very old lock is taken over even when the pid is alive');
    old?.();
    fs.writeFileSync(lock, 'not json');
    const junk = acquireFileLock(lock, { waitMs: 0 });
    t.check(junk !== null, 'an unreadable lock file is replaced');
    junk?.();

    t.section('the launch lock');
    const storage = t.dir('file-lock-storage');
    const data = path.join(storage, 'data', 'main');
    const first = acquireLaunchLock(storage, data, { waitMs: 0 });
    let message = '';
    try {
      acquireLaunchLock(storage, data, { waitMs: 0 });
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    t.check(message.includes('Another launch'), 'a second launch for the same data folder fails with a message');
    t.check(
      (() => {
        const other = acquireLaunchLock(storage, path.join(storage, 'data', 'other'), { waitMs: 0 });
        other();
        return true;
      })(),
      'another data folder is not blocked',
    );
    first();
    acquireLaunchLock(storage, data, { waitMs: 0 })();
    t.check(true, 'after the first launch lets go, the next one starts');

    t.section('settings writes');
    const file = path.join(dir, 'config.json');
    const result = updateTextFile(file, (text) => ({ text: text + '{"a":1}\n', result: text.length }));
    t.check(
      result === 0 && fs.readFileSync(file, 'utf8') === '{"a":1}\n',
      'a missing file starts empty and is written',
    );
    updateTextFile(file, (text) => ({ text: null, result: text }));
    t.check(fs.readFileSync(file, 'utf8') === '{"a":1}\n', 'null leaves the file alone');
    t.check(!fs.existsSync(file + '.lock'), 'the lock file is gone afterwards');
    t.check(
      fs.readdirSync(dir).every((f) => !f.endsWith('.tmp')),
      'no temp files are left behind',
    );
    const held = acquireFileLock(file + '.lock', { waitMs: 0 });
    let busy = '';
    try {
      updateTextFile(file, () => ({ text: 'x', result: 0 }), { waitMs: 0 });
    } catch (e) {
      busy = e instanceof Error ? e.message : String(e);
    }
    held?.();
    t.check(busy.includes('right now') && fs.readFileSync(file, 'utf8') === '{"a":1}\n', 'a busy file is not written');
  },
};
