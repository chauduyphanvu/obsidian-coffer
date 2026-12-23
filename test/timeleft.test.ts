import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TimeLeft } from '../src/plugin/timeleft.ts';

/** Counts `total` files, `pace(done)` a second, five times a second, and gives each second's words. */
function run(total: number, pace: (done: number) => number, phase = 'download', t = new TimeLeft(), start = 1_800_000_000_000): string[] {
  const said: string[] = [];
  let done = 0;
  for (let i = 0; done < total && i < 500_000; i++) {
    done = Math.min(total, done + pace(done) / 5);
    const words = t.after({ phase, done: Math.floor(done), total }, start + i * 200);
    if (i % 5 === 0) said.push(words);
  }
  return said;
}

/** The words in the order they came, each once. */
const steps = (said: string[]) => said.filter((w, i) => w !== said[i - 1]);

test('nothing is said in the first seconds, then how long the rest takes, counting down', () => {
  const said = run(4000, () => 10); // 400 seconds
  assert.ok(said.slice(0, 10).every((w) => w === ''), 'not in the first seconds');
  assert.equal(said[12], 'about 6 minutes left');
  assert.deepEqual(steps(said), ['', 'about 6 minutes left', 'about 5 minutes left', 'about 4 minutes left', 'about 3 minutes left', 'about 2 minutes left', 'about 1 minute left', 'less than a minute left']);
});

test('a short run says nothing at all', () => {
  assert.deepEqual(steps(run(300, () => 10)), ['']);
  assert.deepEqual(steps(run(3, () => 1)), ['']);
});

test('long waits are rounded as a person says them', () => {
  const after = (seconds: number) => run(seconds * 10, () => 10)[20];
  assert.equal(after(17 * 60), 'about 15 minutes left');
  assert.equal(after(58 * 60), 'about an hour left');
  assert.equal(after(92 * 60), 'about an hour and a half left');
  assert.equal(after(5 * 3600 + 600), 'about 5 hours left');
  assert.equal(after(40 * 3600), 'a day or more left');
});

test('a pace that comes and goes does not make the line jump back and forth', () => {
  let i = 0;
  const said = steps(run(6000, () => (Math.floor(i++ / 5) % 3 ? 14 : 2)));
  assert.ok(said.length > 5);
  assert.deepEqual(said, [...new Set(said)], 'each is said once');
});

test('a pace that is still changing is waited for', () => {
  const said = run(20_000, (done) => (done < 600 ? 400 / (1 + done / 20) : 13));
  const first = said.findIndex(Boolean);
  assert.ok(first > 10, `first said after ${first} seconds`);
});

test('another phase, another total and waking up start over', () => {
  const t = new TimeLeft();
  const at = 1_800_000_000_000;
  const to = (phase: string, total: number, from: number) => {
    let words = '';
    for (let s = 0; s <= 15; s++) words = t.after({ phase, done: s * 10, total }, from + s * 1000);
    return words;
  };
  assert.equal(to('download', 4000, at), 'about 6 minutes left');
  assert.equal(t.after({ phase: 'download', done: 160, total: 4000 }, at + 3_600_000), '', 'the device slept an hour');
  assert.equal(to('download', 4000, at + 4_000_000), 'about 6 minutes left');
  assert.equal(t.after({ phase: 'upload', done: 1, total: 4000 }, at + 4_016_000), '');
  assert.equal(to('upload', 4000, at + 5_000_000), 'about 6 minutes left');
  assert.equal(t.after({ phase: 'upload', done: 160, total: 5000 }, at + 5_016_000), '');
  assert.equal(t.after({ phase: 'upload', done: 161, total: 5000 }, at + 5_010_000), '', 'a clock set back');
});
