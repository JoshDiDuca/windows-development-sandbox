// How busy the processors were between two os.cpus() readings. Shared: the PC's watchdog measures the PC with it, the
// sandbox's heartbeat measures the sandbox.
import type os from 'node:os';

/** Total CPU use between two os.cpus() readings (percent), or null when no time passed. */
export function cpuPercentBetween(a: readonly os.CpuInfo[], b: readonly os.CpuInfo[]): number | null {
  let busy = 0;
  let total = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i].times;
    const y = b[i].times;
    const idle = y.idle - x.idle;
    const all = y.user - x.user + (y.nice - x.nice) + (y.sys - x.sys) + (y.irq - x.irq) + idle;
    busy += all - idle;
    total += all;
  }
  return total > 0 ? Math.round((busy / total) * 100) : null;
}
