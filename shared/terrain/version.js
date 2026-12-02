// The terrain's version: a hash of everything that decides the ground. Plain
// integer arithmetic, so the server and every browser print the same string.
//
// Four 32-bit lanes of the murmur3 mix, each started from its own seed. It is
// not a cryptographic hash: it tells one terrain from another, which is all
// the engine asks of it (a site refuses to run on ground it was not stored on).

export function hasher() {
  const h = new Int32Array([0x2f6b1a35, 0x7a3c95e1 | 0, 0x1d8e4e27, 0x51ed270b]);
  let length = 0;
  function word(k) {
    k = Math.imul(k, 0xcc9e2d51); k = (k << 15) | (k >>> 17); k = Math.imul(k, 0x1b873593);
    for (let i = 0; i < 4; i++) {
      let v = h[i] ^ (k + Math.imul(i, 0x9e3779b1));
      v = (v << 13) | (v >>> 19);
      h[i] = (Math.imul(v, 5) + 0xe6546b64) | 0;
    }
    length++;
  }
  const f64 = new DataView(new ArrayBuffer(8));
  const api = {
    /** Bytes, read as little-endian words whatever the machine. */
    bytes(u8) {
      const n = u8.byteLength, view = new DataView(u8.buffer, u8.byteOffset, n), whole = n & ~3;
      word(n);
      for (let i = 0; i < whole; i += 4) word(view.getInt32(i, true));
      let tail = 0;
      for (let i = whole; i < n; i++) tail |= u8[i] << (8 * (i - whole));
      if (n > whole) word(tail);
      return api;
    },
    text(s) { return api.bytes(new TextEncoder().encode(String(s))); },
    /** A double, bit for bit. */
    number(v) { f64.setFloat64(0, v, true); word(f64.getInt32(0, true)); word(f64.getInt32(4, true)); return api; },
    int(v) { word(v | 0); return api; },
    hex() {
      let out = '';
      for (let i = 0; i < 4; i++) {
        let v = h[i] ^ length;
        v ^= v >>> 16; v = Math.imul(v, 0x85ebca6b); v ^= v >>> 13; v = Math.imul(v, 0xc2b2ae35); v ^= v >>> 16;
        out += (v >>> 0).toString(16).padStart(8, '0');
      }
      return out;
    },
  };
  return api;
}
