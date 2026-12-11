import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { build as esbuild } from 'esbuild';
import { equalBytes, fillRandom, fromB64, toB64, toHex } from '../src/core/bytes.ts';
import { deflate, inflate } from '../src/core/compress.ts';
import { chunkId, createKeys, digest, open, seal } from '../src/core/crypto.ts';
import { HistoryError, StorageGoneError } from '../src/core/engine.ts';
import { CLOSED_KEPT } from '../src/core/lines.ts';
import { INLINE_FORMAT, isInlinePack, Repo, seqKey } from '../src/core/repo.ts';
import { LocalState } from '../src/core/state.ts';
import type { ChunkRef, Entry, RemoteStore } from '../src/core/types.ts';
import { NodeFS } from '../src/node/nodefs.ts';
import { storedKind } from '../src/plugin/members.ts';
import { canRepair, describeVerify } from '../src/plugin/restore.ts';
import { MemoryStore } from '../src/stores/memory.ts';
import { S3Store } from '../src/stores/s3.ts';
import { sign } from '../src/stores/sigv4.ts';
import { rng, SimStore } from '../src/testing/netsim.ts';
import { DAY, Device, memberShare } from './helpers.ts';

test('crypto: native and WebCrypto paths are bit-identical and interoperable', async () => {
  const { keys } = await createKeys('correct horse battery staple', 1000);
  const webOnly = { enc: keys.enc, id: keys.id };

  for (const len of [0, 1, 15, 16, 100, 65_536, 100_000]) {
    const data = new Uint8Array(len);
    for (let i = 0; i < len; i += 65_536) crypto.getRandomValues(data.subarray(i, Math.min(len, i + 65_536)));

    // Native -> WebCrypto and WebCrypto -> Native
    const s1 = await seal(keys, data, 'aad-1', 1);
    const o1 = await open(webOnly, s1, 'aad-1');
    assert.deepEqual(o1.plain, data);
    assert.equal(o1.flag, 1);

    const s2 = await seal(webOnly, data, 'aad-2', 0);
    const o2 = await open(keys, s2, 'aad-2');
    assert.deepEqual(o2.plain, data);
    assert.equal(o2.flag, 0);

    // chunkId and digest parity
    assert.equal(await chunkId(keys, data), await chunkId(webOnly, data));
    const webDigest = toB64(new Uint8Array(await crypto.subtle.digest('SHA-256', data), 0, 16));
    assert.equal(await digest(data), webDigest);
  }

  // Truncated ciphertext is rejected cleanly by both paths
  await assert.rejects(open(keys, new Uint8Array(10), 'short'), /authentication/);
  await assert.rejects(open(webOnly, new Uint8Array(10), 'short'), /authentication/);
});

test('compress: deflate/inflate interoperate with Web Streams and enforce max output cap', async () => {
  const sample = new TextEncoder().encode('Obsidian Coffer sync note content.\n'.repeat(4000));
  const compressed = await deflate(sample);
  assert.ok(compressed.length < sample.length / 4);

  // Decompress via Web DecompressionStream
  const ds = new DecompressionStream('deflate-raw');
  const w = ds.writable.getWriter();
  void w.write(compressed as unknown as BufferSource);
  void w.close();
  const webOut = new Uint8Array(await new Response(ds.readable).arrayBuffer());
  assert.deepEqual(webOut, sample);

  // Compress via Web CompressionStream and inflate via compress.ts
  const cs = new CompressionStream('deflate-raw');
  const w2 = cs.writable.getWriter();
  void w2.write(sample as unknown as BufferSource);
  void w2.close();
  const webComp = new Uint8Array(await new Response(cs.readable).arrayBuffer());
  assert.deepEqual(await inflate(webComp, sample.length), sample);

  // Exceeding max throws the expected error, including max === 0
  await assert.rejects(inflate(compressed, 1024), /more than 1024 bytes/);
  await assert.rejects(inflate(compressed, 0), /more than 0 bytes/);
  const emptyDef = await deflate(new Uint8Array(0));
  assert.deepEqual(await inflate(emptyDef, 0), new Uint8Array(0));
  assert.deepEqual(await inflate(compressed, Infinity), sample);
});

