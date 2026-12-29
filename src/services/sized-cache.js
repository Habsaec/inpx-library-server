// Estimate retained plain data without serializing pages or copying image buffers.
// Abort the estimate early for oversized, deeply nested or non-data values.
function estimate(value, remaining, depth = 0) {
  if (typeof value === 'string') return 24 + value.length * 2;
  if (!value || typeof value !== 'object') return 16;
  if (ArrayBuffer.isView(value)) return 96 + value.buffer.byteLength;
  if (depth >= 12) return Infinity;
  let bytes = 64;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    bytes += 24 + key.length * 2 + estimate(value[key], remaining - bytes, depth + 1);
    if (bytes > remaining) break;
  }
  return bytes;
}

export class SizedCache {
  #entries = new Map();
  #bytes = 0;
  #hits = 0;
  #misses = 0;
  #evictions = 0;

  constructor(maxBytes) {
    this.maxBytes = maxBytes;
  }

  get bytes() { return this.#bytes; }
  get size() { return this.#entries.size; }
  get hits() { return this.#hits; }
  get misses() { return this.#misses; }
  get evictions() { return this.#evictions; }
  keys() { return this.#entries.keys(); }

  get(key) {
    const entry = this.#entries.get(key);
    if (entry === undefined) {
      this.#misses++;
      return undefined;
    }
    this.#hits++;
    return entry.value;
  }

  touch(key) {
    const entry = this.#entries.get(key);
    if (!entry) return;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
  }

  delete(key) {
    const entry = this.#entries.get(key);
    if (!entry) return false;
    this.#bytes -= entry.bytes;
    return this.#entries.delete(key);
  }

  clear() {
    this.#entries.clear();
    this.#bytes = 0;
  }

  trim(factor = 0.25) {
    const f = Number(factor);
    if (!Number.isFinite(f) || f >= 1) return 0;
    if (f <= 0) {
      const evicted = this.#entries.size;
      this.clear();
      this.#evictions += evicted;
      return evicted;
    }
    const targetEntries = Math.floor(this.#entries.size * f);
    const targetBytes = Math.floor(this.maxBytes * f);
    let evicted = 0;
    while (this.#entries.size > 0 && (this.#entries.size > targetEntries || this.#bytes > targetBytes)) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
      evicted++;
    }
    this.#evictions += evicted;
    return evicted;
  }

  set(key, value, maxEntries, bytes = estimate(value, this.maxBytes)) {
    this.delete(key);
    bytes += 64 + String(key).length * 2;
    if (bytes > this.maxBytes || maxEntries < 1) return 0;
    let evicted = 0;
    while (this.size && (this.size >= maxEntries || this.bytes + bytes > this.maxBytes)) {
      this.delete(this.keys().next().value);
      evicted++;
    }
    this.#entries.set(key, { value, bytes });
    this.#bytes += bytes;
    this.#evictions += evicted;
    return evicted;
  }

  stats() {
    return {
      entries: this.#entries.size,
      bytes: this.#bytes,
      maxBytes: this.maxBytes,
      hits: this.#hits,
      misses: this.#misses,
      evictions: this.#evictions
    };
  }
}
