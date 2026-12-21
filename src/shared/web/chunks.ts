// Pure helpers for terminal output on the hot path: joining the chunks of one animation frame into one write.

/** One buffer holding all chunks in order (the same buffer when there is only one). */
export function joinChunks(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

/** Collects chunks and hands them out as one buffer per flush; `flush` is scheduled once per batch by the caller. */
export class OutputBatcher {
  private chunks: Uint8Array[] = [];

  /** Adds a chunk; true when this is the first of a new batch (the caller schedules a flush). */
  add(bytes: Uint8Array): boolean {
    this.chunks.push(bytes);
    return this.chunks.length === 1;
  }

  /** Everything queued as one buffer, or null when nothing is queued. */
  take(): Uint8Array | null {
    if (this.chunks.length === 0) return null;
    const joined = joinChunks(this.chunks);
    this.chunks = [];
    return joined;
  }
}
