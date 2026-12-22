// "Only one of these runs": a named pipe that belongs to whoever created it. Windows lets exactly one process create a
// pipe name first, keeps it for as long as that process lives (also when it hangs) and takes it back the moment it
// ends, however it ends. So a slot is never stale, a reused process id means nothing, and no file has to be cleaned up.
// Names start with a hash of the storage folder: another user's or another storage folder's slots are other names.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { sleep } from '../../core/util/index.js';

const PIPES = '\\\\.\\pipe\\';
const KNOCK_TIMEOUT_MS = 2000;
const RETRY_MS = 200;

/** `watch`: a background sync; `web`: the web UI server; `launch`: a launch; `data`: work on a data folder at rest. */
export type SlotKind = 'watch' | 'web' | 'launch' | 'data';

export interface Slot {
  readonly name: string;
  /** Lets go; resolves once the name is free. The end of the process does the same. */
  release(): Promise<void>;
}

const hash = (text: string, length: number): string =>
  crypto.createHash('sha256').update(text).digest('hex').slice(0, length);

/** The same folder however its path is spelled. */
function sameFolder(folder: string): string {
  try {
    return fs.realpathSync.native(folder).toLowerCase();
  } catch {
    return path.resolve(folder).toLowerCase();
  }
}

/** `wsbx-<kind>.<storage folder>[.<part>...]`; every part is one word, so a name splits on its dots. */
export function slotName(kind: SlotKind, storageRoot: string, ...parts: readonly string[]): string {
  return ['wsbx-' + kind, hash(sameFolder(storageRoot), 16), ...parts].join('.');
}

/** A data set's name as one part of a slot name (the hash keeps names apart that read the same without their signs). */
export function setPart(dataPath: string): string {
  const name = path.basename(dataPath).toLowerCase();
  return name.replace(/[^a-z0-9_-]/g, '_').slice(0, 40) + '-' + hash(name, 6);
}

/** A launch id as one part of a slot name. */
export function launchPart(launchId: string): string {
  return launchId.replace(/[^A-Za-z0-9-]/g, '').slice(0, 64) || 'none';
}

/** Takes the slot, or null when another process has it. `onKnock`: somebody asks the holder to look around now. */
export function takeSlot(name: string, onKnock: () => void = () => undefined): Promise<Slot | null> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => undefined);
      socket.destroy();
      onKnock();
    });
    server.on('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? resolve(null) : reject(e)));
    server.listen(PIPES + name, () =>
      resolve({ name, release: () => new Promise<void>((done) => void server.close(() => done())) }),
    );
  });
}

/** Takes the slot as soon as its holder lets go; null when it still has it after `waitMs`. */
export async function waitForSlot(name: string, waitMs: number): Promise<Slot | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const slot = await takeSlot(name);
    if (slot || Date.now() >= deadline) return slot;
    await sleep(RETRY_MS);
  }
}

/** The slots held now whose name is `name` or starts with `name` and a dot; null when Windows did not say. */
export function heldSlots(name: string): string[] | null {
  try {
    return fs.readdirSync(PIPES).filter((held) => held === name || held.startsWith(name + '.'));
  } catch {
    return null;
  }
}

/** Asks the holder of a slot to look around now (it decides by itself; nothing is sent). Never fails. */
export function knock(name: string): Promise<void> {
  return new Promise((resolve) => {
    const socket = net.connect(PIPES + name);
    const done = (): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };
    const timer = setTimeout(done, KNOCK_TIMEOUT_MS);
    socket.on('connect', done);
    socket.on('error', done);
  });
}
