import { nodeBuiltin, toHex, utf8 } from '../core/bytes.ts';

interface NodeCryptoSig {
  createHash(alg: string): { update(data: Uint8Array): { digest(enc: 'hex'): string } };
  createHmac(alg: string, key: Uint8Array | unknown): {
    update(data: string | Uint8Array): { digest(): Buffer; digest(enc: 'hex'): string };
  };
  createSecretKey(key: Uint8Array): unknown;
}

const nodeCrypto = nodeBuiltin<NodeCryptoSig>('node:crypto');
const bs = (u: Uint8Array) => u as unknown as BufferSource;

async function hmacWeb(key: Uint8Array, msg: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', bs(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, bs(utf8.encode(msg))));
}

/** Daily SigV4 signing keys cached per (day, region, secretKey): avoids 4 HMAC derivations on every S3 request. */
const signingKeyCache = new Map<string, { raw?: unknown; web?: Promise<CryptoKey> }>();

function getNodeSigningKey(secretKey: string, day: string, region: string): unknown {
  const cacheKey = `${day}\0${region}\0${secretKey}`;
  let entry = signingKeyCache.get(cacheKey);
  if (entry?.raw) return entry.raw;
  if (signingKeyCache.size >= 16) signingKeyCache.clear();
  const nc = nodeCrypto!;
  let k: Uint8Array = nc.createHmac('sha256', utf8.encode(`AWS4${secretKey}`)).update(day).digest();
  k = nc.createHmac('sha256', k).update(region).digest();
  k = nc.createHmac('sha256', k).update('s3').digest();
  k = nc.createHmac('sha256', k).update('aws4_request').digest();
  const raw = nc.createSecretKey(k);
  signingKeyCache.set(cacheKey, { ...entry, raw });
  return raw;
}

function getWebSigningKey(secretKey: string, day: string, region: string): Promise<CryptoKey> {
  const cacheKey = `${day}\0${region}\0${secretKey}`;
  const entry = signingKeyCache.get(cacheKey);
  if (entry?.web) return entry.web;
  if (signingKeyCache.size >= 16) signingKeyCache.clear();
  const web = (async () => {
    let key = await hmacWeb(utf8.encode(`AWS4${secretKey}`), day);
    for (const part of [region, 's3', 'aws4_request']) key = await hmacWeb(key, part);
    return crypto.subtle.importKey('raw', bs(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  })().catch((e) => {
    if (signingKeyCache.get(cacheKey)?.web === web) signingKeyCache.delete(cacheKey);
    throw e;
  });
  signingKeyCache.set(cacheKey, { ...entry, web });
  return web;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  if (nodeCrypto) return nodeCrypto.createHash('sha256').update(data).digest('hex');
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bs(data))));
}

export const uriEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
  method: string;
  host: string;
  /** Already URI-encoded, starting with `/`. */
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  accessKey: string;
  secretKey: string;
  date: Date;
}

/** AWS Signature Version 4 for S3. Returns the headers to send (without `host`, which the HTTP client sets). */
export async function sign(i: SignInput): Promise<Record<string, string>> {
  const amzDate = i.date.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = { ...i.headers, 'x-amz-content-sha256': i.payloadHash, 'x-amz-date': amzDate };
  const signed: Record<string, string> = { host: i.host };
  for (const [k, v] of Object.entries(headers)) signed[k.toLowerCase()] = v.trim();
  const names = Object.keys(signed).sort();
  const query = Object.keys(i.query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(i.query[k])}`)
    .join('&');
  const canonical = [
    i.method,
    i.path,
    query,
    ...names.map((n) => `${n}:${signed[n]}`),
    '',
    names.join(';'),
    i.payloadHash,
  ].join('\n');
  const scope = `${day}/${i.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(utf8.encode(canonical))].join('\n');
  let signature: string;
  if (nodeCrypto) {
    const key = getNodeSigningKey(i.secretKey, day, i.region);
    signature = nodeCrypto.createHmac('sha256', key).update(toSign).digest('hex');
  } else {
    const key = await getWebSigningKey(i.secretKey, day, i.region);
    signature = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, bs(utf8.encode(toSign)))));
  }
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${i.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return headers;
}
