// network.forwardPorts, PC side: http://localhost:<pc> on this PC reaches <sandbox> inside the sandbox while it runs.
// Runs in the background watcher. Listens on 127.0.0.1 only (nothing else on your network can use it), and connects
// only to an address the sandbox published that is on this PC's Hyper-V network (isSandboxAddress). Bytes are passed
// through, never looked at. No admin rights needed (no netsh portproxy).
import net from 'node:net';
import { z } from 'zod';
import { relayPort, type PortForward } from '../../shared/network/index.js';
import { RunDir } from '../../shared/channel/index.js';
import { JsonFile } from '../../shared/io/index.js';
import { hostStateFile } from '../storage/index.js';
import { isSandboxAddress } from '../channel/index.js';

const ForwardsSchema = z
  .array(z.object({ pc: z.number().int().min(1).max(65535), sandbox: z.number().int().min(1).max(65535) }))
  .max(64);
const forwardsFile = (storageRoot: string, dataPath: string): JsonFile<PortForward[]> =>
  new JsonFile(ForwardsSchema, hostStateFile(storageRoot, dataPath, '-forwards.json'));

/** Host-only: the forwards of the running sandbox (written at launch, read by the watcher). */
export function saveForwards(storageRoot: string, dataPath: string, forwards: PortForward[]): void {
  return forwardsFile(storageRoot, dataPath).write(forwards);
}
export function readForwards(storageRoot: string, dataPath: string): PortForward[] {
  return forwardsFile(storageRoot, dataPath).read() ?? [];
}

/** The sandbox's address on this PC's Hyper-V network, from its status (null until it has one). */
export function sandboxAddress(dataPath: string): string | null {
  return new RunDir(dataPath).readSandboxStatus()?.addresses?.find((a: string) => isSandboxAddress(a)) ?? null;
}

/** Starts one listener per forward; returns a function that stops them. */
export function startPortForwards(
  forwards: PortForward[],
  address: () => string | null,
  note: (message: string) => void = () => undefined,
): () => void {
  // The sandbox keeps its address while it runs: its status file is read for the first connection only, and again
  // after a connection that did not come about.
  let known: string | null = null;
  const servers = forwards.map((f, i) => {
    const server = net.createServer((client) => {
      const ip = (known ??= address());
      if (!ip) {
        client.destroy();
        return;
      }
      const target = net.connect(relayPort(i), ip);
      client.pipe(target).pipe(client);
      let connected = false;
      target.on('connect', () => (connected = true));
      target.on('error', () => {
        if (!connected) known = null;
        client.destroy();
      });
      client.on('error', () => target.destroy());
    });
    server.on('error', (e: NodeJS.ErrnoException) =>
      note(
        'localhost:' +
          f.pc +
          ' could not be forwarded' +
          (e.code === 'EADDRINUSE' ? ': something on this PC already uses that port' : ': ' + e.message),
      ),
    );
    server.listen(f.pc, '127.0.0.1', () => note('localhost:' + f.pc + ' -> sandbox port ' + f.sandbox));
    return server;
  });
  return () => servers.forEach((s) => s.close());
}
