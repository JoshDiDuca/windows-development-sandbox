// Pure choices for the guest's native toolchains (guest/toolchains/native/vcruntime.ts and mesa.ts): which Visual C++
// runtime installer is the newest, and which display adapter programs should get.

/** `14.44.35211.00` or `v14.50.35719.0` as four numbers; null when it has no three-part version. */
function versionParts(text: string): number[] | null {
  const m = /(\d{1,5})\.(\d{1,5})\.(\d{1,6})(?:\.(\d{1,6}))?/.exec(text);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] ?? 0)];
}

function compareParts(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

export interface RuntimeCandidate {
  readonly path: string;
  readonly version: string;
}

/**
 * The installer to run: the path of the newest candidate whose version is greater than the installed one (nothing
 * installed: the newest candidate). Null when none is newer; unparsable versions are ignored.
 */
export function newestRuntime(installed: string | null, candidates: readonly RuntimeCandidate[]): string | null {
  const have = installed === null ? null : versionParts(installed);
  let best: { path: string; parts: number[] } | null = null;
  for (const c of candidates) {
    const parts = versionParts(c.version);
    if (!parts) continue;
    if (have && compareParts(parts, have) <= 0) continue;
    if (!best || compareParts(parts, best.parts) > 0) best = { path: c.path, parts };
  }
  return best?.path ?? null;
}

export interface GpuAdapter {
  readonly name: string;
  /** Bytes; 0 when Windows does not say (the sandbox's virtual GPU reports none). */
  readonly ram: number;
}

/** `Name<TAB>AdapterRAM<TAB>PNPDeviceID` lines (guest get-gpu-names.ps1) as adapters; blank lines are dropped. */
export function parseAdapters(text: string): GpuAdapter[] {
  const out: GpuAdapter[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [name = '', ram = ''] = line.split('\t');
    if (!name.trim()) continue;
    const bytes = Number(ram.trim());
    out.push({ name: name.trim(), ram: Number.isFinite(bytes) && bytes > 0 ? bytes : 0 });
  }
  return out;
}

export const VIRTUAL_ADAPTER = /^Microsoft (Remote Display|Basic (Render|Display))/i;
const INTEGRATED_ADAPTER = /Radeon\(TM\) Graphics$|UHD|Iris|Intel\(R\) Graphics/i;

/**
 * The adapter programs should use: a real one, a non-integrated one first (NVIDIA before others, then the most memory),
 * else the integrated one; null when only Microsoft's virtual adapters are there (no GPU).
 */
export function pickAdapter(adapters: readonly GpuAdapter[]): string | null {
  const real = adapters.filter((a) => !VIRTUAL_ADAPTER.test(a.name));
  const discrete = real.filter((a) => !INTEGRATED_ADAPTER.test(a.name));
  const rank = (a: GpuAdapter): number => (/nvidia/i.test(a.name) ? 1 : 0);
  const best = [...discrete].sort((a, b) => rank(b) - rank(a) || b.ram - a.ram)[0];
  return (best ?? real[0])?.name ?? null;
}
