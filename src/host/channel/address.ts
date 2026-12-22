// Which addresses of a sandbox this PC may connect to. A file of its own with no imports from the host, so anything may
// use it without an import cycle.
import net from 'node:net';
import os from 'node:os';

const ipToInt = (ip: string): number => ip.split('.').reduce((n: number, part: string) => n * 256 + Number(part), 0);

/**
 * True only for IPv4 addresses inside the subnet of one of this PC's Hyper-V adapters ("vEthernet ..."), which is
 * where Windows Sandbox lives. Stops a compromised sandbox from pointing the host (and your keystrokes) anywhere else.
 */
export function isSandboxAddress(ip: string, interfaces = os.networkInterfaces()): boolean {
  if (!net.isIPv4(ip)) return false;
  // WSL's adapter is a Hyper-V adapter too, but no sandbox lives there: keystrokes must never go to a WSL VM.
  return Object.entries(interfaces).some(
    ([name, list]) =>
      /^vEthernet/i.test(name) &&
      !/WSL/i.test(name) &&
      (list ?? []).some((i) => {
        if (i.family !== 'IPv4' || i.internal) return false;
        const mask = ipToInt(i.netmask);
        return mask !== 0 && (ipToInt(i.address) & mask) === (ipToInt(ip) & mask) && i.address !== ip;
      }),
  );
}