test('bytes: base64url, hex, fillRandom guards, and equality round-trip with standalone buffers', () => {
  for (const len of [0, 1, 2, 3, 4, 15, 16, 31, 32, 65]) {
    const u = crypto.getRandomValues(new Uint8Array(len));
    const b = toB64(u);
    const back = fromB64(b);
    assert.equal(back.byteOffset, 0);
    assert.equal(back.byteLength, back.buffer.byteLength);
    assert.ok(equalBytes(u, back));
    assert.equal(toHex(u), Buffer.from(u).toString('hex'));
  }
  const guard = new Uint8Array([1, 2, 3, 4]);
  fillRandom(guard, 0, 0);
  fillRandom(guard, 0, -4);
  assert.deepEqual(guard, new Uint8Array([1, 2, 3, 4]));
  assert.throws(() => fromB64('not valid!'));
  assert.throws(() => fromB64('a'));
});

test('state: incremental remoteChunks and maxRemoteSize stay exact across duplicates, deletes, and replacement', () => {
  const ref = (id: string, pack: string, off = 0, len = 10, size = 10): ChunkRef => ({ id, pack, off, len, size });
  const entry = (size: number, chunks: ChunkRef[]): Entry => ({ size, mtime: 1, chunks });

  const st = new LocalState();
  const cA1 = ref('a', 'p1', 0);
  const cA2 = ref('a', 'p2', 20);
  const cB = ref('b', 'p1', 10);

  st.apply({ seq: 1, device: 'A', time: 1, changes: [{ path: '1.md', entry: entry(100, [cA1, cB]) }, { path: '2.md', entry: entry(500, [cA2]) }] });
  assert.equal(st.maxRemoteSize(), 500);
  assert.equal(st.remoteChunks().get('a'), cA2);
  assert.equal(st.remoteChunks().get('b'), cB);

  // Removing 2.md drops cA2, falls back to cA1, and recomputes maxRemoteSize
  st.apply({ seq: 2, device: 'A', time: 2, changes: [{ path: '2.md', entry: null }] });
  assert.equal(st.maxRemoteSize(), 100);
  assert.equal(st.remoteChunks().get('a'), cA1);
  assert.equal(st.remoteChunks().get('b'), cB);

  // Deleting the max file AND updating a smaller file in the SAME commit must not hide remaining large files
  st.apply({ seq: 3, device: 'A', time: 3, changes: [{ path: 'big1.bin', entry: entry(50_000, [cB]) }, { path: 'big2.bin', entry: entry(40_000, [cB]) }] });
  assert.equal(st.maxRemoteSize(), 50_000);
  st.apply({ seq: 4, device: 'A', time: 4, changes: [{ path: 'big1.bin', entry: null }, { path: 'tiny.md', entry: entry(10, [cA1]) }] });
  assert.equal(st.maxRemoteSize(), 40_000);

  // Shrinking the max file in one commit and adding a small file in the next before querying maxRemoteSize
  st.apply({ seq: 5, device: 'A', time: 5, changes: [{ path: 'big2.bin', entry: entry(5, [cB]) }] });
  st.apply({ seq: 6, device: 'A', time: 6, changes: [{ path: 'tiny2.md', entry: entry(20, [cA1]) }] });
  assert.equal(st.maxRemoteSize(), 100);

  // Removing all files drops maxRemoteSize to 0 and clears remoteChunks
  st.apply({
    seq: 7, device: 'A', time: 7,
    changes: ['1.md', 'tiny.md', 'tiny2.md', 'big2.bin'].map((path) => ({ path, entry: null })),
  });
  assert.equal(st.maxRemoteSize(), 0);
  assert.equal(st.remoteChunks().size, 0);

  // Direct replacement of st.remote invalidates caches automatically
  const replacement = new Map<string, Entry>([['x.md', entry(999, [cB])]]);
  st.remote = replacement;
  assert.equal(st.maxRemoteSize(), 999);
  assert.equal(st.remoteChunks().get('b'), cB);
});

