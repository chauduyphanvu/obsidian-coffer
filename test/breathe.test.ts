import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { breather } from '../src/core/breathe.ts';
import { buildSite } from '../src/publish/site.ts';

/** A clock that only moves when told, so that a slow machine changes nothing; with timers that wait for `tick`. */
function clock(t: TestContext) {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return {
    work: (ms: number) => void (now += ms),
    tick: (ms: number) => {
      now += ms;
      t.mock.timers.tick(ms);
    },
  };
}

/** Whether `pause` has ended by itself after a few turns of the event loop. */
async function over(pause: Promise<void> | undefined): Promise<boolean> {
  let done = false;
  void Promise.resolve(pause).then(() => (done = true));
  for (let i = 0; i < 20 && !done; i++) await new Promise(setImmediate);
  return done;
}

test('work that has not held the thread for long goes straight on', (t) => {
  const { work } = clock(t);
  const breathe = breather();
  assert.equal(breathe(), undefined);
  work(7);
  assert.equal(breathe(), undefined);
});

test('work that held the thread stops once for what waits, however many steps run side by side', async (t) => {
  const { work } = clock(t);
  const breathe = breather();
  work(10);
  let ran = false;
  setImmediate(() => (ran = true));
  const pause = breathe();
  assert.ok(pause);
  assert.equal(breathe(), pause);
  await pause;
  // The break counts anew from its end.
  assert.equal(breathe(), undefined);
  for (let i = 0; i < 20 && !ran; i++) {
    work(10);
    await breathe();
  }
  assert.ok(ran, 'what waited had its turn between the steps');
});

test('work waits for a frame that is overdue, but not in a window that draws none', async (t) => {
  const { work, tick } = clock(t);
  const g = globalThis as { requestAnimationFrame?: (f: () => void) => number };
  t.after(() => delete g.requestAnimationFrame);
  const frames: (() => void)[] = [];
  g.requestAnimationFrame = (f) => frames.push(f);
  const draw = () => {
    for (const f of frames.splice(0)) f();
  };
  const breathe = breather();
  work(10);
  assert.ok(await over(breathe()), 'the frame just asked for is not waited for');
  assert.equal(frames.length, 1);
  work(30);
  const late = breathe();
  assert.equal(await over(late), false, 'an overdue one is');
  draw();
  assert.ok(await over(late));

  // Nothing draws from here on: one wait finds that out, and the rest go straight on.
  work(10);
  assert.ok(await over(breathe()));
  work(30);
  const hidden = breathe();
  assert.equal(await over(hidden), false);
  tick(100);
  assert.ok(await over(hidden));
  for (let i = 0; i < 5; i++) {
    work(30);
    assert.ok(await over(breathe()), 'no wait while hidden');
  }
  // Shown again: the frame asked for all along comes, and the next overdue one is waited for.
  draw();
  await new Promise(setImmediate);
  work(10);
  assert.ok(await over(breathe()));
  work(30);
  const again = breathe();
  assert.equal(await over(again), false);
  draw();
  assert.ok(await over(again));
});

test('building a website of a large vault lets the app go on meanwhile', async () => {
  const note = new TextEncoder().encode(`# Title\n\n${'Some *words* with a [[Note 7]] and `code` in them.\n\n'.repeat(12)}`);
  const list = Array.from({ length: 1500 }, (_, i) => `Note ${i}.md`);
  let turns = 0;
  let building = true;
  const count = () => {
    turns++;
    if (building) setImmediate(count);
  };
  setImmediate(count);
  const site = await buildSite({ list: async () => list, read: async () => note }, { title: 'Notes', home: '', whole: true, excluded: () => false });
  building = false;
  assert.equal(site.report.pages.length, 1500);
  assert.ok(turns > 3, `the app had ${turns} turns`);
});
