// Pure helpers for terminal output on the hot path: joining the chunks of one animation frame into one write, and a
// byte scan for OSC 52 (clipboard write) that needs no text decoder.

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

/** True when the bytes contain an OSC 52 clipboard write: ESC ] (or the C1 byte 0x9d), up to two 0s, "52;". */
export function hasOsc52(bytes: Uint8Array): boolean {
  const n = bytes.length;
  for (let i = 0; i < n - 3; i++) {
    const b = bytes[i];
    let j: number;
    if (b === 0x1b && bytes[i + 1] === 0x5d) j = i + 2;
    else if (b === 0x9d) j = i + 1;
    else continue;
    for (let zeros = 0; zeros < 2 && bytes[j] === 0x30; zeros++) j++;
    if (bytes[j] === 0x35 && bytes[j + 1] === 0x32 && bytes[j + 2] === 0x3b) return true;
  }
  return false;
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
