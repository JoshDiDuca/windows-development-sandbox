// Names, paths and text coming from a hostile sandbox or workspace: file names, deletes, printed text, mappings, state
// files and the launch path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertCmdSafePath } from '../host/sandbox/index.js';
import { assertSafeMapping } from '../core/safe-paths.js';
import { safeText } from '../core/util/index.js';
import { isSafeFileName } from '../shared/paths/index.js';
import {
  CoalescingWriter,
  readGuestValid,
  readGuestValidAsync,
  removeRefusal,
  safeRemove,
  writeFileAtomicAsync,
} from '../shared/io/index.js';
import { syncClaudeMem } from '../sync/index.js';
import type { SyncState } from '../sync/sync-state.js';
import { RunDir } from '../shared/channel/index.js';
import { z } from 'zod';
import { rotateLog, rotateOpenLog, writeJsonAtomic } from '../shared/io/index.js';
import type { Suite } from './support/suite.js';

export const hostileInputSuite: Suite = {
  name: 'hostile-input',
  title: 'file names, deletes, printed text, mappings and state files from an untrusted sandbox',
  run: async (t, f) => {
    t.section('file names');
    const unsafe = ['CON.jsonl', 'nul', 'aux.json', 'COM1.txt', 'a:b', 'x.jsonl.', 'x ', '..', 'a\\b', 'LPT3'];
    t.equal(
      unsafe.filter(isSafeFileName),
      [],
      'device names, streams and trailing dots are not valid names to copy into this PC',
    );
    const fine = ['C--Workspace-app', 'a.jsonl', '.credentials.json', 'console.jsonl'];
    t.equal(
      fine.filter((name) => !isSafeFileName(name)),
      [],
      'ordinary names (even ones that merely contain a device name) are valid',
    );

    t.section('deletes');
    const profile = os.homedir();
    const root = t.at('safe-root');
    const targets: Record<string, string> = {
      'your profile': profile,
      'a folder above your profile': path.dirname(profile),
      'a drive root': 'C:\\',
      Windows: 'C:\\Windows',
      'an empty path': '',
      'a relative path': 'relative\\folder',
      'a path outside the root': t.at('outside-root', 'x'),
    };
    for (const [what, target] of Object.entries(targets))
      t.check(removeRefusal(target, root) !== null, 'a delete is refused for ' + what);
    t.check(
      removeRefusal('\\\\?\\C:\\Users\\someone\\x', '\\\\?\\C:\\Users\\someone') !== null,
      'a delete is refused for \\\\?\\ paths',
    );
    t.check(removeRefusal('C:\\Windows\\Temp\\x', 'C:\\Windows\\Temp') !== null, 'a delete is refused inside Windows');
    t.check(
      removeRefusal('C:\\Program Files\\x\\y', 'C:\\Program Files\\x') !== null,
      'a delete is refused inside Program Files',
    );
    t.check(
      removeRefusal('C:\\Program Files\\App\\versions\\1.0.0', 'C:\\Program Files\\App\\versions') === null &&
        removeRefusal('C:\\Program Files\\App\\versions', 'C:\\Program Files\\App') !== null,
      "an all-users install may delete inside its own folders, never a whole program's",
    );
    const allowedTarget = path.join(root, 'tools', 'go');
    t.write(path.join(allowedTarget, 'go.exe'), 'x');
    safeRemove(allowedTarget, root);
    t.check(!fs.existsSync(allowedTarget), 'a folder inside its root is deleted');
    const outside = t.at('delete-outside');
    t.write(path.join(outside, 'sub', 'precious.txt'), 'keep');
    const linkRoot = t.at('delete-root');
    fs.mkdirSync(linkRoot, { recursive: true });
    let linkMade = true;
    try {
      fs.symlinkSync(outside, path.join(linkRoot, 'via'), 'junction');
    } catch {
      linkMade = false; // Mapped folders refuse links: the check below is skipped here.
    }
    if (linkMade) {
      await t.throws(
        () => safeRemove(path.join(linkRoot, 'via', 'sub'), linkRoot),
        'is a link',
        'a delete that goes through a link in the middle of the path is refused',
      );
    }
    t.check(
      fs.existsSync(path.join(outside, 'sub', 'precious.txt')),
      'what a link in the path points at is untouched' + (linkMade ? '' : ' (no link could be made here: skipped)'),
    );

    t.section('files the sandbox wrote (bounded reads)');
    const Small = z.object({ a: z.number() });
    const guestDir = t.at('guest-files');
    t.write(path.join(guestDir, 'ok.json'), '{"a":1}');
    t.write(path.join(guestDir, 'big.json'), '{"a":1,"pad":"' + 'x'.repeat(2000) + '"}');
    t.check(readGuestValid(Small, path.join(guestDir, 'ok.json'))?.a === 1, 'a small valid file is read');
    t.check(
      readGuestValid(Small, path.join(guestDir, 'big.json'), 1000) === null &&
        readGuestValid(Small, path.join(guestDir, 'gone.json')) === null,
      'an oversized or missing file reads as nothing',
    );
    let fileLinked = true;
    try {
      fs.symlinkSync(path.join(guestDir, 'ok.json'), path.join(guestDir, 'link.json'), 'file');
    } catch {
      fileLinked = false; // No links on this folder: skipped.
    }
    t.check(
      !fileLinked || readGuestValid(Small, path.join(guestDir, 'link.json')) === null,
      'a link is not followed when reading a file the sandbox wrote' + (fileLinked ? '' : ' (no link here: skipped)'),
    );
    t.check(
      (await readGuestValidAsync(Small, path.join(guestDir, 'ok.json')))?.a === 1 &&
        (await readGuestValidAsync(Small, path.join(guestDir, 'big.json'), 1000)) === null &&
        (await readGuestValidAsync(Small, path.join(guestDir, 'gone.json'))) === null,
      'the asynchronous read gives the same answers: valid, oversized and missing',
    );
    t.write(path.join(guestDir, 'bad.json'), '{"a":');
    t.write(path.join(guestDir, 'wrong.json'), '{"a":"x"}');
    t.check(
      (await readGuestValidAsync(Small, path.join(guestDir, 'bad.json'))) === null &&
        (await readGuestValidAsync(Small, path.join(guestDir, 'wrong.json'))) === null,
      'the asynchronous read refuses invalid JSON and a wrong shape',
    );
    t.check(
      !fileLinked || (await readGuestValidAsync(Small, path.join(guestDir, 'link.json'))) === null,
      'the asynchronous read does not follow a link either' + (fileLinked ? '' : ' (no link here: skipped)'),
    );
    const runData = t.at('guest-run');
    const run = new RunDir(runData);
    fs.mkdirSync(run.sessionsDir, { recursive: true });
    for (let i = 0; i < 700; i++) fs.writeFileSync(path.join(run.sessionsDir, 'junk' + i + '.json'), 'x');
    t.check(
      fs.readdirSync(run.sessionsDir).length === 700 && run.listSessions().length === 0,
      'a folder the sandbox filled with junk is scanned without reading it all',
    );

    t.section('text, mappings, state files, launch path');
    t.equal(
      safeText('ok \x1b[31mred\x1b[0m \x1b]52;c;ZXZpbA==\x07\x1b]0;title\x07\x1b[2J\x07end'),
      'ok \x1b[31mred\x1b[0m end',
      'sandbox text printed on this PC keeps colours but loses every other escape sequence',
    );
    await t.throws(
      () => assertSafeMapping(path.join(t.packageRoot, 'dist'), t.packageRoot, t.at('storage')),
      'overlaps',
      'extra mappings may not reach the install folder',
    );
    await t.throws(
      () => assertSafeMapping(t.at('storage', 'data'), t.packageRoot, t.at('storage')),
      'overlaps',
      'extra mappings may not reach the storage folder',
    );
    const atomicFile = t.at('atomic', 'state.json');
    writeJsonAtomic(atomicFile, { a: 1 });
    writeJsonAtomic(atomicFile, { a: 2 });
    t.equal(t.readJson(atomicFile).a, 2, 'state files are replaced whole...');
    t.equal(fs.readdirSync(path.dirname(atomicFile)).length, 1, '... with no temp files left behind');
    await t.throws(
      () => assertCmdSafePath('C:\\a\\%TEMP%\\agent.wsb'),
      'cannot be started safely',
      'a launch path with %VAR% (which cmd.exe would expand) is refused',
    );
    await t.throws(
      () => assertCmdSafePath('C:\\a"&calc&"\\agent.wsb'),
      'cannot be started safely',
      'a launch path with quotes and & is refused',
    );

    t.section('repo files read on this PC (security review 2026-10)');
    const repoDir = t.dir('hostile-versions');
    fs.writeFileSync(path.join(repoDir, '.nvmrc'), '\u001b]52;c;ZXZpbA==\u0007\u001b[2J20\n');
    fs.writeFileSync(path.join(repoDir, '.python-version'), '3.12.1\n');
    const versionsRun = await f.run({ cwd: repoDir });
    t.check(
      !versionsRun.versions.node.spec.includes('\u001b') &&
        versionsRun.versions.node.source !== '.nvmrc' &&
        versionsRun.versions.python.spec === '3.12.1',
      'a version file holding escape codes is ignored (it would reach the launch table); a plain one is used',
      JSON.stringify(versionsRun.versions),
    );
    fs.writeFileSync(path.join(repoDir, '.sandbox-config.json'), '{"readOnly": true}' + ' '.repeat(1100 * 1024));
    await t.throws(
      () => f.run({ cwd: repoDir, trustConfig: true }),
      'over 1 MB',
      'a .sandbox-config.json over 1 MB is refused before it is parsed',
    );
    fs.rmSync(path.join(repoDir, '.sandbox-config.json'));

    t.section('status files written without blocking');
    const asyncAtomicFile = t.at('atomic-async', 'status.json');
    await writeFileAtomicAsync(asyncAtomicFile, 'one');
    await writeFileAtomicAsync(asyncAtomicFile, 'two');
    t.check(
      fs.readFileSync(asyncAtomicFile, 'utf8') === 'two' &&
        fs.readdirSync(path.dirname(asyncAtomicFile)).every((n) => !n.endsWith('.tmp')),
      'an asynchronous atomic write creates and replaces a file and leaves no temp file',
    );
    class CountingWriter extends CoalescingWriter {
      stores = 0;
      protected override store(file: string, text: string): Promise<void> {
        this.stores++;
        return super.store(file, text);
      }
    }
    const errors: string[] = [];
    const writer = new CountingWriter((file) => errors.push(file));
    const burstFile = t.at('coalesce', 'burst.json');
    const burst: Promise<void>[] = [];
    for (let i = 0; i < 50; i++) burst.push(writer.writeJson(burstFile, { n: i }));
    await burst[49];
    await Promise.all(burst);
    t.check(
      (JSON.parse(fs.readFileSync(burstFile, 'utf8')) as { n: number }).n === 49 &&
        fs.readdirSync(path.dirname(burstFile)).every((n) => !n.endsWith('.tmp')) &&
        writer.stores < 50 &&
        errors.length === 0,
      '50 quick writes leave the newest status, no temp file, and fewer than 50 real writes (' + writer.stores + ')',
    );

    t.section('a guest save cut off between its two renames');
    const cutHost = t.at('cut-host');
    const cutStore = t.at('cut-store');
    const cutHostDb = t.write(path.join(cutHost, 'claude-mem.db'), 'old');
    t.write(path.join(cutStore, 'claude-mem.db.previous'), 'newest');
    t.write(path.join(cutStore, 'claude-mem.db.incoming'), 'half');
    t.write(path.join(cutStore, 'claude-mem.db-wal.previous'), 'newest-wal');
    const stampNow = (f: string): number => fs.statSync(f).mtimeMs;
    const cutState: SyncState = {
      hostClaudeDir: cutHost,
      hostWorkspace: cutHost,
      guestWorkspace: cutStore,
      memHostStamp: fs.statSync(cutHostDb).mtimeMs,
      memGuestStamp: 1,
    };
    syncClaudeMem(cutHost, cutStore, cutState, 'in');
    t.check(
      fs.readFileSync(path.join(cutStore, 'claude-mem.db'), 'utf8') === 'newest' &&
        fs.readFileSync(path.join(cutStore, 'claude-mem.db-wal'), 'utf8') === 'newest-wal' &&
        !fs.existsSync(path.join(cutStore, 'claude-mem.db.incoming')),
      'a store left with only its .previous files gets them back, and the PC sync-in does not wipe them',
    );
    syncClaudeMem(cutHost, cutStore, { ...cutState, memGuestStamp: 1, memHostStamp: stampNow(cutHostDb) }, 'out');
    t.check(
      fs.readFileSync(path.join(cutHost, 'claude-mem.db'), 'utf8') === 'newest',
      'and the newest database is then copied out to this PC',
    );

    // A kill after the first rename leaves a finished .incoming that is newer than .previous: the PC must not lose it.
    const doneStore = t.at('done-store');
    t.write(path.join(doneStore, 'claude-mem.db.previous'), 'older');
    t.write(path.join(doneStore, 'claude-mem.db.incoming'), 'newest-incoming');
    t.write(path.join(doneStore, 'claude-mem.db.incoming.size'), String('newest-incoming'.length));
    // The PC side is unchanged since the last sync (its -wal is newer than its database, so use a time after both).
    syncClaudeMem(cutHost, doneStore, { ...cutState, memHostStamp: Date.now() + 60000 }, 'in');
    t.check(
      fs.readFileSync(path.join(doneStore, 'claude-mem.db'), 'utf8') === 'newest-incoming' &&
        !fs.existsSync(path.join(doneStore, 'claude-mem.db.previous')) &&
        !fs.existsSync(path.join(doneStore, 'claude-mem.db.incoming.size')),
      'a finished .incoming goes in ahead of the older .previous, and the PC sync-in does not wipe it',
    );

    // A -wal.previous from an older version, beside a database that was not rolled back, must not be put back.
    const lateStore = t.at('late-store');
    t.write(path.join(lateStore, 'claude-mem.db'), 'current');
    t.write(path.join(lateStore, 'claude-mem.db-wal.previous'), 'stale-wal');
    syncClaudeMem(cutHost, lateStore, { ...cutState, memHostStamp: Date.now() + 60000 }, 'in');
    t.check(
      !fs.existsSync(path.join(lateStore, 'claude-mem.db-wal')) &&
        !fs.existsSync(path.join(lateStore, 'claude-mem.db-wal.previous')),
      'a -wal.previous is put back only when its database was rolled back in the same call',
    );

    t.section('a log that grows for ever (Headroom appends to one on the data disk)');
    const logFile = t.at('rotate', 'proxy.log');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    t.check(!rotateLog(logFile, 10), 'no log yet: nothing to rotate');
    fs.writeFileSync(logFile, 'x'.repeat(10));
    t.check(!rotateLog(logFile, 10) && fs.existsSync(logFile), 'a log at the limit stays');
    fs.writeFileSync(logFile + '.1', 'old');
    fs.writeFileSync(logFile, 'y'.repeat(11));
    t.check(rotateLog(logFile, 10), 'a log over the limit is rotated');
    t.check(
      !fs.existsSync(logFile) && fs.readFileSync(logFile + '.1', 'utf8') === 'y'.repeat(11),
      'it replaces the older copy',
    );
    // The writer keeps the file open (Headroom runs for the sandbox's life): copy, empty in place, carry on appending.
    const openLog = t.at('rotate', 'open.log');
    const fd = fs.openSync(openLog, 'a');
    try {
      fs.writeSync(fd, 'a'.repeat(30));
      t.check(!(await rotateOpenLog(openLog, 30, 2)), 'an open log at the limit stays');
      fs.writeSync(fd, 'b');
      t.check(await rotateOpenLog(openLog, 30, 2), 'an open log over the limit is rotated');
      fs.writeSync(fd, 'new');
      fs.writeSync(fd, 'c'.repeat(40));
      await rotateOpenLog(openLog, 30, 2);
      fs.writeSync(fd, 'last');
    } finally {
      fs.closeSync(fd);
    }
    t.check(
      fs.readFileSync(openLog, 'utf8') === 'last' &&
        fs.readFileSync(openLog + '.1', 'utf8') === 'new' + 'c'.repeat(40) &&
        fs.readFileSync(openLog + '.2', 'utf8') === 'a'.repeat(30) + 'b' &&
        !fs.existsSync(openLog + '.3'),
      'the writer carries on at the start of the emptied file, and only two older copies are kept',
    );
  },
};
