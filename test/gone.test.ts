import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HistoryError, StorageGoneError } from '../src/core/engine.ts';
import { Repo } from '../src/core/repo.ts';
import { LocalState } from '../src/core/state.ts';
import type { RemoteStore } from '../src/core/types.ts';
import { MemoryStore } from '../src/stores/memory.ts';
import { rng, SimStore } from '../src/testing/netsim.ts';
import { Device } from './helpers.ts';

const HOUR = 3_600_000;

function setup(names = ['A', 'B'], config = {}) {
  const clock = { now: 1_800_000_000_000 };
  const mem = new MemoryStore(() => clock.now);
  const net = new SimStore(mem);
  const devices = names.map((n) => new Device(n, net, clock, config));
  return { clock, mem, net, devices };
}

const random = (n: number, seed: number) => {
  const r = rng(seed);
  return Uint8Array.from({ length: n }, () => (r() * 256) | 0);
};

const failure = (p: Promise<unknown>) =>
  p.then(
    () => assert.fail('expected the sync to fail'),
    (e: Error) => e,
  );

/** What saying yes to a new vault comes to: nothing that was synced is remembered. */
function forget(d: Device): void {
  d.state.data = null;
  d.restart();
}

const texts = (d: Device) => [...d.fs.files.values()].map((f) => new TextDecoder().decode(f.data));

test('a device that synced a vault and finds none in storage when it starts makes none: it stops, and nothing is written in storage, in its files or in its state', async () => {
  const { devices: [a], mem, net } = setup(['A']);
  a.fs.put('n.md', '1\n');
  await a.sync();
  mem.objects.clear();
  a.fs.put('n.md', '2\n');
  const state = a.state.data;
  const files = a.snapshot();
  net.reset();
  for (let i = 0; i < 3; i++) {
    a.restart();
    assert.ok((await failure(a.sync())) instanceof StorageGoneError);
    assert.ok((await failure(a.sync(true))) instanceof StorageGoneError, 'told to go ahead with deletions');
  }
  assert.equal(net.stats.put + net.stats.delete, 0);
  assert.equal(mem.objects.size, 0);
  assert.equal(a.state.data, state);
  assert.deepEqual(a.snapshot(), files);
});

test('an ordinary start asks storage for nothing more than its key file and the two commits a sync looks at', async () => {
  const { devices: [a], net } = setup(['A']);
  a.fs.put('n.md', '1\n');
  await a.sync();
  net.reset();
  await a.sync();
  const running = { ...net.stats };
  a.restart();
  net.reset();
  await a.sync();
  assert.deepEqual([net.stats.get - running.get, net.stats.list, net.stats.put], [2, 0, 0], 'the key file, and the newest commit as after every start');
});

test('a device whose state names no vault makes one, also when the first try failed and it was restarted', async () => {
  const mem = new MemoryStore();
  let down = true;
  const store: RemoteStore = {
    get: (k, r) => mem.get(k, r),
    list: (p, s) => mem.list(p, s),
    delete: (k) => mem.delete(k),
    put: (k, d, o) => (down && !k.startsWith('vault.json') ? Promise.reject(new Error('the network is down')) : mem.put(k, d, o)),
  };
  const a = new Device('A', store, { now: 1_800_000_000_000 });
  a.fs.put('n.md', '1\n');
  await assert.rejects(a.sync(), /network is down/);
  down = false;
  a.restart();
  assert.equal((await a.sync()).pushed, 1);

  // Failing before anything reached storage, and tried again.
  mem.objects.clear();
  forget(a);
  const get = mem.get.bind(mem);
  mem.get = () => Promise.reject(new Error('the network is down'));
  await assert.rejects(a.sync(), /network is down/);
  mem.get = get;
  a.restart();
  assert.equal((await a.sync()).pushed, 1);
});

test('what a sync uploaded before it found storage emptied is taken back with its commit, so that a vault can be started there again', async () => {
  const { devices: [a], mem } = setup(['A']);
  a.fs.put('n.md', '1\n');
  await a.sync();
  mem.objects.clear();
  a.fs.put('photo.jpg', random(200_000, 1));
  assert.ok((await failure(a.sync())) instanceof StorageGoneError);
  assert.deepEqual([...mem.objects.keys()], []);
  a.restart();
  assert.ok((await failure(a.sync())) instanceof StorageGoneError, 'the same after a restart, not storage with a damaged vault');
  forget(a);
  assert.equal((await a.sync()).pushed, 2);
});

