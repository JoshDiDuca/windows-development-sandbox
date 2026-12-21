// A cache of what git said that cannot go stale (keyed by commit id, or by a stamp that changes with the refs): a
// commit, a blob, blame, a tree, a log page. Least recently used goes first, bounded by size.
export class GitCache {
  private readonly entries = new Map<string, { value: unknown; bytes: number }>();
  private total = 0;

  constructor(private readonly maxBytes = 64 * 1024 * 1024) {}

  get<T>(key: string): T | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    // Re-insert: the newest key of a Map is the last one.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value as T;
  }

  set(key: string, value: unknown, bytes?: number): void {
    const size = bytes ?? Math.max(64, JSON.stringify(value)?.length ?? 64) * 2;
    if (size > this.maxBytes / 4) return;
    const old = this.entries.get(key);
    if (old) this.total -= old.bytes;
    this.entries.delete(key);
    this.entries.set(key, { value, bytes: size });
    this.total += size;
    for (const [k, e] of this.entries) {
      if (this.total <= this.maxBytes) break;
      this.entries.delete(k);
      this.total -= e.bytes;
    }
  }

  delete(key: string): void {
    const old = this.entries.get(key);
    if (old) this.total -= old.bytes;
    this.entries.delete(key);
  }

  /** Runs `make` once per key (the value is kept). */
  async through<T>(key: string, make: () => Promise<T>): Promise<T> {
    const hit = this.get<T>(key);
    if (hit !== undefined) return hit;
    const value = await make();
    this.set(key, value);
    return value;
  }

  get bytes(): number {
    return this.total;
  }
}