test('nodefs: rename succeeds even when a previously cached target directory was deleted externally', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coffer-nodefs-move-'));
  try {
    const fs = new NodeFS(dir);
    await fs.write('archive/old.md', new TextEncoder().encode('old'));
    await fs.write('src/note.md', new TextEncoder().encode('moved'));
    // Simulate external deletion of the cached target folder
    rmSync(join(dir, 'archive'), { recursive: true, force: true });
    const stat = await fs.rename('src/note.md', 'archive/new.md');
    assert.equal(stat.size, 5);
    assert.equal(new TextDecoder().decode(await fs.read('archive/new.md')), 'moved');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sigv4: cached signing keys respect day, region, and secret changes', async () => {
  const base = {
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    query: {},
    headers: { range: 'bytes=0-9' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    region: 'us-east-1',
    accessKey: 'AKIAIOSFODNN7EXAMPLE',
    secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    date: new Date('2013-05-24T00:00:00Z'),
  };
  const h1 = await sign(base);
  const h2 = await sign(base);
  assert.equal(h1.authorization, h2.authorization);
  const hNextDay = await sign({ ...base, date: new Date('2013-05-25T00:00:00Z') });
  assert.notEqual(h1.authorization, hNextDay.authorization);
  const hOtherRegion = await sign({ ...base, region: 'eu-west-1' });
  assert.notEqual(h1.authorization, hOtherRegion.authorization);
  const hOtherSecret = await sign({ ...base, secretKey: 'different-secret' });
  assert.notEqual(h1.authorization, hOtherSecret.authorization);
});

test('storedKind distinguishes format 1/3/4 vaults from format 2 member shares', () => {
  assert.equal(storedKind(null), 'empty');
  assert.equal(storedKind({ format: 1 }), 'passphrase');
  assert.equal(storedKind({ format: 2 }), 'members');
  assert.equal(storedKind({ format: 3 }), 'passphrase');
  assert.equal(storedKind({ format: 4 }), 'passphrase');
});

test('inline commits: 1-RTT push/pull, cold-cache history read, contention retry, and branch merge + deleteLine safety', async () => {
  const clock = { now: 1_800_000_000_000 };
  const mem = new MemoryStore(() => clock.now);
  const net = new SimStore(mem);
  const a = new Device('A', net, clock);
  const b = new Device('B', net, clock);

  a.fs.put('note.md', 'version 1\n');
  await a.sync();
  assert.equal((await Repo.header(mem))!.format, INLINE_FORMAT);
  assert.equal([...mem.objects.keys()].filter((k) => k.startsWith('pack/')).length, 0, 'small commit wrote zero packs');
  await b.sync();
  assert.equal(b.fs.text('note.md'), 'version 1\n');

  // 1-note edit: 1 PUT, 1 tiny 13-byte head check GET, 0 pack PUTs; peer pulls in 2 parallel log GETs (0 pack GETs)
  a.fs.put('note.md', 'version 2\n');
  net.reset();
  await a.sync();
  assert.equal(net.stats.put, 1);
  assert.equal(net.stats.get, 1);
  assert.ok(net.stats.down <= 13, `expected <=13 B head prefix check, got ${net.stats.down}`);
  net.reset();
  await b.sync();
  assert.equal(net.stats.get, 2);
  assert.equal(b.fs.text('note.md'), 'version 2\n');

  // Cold-cache historical read + verify({ deep: true }) + repair()
  b.restart();
  const versions = await b.engine.history('note.md');
  assert.equal(versions.length, 2);
  assert.equal(new TextDecoder().decode(await b.engine.readVersion(versions[1].entry!)), 'version 1\n');
  assert.deepEqual((await b.engine.verify({ deep: true })).problems, []);
  assert.equal((await b.engine.repair()).repaired.length, 0);

  // Two-device contention with inline commits: zero orphan packs, both notes converge
  a.fs.put('fromA.md', 'alpha\n');
  b.fs.put('fromB.md', 'beta\n');
  await a.sync();
  await b.sync();
  await a.sync();
  assert.deepEqual(a.snapshot(), b.snapshot());
  assert.equal([...mem.objects.keys()].filter((k) => k.startsWith('pack/')).length, 0);
  assert.deepEqual((await a.engine.verify({ deep: true })).problems, []);

  // Branches MUST NOT inline chunks so deleteLine() after merge never destroys live data on main
  const branch = await a.engine.startBranch('feature');
  a.fs.put('branch-note.md', 'from branch\n');
  await a.sync();
  const branchEntry = (await a.engine.view()).st.remote.get('branch-note.md')!;
  assert.equal(isInlinePack(branchEntry.chunks[0].pack), false, 'branch commits must use shared pack/, never @line/');
  await a.engine.switchLine();
  const draft = await a.engine.mergePlan(branch);
  await a.engine.mergeApply(draft);
  await a.engine.closeBranch(branch);
  clock.now += CLOSED_KEPT + DAY;
  await a.engine.gc();
  assert.equal([...mem.objects.keys()].filter((k) => k.startsWith(`line/${branch.id}/`)).length, 0, 'closed branch removed');
  assert.equal(a.fs.text('branch-note.md'), 'from branch\n');
  assert.deepEqual((await a.engine.verify({ deep: true })).problems, []);
});

test('13-byte head prefix check catches deletion, truncation, replacement, respects member shares, and handles S3 416', async () => {
  const s3 = new S3Store(
    { endpoint: 'https://s3.example.test', region: 'us-east-1', bucket: 'b', prefix: '', pathStyle: false, accessKey: 'k', secretKey: 's' },
    async () => ({ status: 416, body: new Uint8Array(0) }),
  );
  const r416 = await s3.get('log/000000000001', { start: 0, end: 13 });
  assert.deepEqual(r416, new Uint8Array(0));

  const clock = { now: 1_800_000_000_000 };
  const mem = new MemoryStore(() => clock.now);
  const a = new Device('A', mem, clock);
  a.fs.put('n.md', 'v1\n');
  await a.sync();
  mem.objects.set(seqKey('log', 1), { data: new Uint8Array([1, 2, 3, 4]), modified: clock.now });
  a.fs.put('n.md', 'v2\n');
  await assert.rejects(a.sync(), /log|corrupted|tampered|authentication|Commit/i);
  assert.equal(mem.objects.has(seqKey('log', 2)), false, 'commit 2 was retracted');

  const mem2 = new MemoryStore(() => clock.now);
  const a2 = new Device('A', mem2, clock);
  a2.fs.put('n.md', 'v1\n');
  await a2.sync();
  mem2.objects.clear();
  a2.fs.put('n.md', 'v2\n');
  await assert.rejects(a2.sync(), StorageGoneError);
  assert.equal(mem2.objects.size, 0);

  const ms = await memberShare();
  ms.owner.fs.put('doc.md', 'v1\n');
  await ms.owner.sync();
  const lastSeq = (await ms.owner.engine.view()).st.lastSeq;
  const kLast = seqKey('log', lastSeq);
  const orig = ms.mem.objects.get(kLast)!.data.slice();
  orig[orig.length - 1] ^= 0xff;
  ms.mem.objects.set(kLast, { data: orig, modified: ms.clock.now });
  ms.owner.fs.put('doc.md', 'v2\n');
  await assert.rejects(ms.owner.sync(), (e) => e instanceof HistoryError || /cannot be opened|tampered|forked/.test(String(e)));
  assert.equal(ms.mem.objects.has(seqKey('log', lastSeq + 1)), false, 'member commit retracted');
});

test('dual-stream large-blob packing frees 100% of deleted large binary packs and mature-vault cold start skips seq 1 listing', async () => {
  const clock = { now: 1_800_000_000_000 };
  const mem = new MemoryStore(() => clock.now);
  const a = new Device('A', mem, clock, {
    chunk: { min: 64 << 10, avg: 256 << 10, max: 1 << 20 },
    packTargetBytes: 4 << 20,
    packMaxBlobBytes: 4 << 20,
    snapshotEvery: 5,
    retentionDays: 7,
  });
  const rand = rng(7);
  const big = Uint8Array.from({ length: 6 << 20 }, () => (rand() * 256) | 0);
  a.fs.put('small.md', 'keep me\n');
  a.fs.put('video.bin', big);
  await a.sync();
  const packsBefore = [...mem.objects.keys()].filter((k) => k.startsWith('pack/'));
  assert.ok(packsBefore.length <= 4, `expected <=4 packed objects for 6 MB binary, got ${packsBefore.length}`);

  a.fs.files.delete('video.bin');
  await a.sync();
  for (let i = 0; i < 6; i++) {
    clock.now += DAY;
    a.fs.put('small.md', `keep rev ${i}\n`);
    await a.sync();
  }
  clock.now += 10 * DAY;
  const gc = await a.engine.gc();
  assert.ok(gc.packsDeleted >= 1 && gc.bytesFreed >= 5_500_000, JSON.stringify(gc));
  assert.equal([...mem.objects.keys()].filter((k) => k.startsWith('pack/')).length, 0);

  const listStarts: string[] = [];
  const spy: RemoteStore = {
    get: (k, r) => mem.get(k, r),
    put: (k, d, o) => mem.put(k, d, o),
    delete: (k) => mem.delete(k),
    list: (prefix, startAfter) => {
      if (prefix === 'log/') listStarts.push(startAfter ?? '');
      return mem.list(prefix, startAfter);
    },
  };
  const b = new Device('B', spy, clock, a.config);
  await b.sync();
  assert.equal(b.fs.text('small.md'), 'keep rev 5\n');
  assert.ok(listStarts.every((s) => s > seqKey('log', 0)), `expected log/ list after snapshot, got ${JSON.stringify(listStarts)}`);
});

test('lazy boot bundle loads cleanly, captures early metadataCache resolved, and guards onunload race', async () => {
  const built = await esbuild({
    entryPoints: [join(process.cwd(), 'src/plugin/boot.ts')],
    bundle: true,
    write: false,
    format: 'cjs',
    target: 'es2022',
    platform: 'browser',
    external: ['obsidian'],
    minify: true,
  });
  const src = built.outputFiles[0].text;
  let resolvedCb: (() => void) | undefined;
  let offrefCount = 0;
  const children: unknown[] = [];
  class MockPlugin {
    app: unknown;
    manifest: unknown;
    constructor(app: unknown, manifest: unknown) {
      this.app = app;
      this.manifest = manifest;
    }
    registerEvent() {}
    register() {}
    addChild(c: { onload?: () => void }) {
      children.push(c);
      c.onload?.();
    }
    addSettingTab() {}
    addStatusBarItem() { return { addClass() {}, onClickEvent() {}, setText() {}, setAttribute() {} }; }
    addRibbonIcon() { return { setAttribute() {} }; }
    registerView() {}
    registerObsidianProtocolHandler() {}
    addCommand() {}
    async loadData(): Promise<unknown> { return {}; }
    async saveData() {}
  }
  const obs = new Proxy(
    { Plugin: MockPlugin, Platform: { isMobile: false }, debounce: (f: () => void) => f, setIcon: () => {}, requestUrl: async () => ({}) },
    { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : class {}) },
  );
  const fn = new vm.Script(`(function(exports,require,module){${src}\n})`, { filename: 'dist/main.js' }).runInThisContext();
  const mod = { exports: {} as { default?: typeof MockPlugin } };
  fn(mod.exports, (id: string) => (id === 'obsidian' ? obs : {}), mod);
  const Boot = mod.exports.default!;
  assert.equal(typeof Boot, 'function');

  const app1 = {
    metadataCache: {
      on: (_ev: string, cb: () => void) => ((resolvedCb = cb), {}),
      offref: () => offrefCount++,
    },
    workspace: { layoutReady: false, onLayoutReady: () => {}, on: () => ({}) },
    vault: { on: () => ({}), getName: () => 'V', configDir: '.obsidian', getFiles: () => [] },
    secretStorage: { getSecret: () => null, setSecret: () => {} },
  };
  const p1 = new Boot(app1, { id: 'coffer', version: '0.12.0' });
  const loadPromise = (p1 as unknown as { onload: () => Promise<void> }).onload();
  resolvedCb?.();
  (p1 as unknown as { onunload: () => void }).onunload();
  await loadPromise;
  assert.equal(children.length, 0, 'unloaded boot must not mount child runtime');
  assert.equal(offrefCount, 1);

  // Full load awaits impl.onload() (including async loadData()) before resolving, and aborting mid-loadData registers nothing.
  let resolveData!: (v: unknown) => void;
  let commands = 0;
  let views = 0;
  class SlowMockPlugin extends MockPlugin {
    override async loadData() {
      return new Promise((r) => (resolveData = r));
    }
    override addCommand() { commands++; }
    override registerView() { views++; }
  }
  const obsSlow = new Proxy(
    { Plugin: SlowMockPlugin, Platform: { isMobile: false }, debounce: (f: () => void) => f, setIcon: () => {}, requestUrl: async () => ({}) },
    { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : class {}) },
  );
  const modSlow = { exports: {} as { default?: typeof SlowMockPlugin } };
  fn(modSlow.exports, (id: string) => (id === 'obsidian' ? obsSlow : {}), modSlow);
  const BootSlow = modSlow.exports.default!;

  // Case A: unload while loadData() is pending -> zero commands/views registered
  const p2 = new BootSlow(app1, { id: 'coffer', version: '0.12.0' });
  const lp2 = (p2 as unknown as { onload: () => Promise<void> }).onload();
  await new Promise((r) => setTimeout(r, 10));
  (p2 as unknown as { onunload: () => void }).onunload();
  resolveData({});
  await lp2;
  assert.equal(commands, 0, 'early unload during loadData must register 0 commands');
  assert.equal(views, 0, 'early unload during loadData must register 0 views');

  // Case B: normal load -> commands and views are registered BEFORE Boot.onload() resolves
  const p3 = new BootSlow(app1, { id: 'coffer', version: '0.12.0' });
  const lp3 = (p3 as unknown as { onload: () => Promise<void> }).onload();
  await new Promise((r) => setTimeout(r, 10));
  resolveData({ deviceName: 'test-dev' });
  await lp3;
  assert.ok(commands >= 10, `expected commands registered before onload resolves, got ${commands}`);
  assert.ok(views >= 1, `expected views registered before onload resolves, got ${views}`);
});