for (const running of [false, true]) {
  test(`starting again from one device's files loses nothing on another, which ${running ? 'ran all along' : 'is started later'}: nothing there is deleted, and a file that differs is kept both ways`, async () => {
    const { devices: [a, b], mem, clock } = setup(['A', 'B'], { deferAboveMB: 1 });
    a.fs.put('same.md', 'same\n');
    a.fs.put('differs.md', 'line\n');
    a.fs.put('deleted on A.md', 'kept by B\n');
    a.fs.put('deleted on B.md', 'kept by A\n');
    a.fs.put('.obsidian/app.json', '{"a":1,"b":1}');
    a.fs.put('big.bin', random(2 << 20, 2));
    await a.sync();
    b.fs.put('only in storage.bin', random(1 << 21, 3));
    await b.sync();
    assert.deepEqual((await b.sync()).deferred, ['big.bin'], 'left in storage by B');
    assert.deepEqual((await a.sync()).deferred, ['only in storage.bin'], 'left in storage by A');
    for (let i = 0; i < 6; i++) {
      a.fs.put('same.md', `same ${i}\n`);
      await a.sync();
    }
    await b.sync();

    mem.objects.clear();
    a.fs.put('differs.md', 'line of A\n');
    a.fs.put('new on A.md', 'A\n');
    a.fs.put('.obsidian/app.json', '{"a":2,"b":1}');
    a.fs.files.delete('deleted on A.md');
    b.fs.put('differs.md', 'line of B\n');
    b.fs.put('new on B.md', 'B\n');
    b.fs.put('.obsidian/app.json', '{"a":1,"b":2}');
    b.fs.files.delete('deleted on B.md');
    const before = b.snapshot();

    assert.ok((await failure(a.sync())) instanceof StorageGoneError);
    forget(a);
    await a.sync();
    if (!running) b.restart();
    clock.now += HOUR;
    const r = await b.sync();
    assert.equal(r.deletedLocal + r.deletedRemote, 0);
    assert.deepEqual(r.deferred, ['big.bin'], 'still left in storage, from where A sent it again');
    for (const [path, data] of Object.entries(before)) {
      if (path === 'differs.md' || path === '.obsidian/app.json') continue;
      assert.equal(b.snapshot()[path], data, path);
    }
    for (const t of ['line of A\n', 'line of B\n']) assert.ok(texts(b).includes(t), t);
    assert.equal(b.fs.text('deleted on B.md'), 'kept by A\n');
    assert.equal(b.fs.text('new on A.md'), 'A\n');

    const back = await a.sync();
    assert.equal(back.deletedLocal, 0);
    assert.deepEqual(back.deferred, ['only in storage.bin'], 'back in storage, from B');
    assert.equal(a.fs.text('deleted on A.md'), 'kept by B\n');
    for (const t of ['line of A\n', 'line of B\n']) assert.ok(texts(a).includes(t), t);
    assert.equal((await b.engine.sync({ fetch: ['big.bin'] })).pulled, 1);
    assert.equal((await a.engine.sync({ fetch: ['only in storage.bin'] })).pulled, 1);
    for (const d of [b, a, b]) await d.sync();
    assert.deepEqual(a.snapshot(), b.snapshot());
    assert.equal((await a.sync()).commits + (await b.sync()).commits, 0, 'settled');
  });
}

test('a running device that has nothing to send finds the vault another device started again, before and after that vault has as many commits as the old one', async () => {
  for (const commits of [1, 12]) {
    const { devices: [a, b], mem, clock } = setup();
    for (let i = 0; i < 5; i++) {
      a.fs.put('n.md', `${i}\n`);
      await a.sync();
    }
    await b.sync();
    b.fs.put('only B.md', 'B\n');
    await b.sync();
    mem.objects.clear();
    forget(a);
    for (let i = 0; i < commits; i++) {
      a.fs.put('n.md', `again ${i}\n`);
      await a.sync();
    }
    clock.now += HOUR;
    const r = await b.sync();
    assert.equal(r.deletedLocal, 0, `${commits} commits`);
    assert.equal(b.fs.text('only B.md'), 'B\n');
    assert.ok(texts(b).includes(`again ${commits - 1}\n`));
  }
});

