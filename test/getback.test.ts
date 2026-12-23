// "Get something back…": what it asks, and what it says about the note that is open.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { happenings } from '../src/plugin/getback.ts';

test('with a note open that syncs, the first answer is about that note, by its name', () => {
  const [text] = happenings('Home/Groceries.md');
  assert.equal(text.title, 'I deleted text from this note');
  assert.equal(text.hint, 'See what “Groceries” held before, then bring back all of it or only the lines you want.');
  assert.match(happenings('Board.canvas')[0].hint, /“Board\.canvas”/);
});

test('without one the first answer is still there, and says that the note is picked next', () => {
  const [text] = happenings();
  assert.deepEqual([text.what, text.title], ['text', 'I deleted text from a note']);
  assert.match(text.hint, /^Pick the note/);
});

test('five answers, in the same order either way, each with a line of explanation', () => {
  const order = ['text', 'deleted', 'change', 'earlier', 'look'];
  for (const open of [undefined, 'Groceries.md']) {
    const all = happenings(open);
    assert.deepEqual(all.map((h) => h.what), order);
    for (const h of all) assert.ok(h.hint.endsWith('.'), h.title);
  }
  assert.deepEqual(happenings('Groceries.md').slice(1), happenings().slice(1));
});
