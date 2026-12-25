// What the CAD kernel made of a piece of geometry, kept by its content. An agent edits one
// link of a design at a time and wheels come in fours, so most solids have been seen before.
//
// Only plain data is kept, never a handle into the kernel's WASM memory, so there is nothing
// to `.delete()` and dropping an entry cannot pull a shape from under a running evaluation.
// The cache lives and dies with its worker, so a new kernel or new code starts empty.

import { serialize } from 'node:v8';

export const GEOMETRY_CACHE_LIMITS = Object.freeze({ maxEntries: 1024, maxBytes: 64 * 1024 * 1024 });
// Rough size of an entry's small objects (Map slot, inertia, box), on top of its buffers.
const ENTRY_OVERHEAD_BYTES = 1024;

/**
 * A key holding every value exactly. Not JSON, which writes some different numbers the
 * same way (-0 and 0): two different inputs must never share a key.
 */
export function contentKey(...inputs) {
  return serialize(inputs).toString('latin1');
}

/** Least recently used entries go first, by count and by bytes. */
export class GeometryCache {
  constructor({ maxEntries, maxBytes } = GEOMETRY_CACHE_LIMITS) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.entries = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key, value, valueBytes) {
    const bytes = key.length + valueBytes + ENTRY_OVERHEAD_BYTES;
    this.delete(key);
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.delete(oldest);
    }
  }

  delete(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }
}