test('a running device that found storage gone takes up the vault another device started there, and the same vault when it is put back', async () => {
  const { devices: [a, b], mem, clock } = setup();
  a.fs.put('n.md', '1\n');
  await a.sync();
  await b.sync();
  const kept = new Map(mem.objects);
  mem.objects.clear();
  clock.now += HOUR;
  assert.ok((await failure(b.sync())) instanceof StorageGoneError);
  for (const [k, v] of kept) mem.objects.set(k, v);
  assert.equal((await b.sync()).pulled, 0);

  mem.objects.clear();
  b.fs.put('mine.md', 'B\n');
  assert.ok((await failure(b.sync())) instanceof StorageGoneError);
  forget(a);
  a.fs.put('theirs.md', 'A\n');
  await a.sync();
  await b.sync();
  assert.deepEqual([b.fs.text('mine.md'), b.fs.text('theirs.md'), b.fs.text('n.md')], ['B\n', 'A\n', '1\n']);
});

test('a vault that came back before the yes is used as it is, whether or not what was synced is forgotten', async () => {
  for (const forgotten of [true, false]) {
    const { devices: [a, b], mem, net } = setup();
    a.fs.put('n.md', '1\n');
    await a.sync();
    a.fs.put('n.md', '2\n');
    a.fs.put('m.md', 'm\n');
    await a.sync();
    await b.sync();
    b.fs.put('from B.md', 'B\n');
    await b.sync();
    const kept = new Map(mem.objects);
    mem.objects.clear();
    a.restart();
    assert.ok((await failure(a.sync())) instanceof StorageGoneError);
    for (const [k, v] of kept) mem.objects.set(k, v);
    assert.equal(await Repo.exists(net), true);
    if (forgotten) forget(a);
    net.reset();
    const r = await a.sync();
    assert.equal(r.deletedLocal + r.deletedRemote + r.pushed, 0);
    assert.equal(net.stats.put + net.stats.delete, 0, 'nothing written over');
    for (const [k, v] of kept) assert.deepEqual(mem.objects.get(k), v, k);
    assert.equal(a.fs.text('from B.md'), 'B\n');
  }
});

test('a file left in storage is in the saved state from the sync that found it, so that a restarted device can say what storage held; later syncs save nothing for it', async () => {
  const { devices: [a, b] } = setup(['A', 'B'], { deferAboveMB: 1 });
  a.fs.put('n.md', '1\n');
  await a.sync();
  await b.sync();
  a.fs.put('big.bin', random(2 << 20, 4));
  await a.sync();
  assert.deepEqual((await b.sync()).deferred, ['big.bin']);
  const saved = LocalState.parse(b.state.data);
  assert.deepEqual([...saved.remote.keys()].filter((k) => !saved.synced.has(k)), ['big.bin']);
  let saves = 0;
  const save = b.state.save.bind(b.state);
  b.state.save = (data) => (saves++, save(data));
  await b.sync();
  b.restart();
  await b.sync();
  assert.equal(saves, 0);
});

test('storage put back to an older copy of the same vault is still a rollback, which asks: only another vault is taken up without a question', async () => {
  const { devices: [a, b], mem, clock } = setup();
  a.fs.put('n.md', '1\n');
  await a.sync();
  const old = new Map(mem.objects);
  a.fs.put('n.md', '2\n');
  await a.sync();
  await b.sync();
  mem.objects.clear();
  for (const [k, v] of old) mem.objects.set(k, v);
  clock.now += HOUR;
  assert.ok((await failure(b.sync())) instanceof HistoryError);
  assert.equal(b.fs.text('n.md'), '2\n');
});

test('a device is told that storage holds another vault than the one it synced, running or started later, and of no other start or sync', async () => {
  for (const running of [true, false]) {
    const { devices: [a, b], mem, clock } = setup();
    for (let i = 0; i < 5; i++) {
      a.fs.put('n.md', `${i}\n`);
      await a.sync();
    }
    await b.sync();
    a.fs.put('n.md', 'news\n');
    await a.sync();
    assert.equal((await b.sync()).arrived.length, 1);
    b.restart();
    await b.sync();
    const kept = new Map(mem.objects);
    mem.objects.clear();
    clock.now += HOUR;
    assert.ok((await failure(b.sync())) instanceof StorageGoneError);
    for (const [k, v] of kept) mem.objects.set(k, v);
    await b.sync();
    assert.equal(b.otherVaults, 0, 'the same vault all along, also when it was out of reach');

    mem.objects.clear();
    forget(a);
    await a.sync();
    clock.now += HOUR;
    if (!running) b.restart();
    const r = await b.sync();
    assert.equal(b.otherVaults, 1);
    assert.deepEqual([r.arrived, b.engine.lineId()], [[], ''], 'its first download of that vault is no news, and its line has the name of the old one’s');
    await b.sync();
    b.restart();
    await b.sync();
    assert.deepEqual([b.otherVaults, a.otherVaults], [1, 0]);
  }
});
