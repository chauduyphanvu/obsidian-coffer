import type { ChunkParams } from './types.ts';

// Fixed table: every device must cut the same content at the same places.
// Stored as Int32Array so V8 keeps `((h << 1) + gear[b]) | 0` in 32-bit int registers without Uint32 HeapNumber deopts;
// two's-complement addition modulo 2^32 is bit-identical to Uint32Array.
const GEAR = (() => {
  const t = new Int32Array(256);
  let s = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    s = (s + 0x6d2b79f5) | 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    t[i] = (x ^ (x >>> 14)) | 0;
  }
  return t;
})();

/**
 * Content-defined chunking (FastCDC-style): returns the end offset of each chunk.
 * An insertion in a large file shifts only the chunks around it, so the rest are not re-uploaded.
 */
export function cutPoints(data: Uint8Array, p: ChunkParams): number[] {
  const n = data.length;
  if (n <= p.min) return n ? [n] : [];
  // Normalize Buffer/subclasses to a monomorphic Uint8Array view so the hot loop stays monomorphic in V8.
  const bytes = data.constructor === Uint8Array ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const cuts: number[] = [];
  const bits = Math.round(Math.log2(p.avg));
  // The top bits of the rolling hash depend on the last 32 bytes. Harder test before `avg`, easier after.
  const hardMask = (-1 << (32 - (bits + 1))) | 0;
  const easyMask = (-1 << (32 - (bits - 1))) | 0;
  const gear = GEAR;
  const min = p.min;
  const avg = p.avg;
  const max = p.max;
  let start = 0;
  while (n - start > min) {
    const normal = start + avg < n ? start + avg : n;
    const end = start + max < n ? start + max : n;
    let cut = end;
    let h = 0;
    let i = start + min;
    for (; i < normal; i++) {
      h = ((h << 1) + gear[bytes[i]]) | 0;
      if ((h & hardMask) === 0) break;
    }
    if (i === normal) {
      for (; i < end; i++) {
        h = ((h << 1) + gear[bytes[i]]) | 0;
        if ((h & easyMask) === 0) break;
      }
    }
    if (i < end) cut = i + 1;
    cuts.push(cut);
    start = cut;
  }
  if (start < n) cuts.push(n);
  return cuts;
}
