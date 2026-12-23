import assert from 'node:assert/strict';
import { test } from 'node:test';
import { vaultKey } from '../src/core/paths.ts';
import { Unsent, toSend } from '../src/plugin/unsent.ts';
import { MemoryStore } from '../src/stores/memory.ts';
import { Device } from './helpers.ts';

const idle = () => false;
/** A look that finds something to send in the files named, and writes down what it was asked. */
const finds = (...names: string[]) => {
  const asked: [string, string[]][] = [];
  const look = async (id: string, paths: Set<string>) => {
    asked.push([id, [...paths]]);
    return [...paths].some((p) => names.includes(p));
  };
  return { asked, look };
};

test('a file is to be sent when it is not as the last sync left it: new, changed or deleted here, but not when a sync wrote it', () => {
  const held = { size: 5, mtime: 1000 };
  assert.equal(toSend({ size: 5, mtime: 1000 }, held, false), false, 'as a sync leaves what it received');
  assert.equal(toSend({ size: 6, mtime: 1000 }, held, false), true);
  assert.equal(toSend({ size: 5, mtime: 2000 }, held, false), true);
  assert.equal(toSend({ size: 5, mtime: 1000 }, undefined, false), true, 'new here');
  assert.equal(toSend(null, held, false), true, 'deleted here');
  assert.equal(toSend(null, undefined, false), false, 'deleted by a sync, or made and deleted between two');
  assert.equal(toSend(null, held, true), false, 'a large file that left this device, which storage keeps');
});

test('a place waits once one of its files is to be sent, and is asked no more until a sync sent it', async () => {
  const u = new Unsent();
  const { asked, look } = finds('a.md');
  u.note('', 'left out.md');
  assert.equal(await u.settle(look, idle), false);
  assert.equal(u.waits(''), false);
  u.note('', 'a.md');
  assert.equal(await u.settle(look, idle), true, 'the line changes');
  assert.equal(u.waits(''), true);
  for (let i = 0; i < 50; i++) {
    u.note('', 'a.md');
    assert.equal(await u.settle(look, idle), false, 'typing on changes nothing more');
  }
  assert.deepEqual(asked, [['', ['left out.md']], ['', ['a.md']]]);
  u.started('');
  u.sent('');
  assert.equal(u.waits(''), false);
  u.note('', 'a.md');
  assert.equal(await u.settle(look, idle), true);
});

test('places wait on their own', async () => {
  const u = new Unsent();
  const { look } = finds('a.md');
  u.note('', 'other.md');
  u.note('w', 'a.md');
  assert.equal(await u.settle(look, idle), true);
  assert.deepEqual([u.waits(''), u.waits('w'), u.waits('unheard of')], [false, true, false]);
});

test('a sync that fails gives back what it took, looked at or not; one that finishes does not', async () => {
  const u = new Unsent();
  const { look, asked } = finds('a.md');
  u.note('', 'a.md');
  await u.settle(look, idle);
  u.started('');
  assert.equal(u.waits(''), false);
  u.failed('');
  assert.equal(u.waits(''), true);

  u.started('');
  u.sent('');
  u.failed('');
  assert.equal(u.waits(''), false, 'what came after the sync, such as a cleanup, failed: the changes are sent');

  asked.length = 0;
  u.note('', 'a.md');
  u.started('');
  u.note('', 'b.md');
  u.failed('');
  assert.equal(await u.settle(look, idle), true);
  assert.deepEqual(asked, [['', ['a.md', 'b.md']]]);
});

test('while a sync runs nothing is looked at, since its own writes look like edits; what changed meanwhile is looked at after it', async () => {
  const u = new Unsent();
  const { look, asked } = finds('typed.md');
  let running = true;
  u.started('');
  u.note('', 'received.md');
  u.note('', 'typed.md');
  assert.equal(await u.settle(look, () => running), false);
  assert.deepEqual(asked, []);
  u.sent('');
  running = false;
  assert.equal(await u.settle(look, () => running), true, 'an edit made during the sync is still to be sent');
  assert.deepEqual(asked, [['', ['received.md', 'typed.md']]]);
});

test('a sync that begins during a look is waited for: what the look found may be sent by then', async () => {
  const u = new Unsent();
  let running = false;
  u.note('', 'a.md');
  const first = u.settle(async () => {
    running = true;
    u.started('');
    return true;
  }, () => running);
  assert.equal(await first, false);
  assert.equal(u.waits(''), false);
  u.sent('');
  running = false;
  const { look, asked } = finds();
  assert.equal(await u.settle(look, () => running), false);
  assert.deepEqual(asked, [['', ['a.md']]], 'and looked at again after it');
});

test('against the engine: nothing a sync received, merged or deleted here is to be sent, and every edit made here is', async () => {
  const clock = { now: 1_800_000_000_000 };
  const store = new MemoryStore(() => clock.now);
  const [a, b] = [new Device('A', store, clock), new Device('B', store, clock)];
  const owed = async (d: Device, ...paths: string[]) => {
    const held = await d.engine.held();
    const out: string[] = [];
    for (const path of new Set([...d.fs.files.keys(), ...paths])) if (toSend(await d.fs.stat(path), held.get(vaultKey(path)), false)) out.push(path);
    return out.sort();
  };
  a.fs.put('merged.md', 'one\n\ntwo\n');
  a.fs.put('gone.md', 'g');
  a.fs.put('received.md', 'r');
  assert.deepEqual(await owed(a), ['gone.md', 'merged.md', 'received.md'], 'before the first sync');
  await a.sync();
  await b.sync();
  assert.deepEqual([await owed(a), await owed(b)], [[], []]);

  a.fs.put('merged.md', 'one!\n\ntwo\n');
  a.fs.files.delete('gone.md');
  await a.sync();
  b.fs.put('merged.md', 'one\n\ntwo?\n');
  assert.deepEqual(await owed(b), ['merged.md']);
  await b.sync();
  assert.equal(b.fs.text('merged.md'), 'one!\n\ntwo?\n');
  assert.deepEqual(await owed(b, 'gone.md'), []);

  b.fs.put('received.md', 'edited');
  b.fs.files.delete('merged.md');
  assert.deepEqual(await owed(b, 'merged.md'), ['merged.md', 'received.md']);
  b.restart();
  assert.deepEqual(await owed(b, 'merged.md'), ['merged.md', 'received.md'], 'as well before the engine opened storage again');
  await b.sync();
  assert.deepEqual(await owed(b, 'merged.md', 'gone.md'), []);
});
