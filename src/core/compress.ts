import { concat, nodeBuiltin } from './bytes.ts';
import { ext } from './paths.ts';

interface NodeZlib {
  deflateRawSync(buf: Uint8Array, opts?: { level?: number }): Uint8Array;
  deflateRaw(buf: Uint8Array, opts: { level?: number }, cb: (err: Error | null, res: Uint8Array) => void): void;
  inflateRawSync(buf: Uint8Array, opts?: { maxOutputLength?: number }): Uint8Array;
  inflateRaw(buf: Uint8Array, opts: { maxOutputLength?: number }, cb: (err: Error | null, res: Uint8Array) => void): void;
}

const zlib = nodeBuiltin<NodeZlib>('node:zlib');
/** Below this size, synchronous zlib runs in ~30 µs with no thread-pool or Web Streams overhead; larger inputs stay async. */
const SYNC_CAP = 128 << 10;
/** Level 4 gives ~39.4% vs 38.4% at level 6 on Markdown notes at less than half the CPU. */
const DEFLATE_LEVEL = 4;

/** Zero-copy Uint8Array view over a Node Buffer (outputs are consumed immediately by seal/place/decode, never retained long-term). */
const viewU8 = (b: Uint8Array) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
const isLimitErr = (e: unknown) => (e as { code?: string } | null)?.code === 'ERR_BUFFER_TOO_LARGE';

// Fed and drained directly: wrapping the data in a Blob and a Response costs more than compressing a small note.
async function pipe(data: Uint8Array, stream: CompressionStream | DecompressionStream, max = Infinity): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  // A failure shows up on the reading side too; these only keep it from also being reported as unhandled.
  writer.write(data as unknown as BufferSource).catch(() => {});
  writer.close().catch(() => {});
  const reader = stream.readable.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`Compressed data unpacks to more than ${max} bytes`);
    }
    parts.push(value);
  }
  return parts.length ? concat(parts) : new Uint8Array(0);
}

export function deflate(data: Uint8Array): Promise<Uint8Array> {
  if (zlib) {
    if (data.length <= SYNC_CAP) {
      try {
        return Promise.resolve(viewU8(zlib.deflateRawSync(data, { level: DEFLATE_LEVEL })));
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return new Promise((resolve, reject) => {
      zlib.deflateRaw(data, { level: DEFLATE_LEVEL }, (err, res) => (err ? reject(err) : resolve(viewU8(res))));
    });
  }
  return pipe(data, new CompressionStream('deflate-raw'));
}

/**
 * Throws once the output passes `max` bytes, without unpacking the rest: a few hundred kilobytes can unpack to
 * gigabytes, and whoever holds a member share's key can store such a thing.
 */
export function inflate(data: Uint8Array, max: number): Promise<Uint8Array> {
  if (zlib) {
    const opts = Number.isFinite(max) ? { maxOutputLength: Math.max(1, Math.min(Math.floor(max), Number.MAX_SAFE_INTEGER)) } : {};
    if (data.length <= SYNC_CAP) {
      try {
        const out = viewU8(zlib.inflateRawSync(data, opts));
        if (out.length > max) throw new Error(`Compressed data unpacks to more than ${max} bytes`);
        return Promise.resolve(out);
      } catch (e) {
        return Promise.reject(isLimitErr(e) ? new Error(`Compressed data unpacks to more than ${max} bytes`) : e);
      }
    }
    return new Promise((resolve, reject) => {
      zlib.inflateRaw(data, opts, (err, res) => {
        if (err) reject(isLimitErr(err) ? new Error(`Compressed data unpacks to more than ${max} bytes`) : err);
        else if (res.length > max) reject(new Error(`Compressed data unpacks to more than ${max} bytes`));
        else resolve(viewU8(res));
      });
    });
  }
  return pipe(data, new DecompressionStream('deflate-raw'), max);
}

const INCOMPRESSIBLE = new Set(
  'jpg jpeg png gif webp avif heic pdf zip gz 7z rar mp3 m4a ogg flac mp4 mov mkv webm docx xlsx pptx epub'.split(' '),
);

export function worthCompressing(path: string, size: number): boolean {
  if (size < 256) return false;
  return !INCOMPRESSIBLE.has(ext(path));
}
