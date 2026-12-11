export const utf8 = new TextEncoder();
export const utf8Dec = new TextDecoder();
export const utf8DecFatal = new TextDecoder('utf-8', { fatal: true });

const HAS_BUFFER = (() => {
  if (typeof Buffer !== 'function' || typeof Buffer.compare !== 'function') return false;
  try {
    // Legacy buffer@4 polyfills throw TypeError when passed plain Uint8Arrays.
    return Buffer.compare(new Uint8Array(0), new Uint8Array(0)) === 0;
  } catch {
    return false;
  }
})();
const HAS_B64URL = HAS_BUFFER && typeof Buffer.isEncoding === 'function' && Buffer.isEncoding('base64url');
const HAS_HEX = HAS_BUFFER && typeof Buffer.isEncoding === 'function' && Buffer.isEncoding('hex');

/** Loads a Node built-in at runtime when running under Node or Electron desktop; undefined on mobile WebView. */
export function nodeBuiltin<T>(name: string): T | undefined {
  const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  if (typeof proc?.getBuiltinModule === 'function') {
    try {
      return proc.getBuiltinModule(name) as T | undefined;
    } catch {
      // fall through
    }
  }
  const req = (globalThis as { require?: (id: string) => unknown }).require;
  if (typeof req === 'function') {
    try {
      return req(name) as T;
    } catch {
      // mobile or sandboxed renderer without nodeIntegration
    }
  }
  return undefined;
}

export function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  let n = 0;
  for (let i = 0; i < parts.length; i++) n += parts[i].length;
  const out = new Uint8Array(n);
  let o = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], o);
    o += parts[i].length;
  }
  return out;
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  if (HAS_BUFFER) return Buffer.compare(a, b) === 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64U_VALID = /^[A-Za-z0-9_-]*$/;

export function toB64(u: Uint8Array): string {
  if (HAS_B64URL) return Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString('base64url');
  let s = '';
  const n = u.length;
  let i = 0;
  for (; i + 2 < n; i += 3) {
    const v = (u[i] << 16) | (u[i + 1] << 8) | u[i + 2];
    s += B64U[(v >> 18) & 63] + B64U[(v >> 12) & 63] + B64U[(v >> 6) & 63] + B64U[v & 63];
  }
  if (i < n) {
    const a = u[i];
    if (i + 1 < n) {
      const b = u[i + 1];
      s += B64U[a >> 2] + B64U[((a & 3) << 4) | (b >> 4)] + B64U[(b & 15) << 2];
    } else {
      s += B64U[a >> 2] + B64U[(a & 3) << 4];
    }
  }
  return s;
}

/** Converts a Node Buffer to a standalone Uint8Array (zero-copy when unpooled, copy when backed by an 8 KB slab). */
export function toU8(b: Uint8Array): Uint8Array {
  return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? new Uint8Array(b.buffer) : new Uint8Array(b);
}

export function fromB64(s: string): Uint8Array {
  if (HAS_B64URL && (s.length & 3) !== 1 && B64U_VALID.test(s)) {
    return toU8(Buffer.from(s, 'base64url'));
  }
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

const HEX: string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

export function toHex(u: Uint8Array): string {
  if (HAS_HEX) return Buffer.from(u.buffer, u.byteOffset, u.byteLength).toString('hex');
  let s = '';
  for (let i = 0; i < u.length; i++) s += HEX[u[i]];
  return s;
}

const RAND_POOL_SIZE = 4096;
let randPool: Uint8Array<ArrayBuffer> | undefined;
let randOff = RAND_POOL_SIZE;

/** Fills `out[offset..offset+len)` with CSPRNG bytes from a 4 KB pool, amortizing syscalls across small nonces/IDs. */
export function fillRandom(out: Uint8Array, offset: number, len: number): void {
  if (len <= 0) return;
  if (len > 256) {
    crypto.getRandomValues(out.subarray(offset, offset + len) as Uint8Array<ArrayBuffer>);
    return;
  }
  if (!randPool || randOff + len > RAND_POOL_SIZE) {
    randPool ??= new Uint8Array(RAND_POOL_SIZE);
    crypto.getRandomValues(randPool);
    randOff = 0;
  }
  out.set(randPool.subarray(randOff, randOff + len), offset);
  // Wipe consumed bytes so generated key material does not linger in the static pool.
  randPool.fill(0, randOff, randOff + len);
  randOff += len;
}

export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  fillRandom(out, 0, n);
  return out;
}

export async function pool<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  const n = items.length;
  if (n === 0) return;
  if (n === 1) return fn(items[0], 0);
  let next = 0;
  const worker = async () => {
    while (next < n) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, n) }, worker));
}
