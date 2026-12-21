// The browser keeps a few terminals alive after their page is left (pure bookkeeping, no DOM): least recently shown
// ones are disposed past `max`, one whose session is over goes at once, and sessions that are no longer listed go.

export interface Cacheable {
  /** The session behind it ended or failed for good. */
  readonly over: boolean;
}

export class TerminalCache<T extends Cacheable> {
  private readonly items = new Map<string, T>();
  private readonly shown = new Set<string>();

  constructor(
    private readonly max: number,
    private readonly dispose: (item: T) => void,
  ) {}

  get size(): number {
    return this.items.size;
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  /** The kept terminal for `id`, or a new one; either way it counts as shown and most recently used. */
  acquire(id: string, make: () => T): T {
    let item = this.items.get(id);
    if (item) this.items.delete(id);
    else item = make();
    this.items.set(id, item);
    this.shown.add(id);
    return item;
  }

  /** The page showing `id` was left: kept, unless its session is over; then the oldest unshown ones go past `max`. */
  release(id: string): void {
    this.shown.delete(id);
    const item = this.items.get(id);
    if (item?.over) {
      this.destroy(id);
      return;
    }
    for (const [key] of this.items) {
      if (this.items.size <= this.max) break;
      if (!this.shown.has(key)) this.destroy(key);
    }
  }

  destroy(id: string): void {
    const item = this.items.get(id);
    if (!item) return;
    this.items.delete(id);
    this.shown.delete(id);
    this.dispose(item);
  }

  /** Disposes the terminals of sessions that are no longer listed (one being shown is left to its page). */
  prune(listed: ReadonlySet<string>): void {
    for (const id of [...this.items.keys()]) if (!listed.has(id) && !this.shown.has(id)) this.destroy(id);
  }
}