test('review regressions: cold put retraction, fresh inline verify/repair/gc, and isolated corrupt inline pull', async () => {
  // 1. Cold-start (empty headPrefixes) put() onto corrupted log/1 must throw HistoryError and retract log/2.
  {
    const mem = new MemoryStore();
    const clock = { now: 1_700_000_000_000 };
    const a = new Device('A', mem, clock);
    a.fs.put('n.md', 'v1\n');
    await a.sync();
    // Restart A so headPrefixes is empty (forces non-fastPrefix branch in put()).
    a.restart();
    // Corrupt log/1 to invalid ciphertext (not missing, triggers GCM auth failure if decoded).
    mem.objects.set(seqKey('log', 1), { data: new Uint8Array([1, 2, 3, 4]), modified: clock.now });
    a.fs.put('n.md', 'v2\n');
    await assert.rejects(() => a.sync(), HistoryError);
    assert.equal(mem.objects.has(seqKey('log', 2)), false, 'cold put() must retract commit 2 on corrupted log/1');
  }

  // 2. Same-session verify, repair, and gc detect deleted or corrupted inline @log/1 even when inlineCache is warm.
  {
    const mem = new MemoryStore();
    const clock = { now: 1_700_000_000_000 };
    const a = new Device('A', mem, clock, { snapshotEvery: 2 });
    a.fs.put('alpha.md', 'alpha body\n');
    await a.sync(); // commit 1 (inline @log/1, cached in RAM)
    a.fs.put('beta.md', 'beta body\n');
    await a.sync(); // commit 2 + snap/2

    // Delete log/1 while A's session still has @log/1 in inlineCache & inlineSizes!
    mem.objects.delete(seqKey('log', 1));

    // verify() & UI helpers must see missing data as repairable & classified as stored file data.
    const report = await a.engine.verify({ deep: true });
    assert.equal(canRepair(report), true, 'canRepair must be true for missing inline @log pack');
    const desc = describeVerify(report);
    assert.ok(desc.findings.some((f) => f.title === 'Stored file data is missing or damaged' && f.files.includes('alpha.md')));

    // gc() must report alpha.md in missing even though @log/1 is inline and snap/2 covers commit 1.
    const gcRes = await a.engine.gc();
    assert.deepEqual(gcRes.missing, ['alpha.md']);

    // repair() in the SAME session must detect damage (bypassing stale cache) and relocate alpha.md to a fresh pack/.
    const rep = await a.engine.repair();
    assert.deepEqual(rep.repaired, ['alpha.md']);
    assert.equal(rep.unrepaired.length, 0);

    // Fresh device B can now sync both alpha.md (repaired) and beta.md.
    const b = new Device('B', mem, clock, a.config);
    await b.sync();
    assert.equal(b.fs.text('alpha.md'), 'alpha body\n');
    assert.equal(b.fs.text('beta.md'), 'beta body\n');
  }

  // 3. Corrupted @log/1 during pull() isolates failure to alpha.md while healthy beta.md still downloads.
  {
    const mem = new MemoryStore();
    const clock = { now: 1_700_000_000_000 };
    const a = new Device('A', mem, clock, { snapshotEvery: 2 });
    a.fs.put('alpha.md', 'alpha body\n');
    await a.sync(); // commit 1 (@log/1)
    a.fs.put('beta.md', 'beta body\n');
    await a.sync(); // commit 2 (@log/2) + snap/2

    // Corrupt log/1 bytes while snap/2 remains intact.
    const orig = mem.objects.get(seqKey('log', 1))!.data;
    const flipped = new Uint8Array(orig);
    flipped[flipped.length - 1] ^= 0xff;
    mem.objects.set(seqKey('log', 1), { data: flipped, modified: clock.now });

    // B cold-syncs from snap/2: alpha.md's @log/1 is corrupt, beta.md's @log/2 is healthy.
    const b = new Device('B', mem, clock, a.config);
    const res = await b.sync();
    assert.equal(b.fs.text('beta.md'), 'beta body\n', 'healthy inline file must still pull when another inline commit is corrupt');
    assert.ok(res.errors.some((e) => e.path === 'alpha.md'), `expected alpha.md error, got ${JSON.stringify(res.errors)}`);

    // Same-session repair on A must also catch corrupted @log/1 and repair alpha.md.
    const rep = await a.engine.repair();
    assert.deepEqual(rep.repaired, ['alpha.md']);
  }
});
